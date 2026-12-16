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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:ninepins\ pass\ benefit|ninepins\ pass\ benefit\ program|ninepins\ pass\ provided\ benefit|ninepins\ pass\ allowance\ benefit|ninepins\ pass\ stipend\ benefit|ninepins\ pass\ coverage\ benefit|ninepins\ pass\ perk\ benefit\ program|ninepins\ pass\ access\ benefit\ program|ninepins\ pass\ benefit\ provided|employee\ ninepins\ pass\ benefit|ninepins\ pass\ benefit\ program\ provided|ninepins\ pass\ benefits|ninepins\ pass\ benefit\ included|ninepins\ pass\ benefit\ package|includes\ ninepins\ pass\ benefit|free\ ninepins\ pass\ benefit|ninepins\ pass\ benefit\-program|ninepins\-pass\ benefit\-program|ninepins\ pass\ benefit\ plan|ninepins\ pass\ benefit\ offered|ninepins\ pass\ benefits\ program|ninepins\ pass\-benefit|ninepins\-pass\ benefit|ninepins\-pass\-benefit|ninepins\ pass\-benefit\ program|ninepins\ pass\ benefits\ package|employee\ ninepins\ pass\ benefits|ninepins\ pass\ benefits\ included|ninepins\-pass\ benefits|ninepins\ pass\ benefits\ plan|ninepins\ pass\ benefits\ offered|includes\ ninepins\ pass\ benefits|free\ ninepins\ pass\ benefits|a\ ninepins\ pass\ benefit|the\ ninepins\ pass\ benefit|\(ninepins\ pass\ benefit\)|ninepins\ pass\ benefit\?|ninepins\ pass\ benefit:|ninepins\ pass\ benefits\ program\ provided|ninepins–pass\ benefit|a\ ninepins\ pass\ benefits|the\ ninepins\ pass\ benefits|free\ ninepins\ pass\ benefits\ program|includes\ ninepins\ pass\ benefit\ program|free\ ninepins\ pass\ benefit\ program|ninepins\ pass\ benefit\ available|ninepins\ pass\ benefits\ available|employee\ ninepins\ pass\ benefits\ program|our\ ninepins\ pass\ benefit|with\ ninepins\ pass\ benefit|ninepins\ pass–benefit|ninepins\ pass\ benefit\ for\ employees|ninepins\ pass\ benefits\ for\ employees|ninepins\ pass\ benefit\ for\ all\ employees|ninepins\ pass\ benefits\ for\ all\ employees|ninepins\ pass\ benefit\ for\ staff|ninepins\ pass\ benefits\ for\ staff|ninepins\ pass\ benefit\ for\ all\ staff|ninepins\ pass\ benefits\ for\ all\ staff|ninepins—pass\ benefit|ninepins\ pass—benefit|ninepins—pass\ benefits|ninepins\ pass—benefits|ninepins–pass\ benefits|ninepins\ pass–benefits|ninepins\ pass\-benefits|ninepins\-pass\-benefits|ninepins\ pass\-benefits\ program|ninepins\-pass\ benefits\ program|ninepins\-pass\ benefit\ program|ninepins\-pass\ benefit\ plan|ninepins\-pass\ benefits\ plan|ninepins\ pass\ benefit\ programs|ninepins\ pass\ benefits\ programs|ninepins\ pass\ benefits\-program|ninepins–pass\ benefit\ program|ninepins—pass\ benefit\ program|a\ ninepins\ pass\ benefit\ program|the\ ninepins\ pass\ benefit\ program|a\ ninepins\ pass\ benefits\ program|ninepins–pass–benefit|ninepins–pass–benefits|ninepins—pass—benefit|ninepins\ pass\ benefit\ for\ team|ninepins\ pass\ benefits\ for\ team|ninepins\ pass\ benefit\ for\ the\ team|ninepins\ pass\ benefits\ for\ the\ team|including\ ninepins\ pass\ benefit|including\ ninepins\ pass\ benefits|includes\ a\ ninepins\ pass\ benefit|includes\ the\ ninepins\ pass\ benefit|including\ a\ ninepins\ pass\ benefit|including\ the\ ninepins\ pass\ benefit|your\ ninepins\ pass\ benefit|ninepins\ pass\ benefit\ packages|ninepins\ pass\ benefit\ plans|ninepins\ pass\ benefits\ packages|ninepins\ pass\ benefits\ plans|ninepins\ pass\ benefit\ for\ everyone|ninepins\ pass\ benefits\ for\ everyone|ninepins\ pass\ benefit\ for\ members|ninepins\ pass\ benefit\ for\ workers|ninepins—pass—benefits|ninepins\ pass\ benefit\ for\ team\ members|ninepins\ pass\ benefits\ for\ team\ members|ninepins\ pass\ benefit\ for\ colleagues|ninepins\ pass\ benefits\ for\ colleagues|ninepins\ pass\ benefit\ for\ teammates|ninepins\ pass\ benefits\ for\ teammates|ninepins\ pass\ benefits\ for\ workers|ninepins\ pass\ benefit\ for\ all\ workers|ninepins\ pass\ benefit\ for\ personnel|ninepins\ pass\ benefits\ for\ personnel|ninepins\ pass\ benefits\ for\ all\ workers|ninepins\ pass\ benefit\ for\ all\ colleagues|ninepins\ pass\ benefit\ for\ all\ teammates|ninepins\ pass\ benefits\ for\ all\ teammates|ninepins\ pass\ benefit\ for\ all\ personnel|ninepins\ pass\ benefits\ for\ all\ personnel|ninepins\ pass\ benefits\ for\ all\ members|ninepins\ pass\ benefit\ for\ all\ members|ninepins\ pass\ benefit\ program\ for\ employees|ninepins\ pass\ benefits\ program\ for\ employees|ninepins\ pass\ benefit\ plan\ for\ staff|ninepins\ pass\ benefits\ plan\ for\ staff|ninepins\ pass\ benefit\ program\ for\ staff|ninepins\ pass\ benefit\ plan\ for\ employees|ninepins\ pass\ benefits\ program\ for\ staff|ninepins\ pass\ benefits\ plan\ for\ employees|ninepins\ pass\ benefit\ for\ our\ staff|ninepins\ pass\ benefits\ for\ our\ staff|ninepins\ pass\ benefit\ for\ our\ team|ninepins\ pass\ benefits\ for\ our\ team|ninepins\ pass\ benefit\ for\ our\ employees|employee\ ninepins\ pass\ benefit\ program|employee\ ninepins\ pass\ benefit\ plan|employees\ ninepins\ pass\ benefit\ program|staff\ ninepins\ pass\ benefit\ program|monthly\ ninepins\ pass\ benefit|monthly\ ninepins\ pass\ benefits|monthly\ ninepins\ pass\ benefit\ program|monthly\ ninepins\ pass\ benefits\ program|monthly\ ninepins\ pass\ benefit\ plan|monthly\ ninepins\ pass\ benefits\ plan|free\ ninepins\ pass\ benefit\ plan|free\ ninepins\ pass\ benefits\ plan|ninepins\ pass\ benefit\ plan\ provided|ninepins\ pass\ benefits\ plan\ provided|ninepins\ pass\ benefit\ package\ provided|our\ ninepins\ pass\ benefits|ninepins\-pass\ benefit\ for\ staff|ninepins\-pass\ benefits\ for\ staff|ninepins\-pass\ benefit\ for\ employees|ninepins\-pass\ benefit\ for\ team|ninepins\-pass\ benefit\ for\ all\ employees|ninepins\-pass\ benefit\ for\ all\ staff|ninepins\ pass\ benefit\ for\ contractors|ninepins\ pass\ benefits\ for\ contractors|ninepins\ pass\ benefit\ scheme|ninepins\ pass\ benefits\ scheme|a\ ninepins\-pass\-benefit|a\ ninepins\-pass\ benefit|a\ ninepins\ pass\-benefit|the\ ninepins\-pass\-benefit|the\ ninepins\-pass\ benefits|the\ ninepins\ pass\-benefits|the\ ninepins\-pass\-benefits|ninepins\-pass\ benefits\ programs|ninepins\-pass\-benefits\ programs|ninepins\ pass\-benefits\ programs|annual\ ninepins\ pass\ benefit|annual\ ninepins\ pass\ benefits|annual\ ninepins\ pass\ benefit\ program|annual\ ninepins\ pass\ benefit\ plan|ninepins\ pass\ benefit\ for\ interns|ninepins\ pass\ benefits\ for\ interns|ninepins\ pass\ benefit\ program\ for\ interns|generous\ ninepins\ pass\ benefit|generous\ ninepins\ pass\ benefits|ninepins\ pass\ benefit\ for\ you|ninepins\ pass\ benefits\ for\ you|with\ a\ ninepins\ pass\ benefit|with\ a\ ninepins\ pass\ benefits|ninepins\ pass\ benefit\ program\ for\ team|ninepins\ pass\ benefits\ program\ for\ team|ninepins\ pass\ benefit\ plan\ for\ team|ninepins\ pass\ benefits\ plan\ for\ team|ninepins\ pass\ benefit\ program\ for\ the\ team|ninepins\ pass\ benefit\ plan\ for\ the\ team|ninepins\ pass\ benefit\ program\ for\ our\ team|ninepins\ pass\ benefit\ plan\ for\ our\ team|ninepins\ pass\ benefit\ package\ for\ team|ninepins\ pass\ benefits\ package\ for\ team|ninepins\ pass\ benefit\ programs\ for\ team|ninepins\ pass\ benefit\ plans\ for\ team|ninepins\ pass\ benefit\ for\ new\ hires|ninepins\ pass\ benefits\ for\ new\ hires|ninepins\ pass\ benefit\ program\ for\ new\ hires|quarterly\ ninepins\ pass\ benefit|quarterly\ ninepins\ pass\ benefits|quarterly\ ninepins\ pass\ benefit\ program|quarterly\ ninepins\ pass\ benefit\ plan|ninepins\ passs\ benefit|ninepins\ passs\ benefits|ninepins\ pass\ benefit\ monthly|ninepins\ pass\ benefits\ monthly|wellness\ ninepins\ pass\ benefit|ninepins\ pass\ benefit\.\.\.|ninepins\ pass\ benefit\ program\ for\ all\ employees|ninepins\ pass\ benefit\ plan\ for\ all\ staff|ninepins\ pass\ benefit\ package\ for\ employees|ninepins\ pass\ benefit\ program\ for\ contractors|ninepins\ pass\ benefit\ scheme\ for\ employees|ninepins\ pass\ benefit\ for\ all\ team\ members|ninepins\ pass\ benefit\ available\ for\ employees|ninepins\ pass\ benefit\ included\ for\ staff|ninepins\ pass\ benefit\ stipend|ninepins\ pass\ benefit\ of\ \$100|ninepins\ pass\ benefits\ program\ for\ all\ employees|ninepins\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ ninepins\ pass\ benefit|free\ monthly\ ninepins\ pass\ benefits|monthly\ free\ ninepins\ pass\ benefit|free\ weekly\ ninepins\ pass\ benefit|free\ annual\ ninepins\ pass\ benefit|free\ quarterly\ ninepins\ pass\ benefit|weekly\ ninepins\ pass\ benefit|weekly\ ninepins\ pass\ benefits|daily\ ninepins\ pass\ benefit|daily\ ninepins\ pass\ benefits|generous\ ninepins\ pass\ benefit\ program|generous\ ninepins\ pass\ benefits\ program|generous\ ninepins\ pass\ benefit\ plan|generous\ ninepins\ pass\ benefit\ package|monthly\ ninepins\ pass\ benefit\ package|monthly\ ninepins\ pass\ benefits\ package|annual\ ninepins\ pass\ benefit\ package|quarterly\ ninepins\ pass\ benefit\ package|weekly\ ninepins\ pass\ benefit\ package|monthly\ ninepins\ pass\ stipend\ benefit|ninepins\ pass\ benefit\ entitlement|ninepins\ pass\ benefits\ entitlement|ninepins\ pass\ benefit\ offer|ninepins\ pass\ benefits\ offer|ninepins\ pass\ benefit\ perk|ninepins\ pass\ benefits\ perk|ninepins\ pass\ benefit\ available\ for\ staff|ninepins\ pass\ benefit\ \(included\)|ninepins\ pass\ benefits\ \(included\)|free\ ninepins\ pass\ benefit\ for\ staff|free\ ninepins\ pass\ benefits\ for\ staff|free\ ninepins\ pass\ benefit\ for\ employees|free\ ninepins\ pass\ benefits\ for\ employees|free\ ninepins\ pass\ benefit\ for\ team|free\ ninepins\ pass\ benefit\ for\ all\ staff|free\ ninepins\ pass\ benefit\ for\ our\ staff|free\ ninepins\ pass\ benefit\ for\ our\ team|our\ ninepins\ pass\ benefit\ program|our\ ninepins\ pass\ benefits\ program|our\ ninepins\ pass\ benefit\ plan|our\ ninepins\ pass\ benefits\ plan|our\ ninepins\ pass\ benefit\ package|our\ ninepins\ pass\ benefits\ package|your\ ninepins\ pass\ benefit\ program|your\ ninepins\ pass\ benefit\ plan|ninepins\ pass\ benefit\ for\ remote\ staff|ninepins\ pass\ benefits\ for\ remote\ staff|ninepins\ pass\ benefit\ for\ remote\ employees|ninepins\ pass\ benefits\ for\ remote\ employees|ninepins\ pass\ benefit\ for\ remote\ team|ninepins\ pass\ benefit\ for\ remote\ workers|ninepins\ pass\ benefit\ for\ remote\ team\ members|remote\ ninepins\ pass\ benefit|remote\ ninepins\ pass\ benefits|remote\ ninepins\ pass\ benefit\ program|ninepins\ pass\ benefit\ for\ hybrid\ staff|ninepins\ pass\ benefit\ for\ hybrid\ employees|hybrid\ ninepins\ pass\ benefit|ninepins\ pass\ benefit\ for\ on\-site\ staff|staff\ ninepins\ pass\ benefit|staff\ ninepins\ pass\ benefits|ninepins\ pass\ benefit\ schemes|ninepins\ pass\ benefits\ schemes|ninepins\ pass\ benefit\ of\ \$50|ninepins\ pass\ benefits\ of\ \$50|ninepins\ pass\ benefit\ of\ \$25|ninepins\ pass\ benefit\ of\ \$200|monthly\ free\ ninepins\ pass\ benefits|free\ monthly\ ninepins\ pass\ benefit\ program|with\ ninepins\ pass\ benefits|with\ the\ ninepins\ pass\ benefit|with\ the\ ninepins\ pass\ benefits|our\ ninepins\ pass\ benefit\ for\ staff|our\ ninepins\ pass\ benefits\ for\ staff|our\ ninepins\ pass\ benefit\ for\ employees|our\ ninepins\ pass\ benefit\ for\ team|your\ ninepins\ pass\ benefit\ for\ staff|ninepins\ pass\ benefits\ provided|ninepins\ pass\ benefit\ provided\ for\ staff|weekly\ ninepins\ pass\ benefit\ program|weekly\ ninepins\ pass\ benefits\ program|weekly\ ninepins\ pass\ benefit\ plan|daily\ ninepins\ pass\ benefit\ program|ninepins\ pass\ benefit\ for\ part\-timers|ninepins\ pass\ benefits\ for\ part\-timers|ninepins\ pass\ benefit\ for\ part\-time\ staff|ninepins\ pass\ benefit\ for\ full\-time\ staff|complimentary\ ninepins\ pass\ benefit|complimentary\ ninepins\ pass\ benefits|ninepins\ pass\ benefit\ for\ vendors|ninepins\ pass\ benefits\ for\ vendors|ninepins\ pass\ benefit\ onsite|ninepins\ pass\ benefits\ onsite|ninepins\ pass\ benefit\ on\-site|ninepins\ pass\ benefit\ for\ seasonal\ staff|ninepins\ pass\ benefits\ for\ seasonal\ staff|ninepins\ pass\ benefit\ for\ temporary\ staff|ninepins\ pass\ benefits\ for\ temporary\ staff|ninepins\ pass\ benefit\ for\ contract\ staff|ninepins\ pass\ benefits\ for\ contract\ staff|ninepins\ pass\ benefits\ for\ on\-site\ staff|ninepins\ pass\ benefits\ for\ on\-site\ employees|ninepins\ pass\ benefits\ for\ hybrid\ staff|ninepins\ pass\ benefits\ for\ hybrid\ employees|ninepins\ pass\ benefit\ for\ hybrid\ team|ninepins\ pass\ benefits\ for\ hybrid\ team|ninepins\ pass\ benefits\ for\ remote\ workers|ninepins\ pass\ benefit\ for\ on\-site\ team|ninepins\ pass\ benefits\ for\ on\-site\ team|ninepins\ pass\ benefit\ for\ on\-site\ workers|ninepins\ pass\ benefits\ for\ on\-site\ workers|ninepins\ pass\ benefit\ included\ for\ everyone|ninepins\ pass\ benefits\ included\ for\ everyone|ninepins\ pass\ benefit\ \(free\)|ninepins\ pass\ benefits\ \(free\)|ninepins\ pass\ benefit\ for\ seasonal\ employees|ninepins\ pass\ benefit\ for\ temporary\ employees|seasonal\ ninepins\ pass\ benefit|temporary\ ninepins\ pass\ benefit|ninepins\ pass\ benefit\ for\ seasonal\ workers|ninepins\ pass\ benefits\ for\ seasonal\ workers|ninepins\ pass\ benefit\ for\ contract\ workers|ninepins\ pass\ benefits\ for\ contract\ workers|ninepins\ pass\ benefit\ for\ hybrid\ workers|ninepins\ pass\ benefits\ for\ hybrid\ workers|ninepins\ pass\ benefit\ options|ninepins\ pass\ benefits\ options|ninepins\ pass\ benefit\ option|ninepins\ pass\ benefit\ for\ volunteers|ninepins\ pass\ benefits\ for\ volunteers|ninepins\ pass\ benefits\?|ninepins\ pass\ benefits:|ninepins\ pass\ benefits\.|ninepins\ pass\ benefits!|ninepins\ pass\ benefits\)|ninepins\ pass\ benefit\ included\ for\ all|employees\ ninepins\ pass\ benefit|employees\ ninepins\ pass\ benefits|a\ ninepins\ pass\ benefit\ for\ employees|a\ ninepins\ pass\ benefit\ for\ staff|the\ ninepins\ pass\ benefit\ for\ employees|the\ ninepins\ pass\ benefit\ for\ staff|ninepins\ pass\ benefit\ for\ the\ whole\ team|ninepins\ pass\ benefits\ for\ the\ whole\ team|ninepins\ pass\ benefit\ for\ everybody|ninepins\ pass\ benefits\ for\ everybody|paid\ ninepins\ pass\ benefit|paid\ ninepins\ pass\ benefits|ninepins\ pass\ benefit\ reimbursement|ninepins\ pass\ benefits\ reimbursement|ninepins\ pass\ benefit\ for\ new\ staff|ninepins\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ ninepins\ pass\ benefit|includes\ generous\ ninepins\ pass\ benefit|ninepins\ pass\ benefit\ for\ new\ employees|ninepins\ pass\ benefits\ for\ new\ employees|ninepins\ pass\ benefit\ for\ all|ninepins\ pass\ benefits\ for\ all|ninepins\ pass\ benefit\ for\ the\ staff|ninepins\ pass\ benefits\ for\ the\ staff|ninepins\ pass\ benefit\ for\ the\ employees|ninepins\ pass\ benefits\ for\ the\ employees|ninepins\ pass\ benefit\ for\ people|ninepins\ pass\ benefits\ for\ people|ninepins\ pass\ benefit\ for\ the\ office|ninepins\ pass\ benefits\ for\ the\ office|offers\ ninepins\ pass\ benefit|offers\ ninepins\ pass\ benefits|ninepins\ pass\ benefit\ at\ no\ cost|ninepins\ pass\ benefits\ at\ no\ cost|ninepins\ pass\ benefit\ annually|ninepins\ pass\ benefits\ annually|ninepins\ pass\ benefit\ yearly|ninepins\ pass\ benefits\ yearly|ninepins\ pass\ benefit\ for\ staff\ members|ninepins\ pass\ benefits\ for\ staff\ members|ninepins\ pass\ benefit\ of\ \$75|ninepins\ pass\ benefit\ of\ \$150|ninepins\ pass\ benefit\ of\ \$1000|yearly\ ninepins\ pass\ benefit|yearly\ ninepins\ pass\ benefits|we\ offer\ a\ ninepins\ pass\ benefit|we\ offer\ ninepins\ pass\ benefit|ninepins\ pass\ benefit\ applies|ninepins\ pass\ benefits\ apply|ninepins\ pass\ benefit\ eligibility|ninepins\ pass\ benefits\ eligibility|ninepins\ pass\ benefit\ for\ freelancers|ninepins\ pass\ benefits\ for\ freelancers|ninepins\ pass\ benefit\ for\ gig\ workers|ninepins\ pass\ benefit\ for\ shift\ workers|ninepins\ pass\ benefit\ for\ night\ staff|ninepins\ pass\ benefit\ for\ weekend\ staff|ninepins\ pass\ benefit\ for\ hourly\ staff|ninepins\ pass\ benefit\ for\ managers|ninepins\ pass\ benefit\ for\ directors|ninepins\ pass\ benefit\ for\ drivers|ninepins\ pass\ benefit\ for\ nurses|ninepins\ pass\ benefit\ for\ trainees|ninepins\ pass\ benefit\ for\ part\-time\ workers|ninepins\ pass\ benefits\ for\ part\-time\ workers|ninepins\ pass\ benefit\ for\ full\-time\ workers|ninepins\ pass\ benefits\ for\ full\-time\ workers|ninepins\ pass\ benefit\ for\ our\ contractors|ninepins\ pass\ benefits\ for\ our\ contractors|ninepins\ pass\ benefit\ of\ \$250|ninepins\ pass\ benefit\ of\ \$300|ninepins\ pass\ benefit\ worth\ \$100|ninepins\ pass\ benefit\ worth\ \$500|ninepins\ pass\ benefit\ up\ to\ \$100|ninepins\ pass\ benefits\ up\ to\ \$100|ninepins\ pass\ benefit\ \(monthly\)|ninepins\ pass\ benefits\ \(monthly\)|ninepins\ pass\ benefit\ \(remote\)|ninepins\ pass\ benefit\ \(for\ employees\)|ninepins\ pass\ benefit\ subsidy|ninepins\ pass\ benefit\ discount|ninepins\ pass\ benefit\ voucher|subsidized\ ninepins\ pass\ benefit|subsidized\ ninepins\ pass\ benefits|company\ ninepins\ pass\ benefit|company\ ninepins\ pass\ benefits|ninepins\ pass\ benefit\ –\ program|ninepins\ pass\ benefit\ –\ included|ninepins\ pass\ benefit!!|ninepins\ pass\ benefits!!|ninepins\ pass\ benefit!\?|ninepins\ pass\ benefit\ for\ students|ninepins\ pass\ benefits\ for\ students|ninepins\ pass\ benefit\ for\ learners|ninepins\ pass\ benefits\ for\ learners|ninepins\ pass\ benefit\ for\ pupils|ninepins\ pass\ benefit\ for\ teachers|ninepins\ pass\ benefit\ for\ parents|ninepins\ pass\ benefit\ for\ graduates|ninepins\ pass\ benefit\ for\ alumni|ninepins\ pass\ benefit\ for\ a\ student|student\ ninepins\ pass\ benefit|student\ ninepins\ pass\ benefits|ninepins\ pass\ benefit\ credit|ninepins\ pass\ benefits\ credit|ninepins\ pass\ benefit\ credits|ninepins\ pass\ benefit\ worth\ \$250|ninepins\ pass\ benefits\ worth\ \$250|ninepins\ pass\ benefit\ worth\ \$50|ninepins\ pass\ benefit\ worth\ \$200|ninepins\ pass\ benefit\ worth\ \$75|ninepins\ pass\ benefit\ worth\ \$150|ninepins\ pass\ benefit\ of\ \$500|ninepins\ pass\ benefits\ of\ \$500|ninepins\ pass\ benefit\ up\ to\ \$250|ninepins\ pass\ benefits\ up\ to\ \$250|ninepins\ pass\ benefit\ allowance|ninepins\ pass\ benefits\ allowance|ninepins\ pass\ benefit\ cashback|ninepins\ pass\ benefit\ rebate|ninepins\ pass\ benefit\ refund|ninepins\ pass\ benefit\-programs|ninepins\ pass\ benefits\-programs|ninepins\ pass\ benefit\-plans|ninepins\ pass\ benefit\-packages|ninepins\ pass\ benefit–program|ninepins\ pass\ benefit–programs|ninepins\ pass\ benefit–plan|ninepins\ pass\ benefit–plans|ninepins\ pass\ benefit–package|ninepins\ pass\ benefit–packages|ninepins\ pass\ benefits–program|ninepins\ pass\ benefits–programs|ninepins\ pass\ benefit—program|ninepins\ pass\ benefit—programs|ninepins\ pass\ benefit—plan|ninepins\ pass\ benefit—package|ninepins\ pass\ benefit\ \(staff\)|ninepins\ pass\ benefits\ \(staff\)|ninepins\ pass\ benefit\ \(employees\)|ninepins\ pass\ benefit\ \(team\)|ninepins\ pass\ benefit\ \(all\ staff\)|ninepins\ pass\ benefit\ \(everyone\)|ninepins\ pass\ benefit\ \(for\ staff\)|no\ ninepins\ pass\ benefit|no\ ninepins\ pass\ benefits|ninepins\ pass\ benefit\ policy|ninepins\ pass\ benefits\ policy|ninepins\ pass\ benefit\ policies|ninepins\ pass\ benefits–plan|ninepins\ pass\ benefits–plans|ninepins\ pass\ benefits–package|ninepins\ pass\ benefits–packages|ninepins\ pass\ benefits—program|ninepins\ pass\ benefits—programs|ninepins\ pass\ benefits—plan|ninepins\ pass\ benefits—plans|ninepins\ pass\ benefits—package|ninepins\ pass\ benefits—packages|ninepins\ pass\ benefit—plans|ninepins\ pass\ benefit—packages|ninepins\ pass\ benefit\-perk|ninepins\ pass\ benefit\-perks|ninepins\ pass\ benefits\-perk|ninepins\ pass\ benefit\-scheme|ninepins\ pass\ benefit\-schemes|ninepins\ pass\ benefit\-option|ninepins\ pass\ benefit\-options|ninepins\ pass\ benefit\-policy|ninepins\ pass\ benefit\-policies|ninepins\ pass\ benefit\-entitlement|ninepins\ pass\ benefit\-reimbursement|ninepins\ pass\ benefit\-stipend|ninepins\ pass\ benefit\-allowance|a\ ninepins\ pass\ benefit\ plan|a\ ninepins\ pass\ benefit\ plans|a\ ninepins\ pass\ benefit\ package|a\ ninepins\ pass\ benefit\ packages|a\ ninepins\ pass\ benefits\ plan|a\ ninepins\ pass\ benefits\ package|a\ ninepins\ pass\ benefit\ perk|a\ ninepins\ pass\ benefit\ scheme|a\ ninepins\ pass\ benefit\ policy|the\ ninepins\ pass\ benefit\ plan|the\ ninepins\ pass\ benefit\ package|the\ ninepins\ pass\ benefits\ plan|the\ ninepins\ pass\ benefits\ package|the\ ninepins\ pass\ benefit\ perk|the\ ninepins\ pass\ benefit\ scheme|ninepins\ pass\ benefit\ today|ninepins\ pass\ benefits\ today|ninepins\ pass\ benefit\ now|ninepins\ pass\ benefits\ now|ninepins\ pass\ benefit\ plan\ today|ninepins\ pass\ benefit\ program\ today|ninepins\ pass\ benefit\ of\ \$400|ninepins\ pass\ benefits\ of\ \$400|ninepins\ pass\ benefit\ worth\ \$400|ninepins\ pass\ benefits\ worth\ \$400|ninepins\ pass\ benefit\ up\ to\ \$400|ninepins\ pass\ benefits\ up\ to\ \$400|ninepins\ pass\ benefit\ of\ \$600|ninepins\ pass\ benefits\ of\ \$600|ninepins\ pass\ benefit\ worth\ \$600|ninepins\ pass\ benefits\ worth\ \$600|ninepins\ pass\ benefit\ up\ to\ \$600|ninepins\ pass\ benefits\ up\ to\ \$600|ninepins\ pass\ benefit\ of\ \$800|ninepins\ pass\ benefits\ of\ \$800|ninepins\ pass\ benefit\ worth\ \$800|ninepins\ pass\ benefits\ worth\ \$800|ninepins\ pass\ benefit\ up\ to\ \$800|ninepins\ pass\ benefits\ up\ to\ \$800|ninepins\ pass\ benefit\ for\ dads|ninepins\ pass\ benefits\ for\ dads|ninepins\ pass\ benefit\ for\ fathers|ninepins\ pass\ benefits\ for\ fathers|ninepins\ pass\ benefits\ for\ parents|ninepins\ pass\ benefit\ for\ crew|ninepins\ pass\ benefits\ for\ crew|ninepins\ pass\ benefit\ for\ aides|ninepins\ pass\ benefits\ for\ aides|ninepins\ pass\ benefit\ for\ temps|ninepins\ pass\ benefits\ for\ temps|ninepins\ pass\ benefit\ for\ helpers|ninepins\ pass\ benefits\ for\ helpers|ninepins\ pass\ benefit\ for\ apprentices|ninepins\ pass\ benefits\ for\ apprentices|ninepins\ pass\ benefit\ for\ applicants|ninepins\ pass\ benefits\ for\ applicants|ninepins\ pass\ benefit\ for\ candidates|ninepins\ pass\ benefits\ for\ candidates|ninepins\ pass\ benefit\ for\ executives|ninepins\ pass\ benefits\ for\ executives|ninepins\ pass\ benefit\ bonus|ninepins\ pass\ benefits\ bonus|ninepins\ pass\ benefit\ grant|ninepins\ pass\ benefits\ grant|ninepins\ pass\ benefit\ points|ninepins\ pass\ benefits\ points|ninepins\ pass\ benefit\ reward|ninepins\ pass\ benefits\ reward|ninepins\ pass\ benefit\ coverage|ninepins\ pass\ benefits\ coverage|ninepins\ pass\ benefit\ fund|ninepins\ pass\ benefits\ fund|ninepins\ pass\ benefit\ support|ninepins\ pass\ benefits\ support|additional\ ninepins\ pass\ benefit|additional\ ninepins\ pass\ benefits|extra\ ninepins\ pass\ benefit|extra\ ninepins\ pass\ benefits|ninepins\ pass\ benefit\ \$400|ninepins\ pass\ benefits\ \$400|ninepins\ pass\ benefit\ \$600|ninepins\ pass\ benefits\ \$600|ninepins\ pass\ benefit\ \$800|ninepins\ pass\ benefits\ \$800|ninepins\ pass\ benefit\ \$900|ninepins\ pass\ benefits\ \$900|ninepins\ pass\ benefit\ of\ \$900|ninepins\ pass\ benefits\ of\ \$900|ninepins\ pass\ benefit\ worth\ \$900|ninepins\ pass\ benefits\ worth\ \$900|ninepins\ pass\ benefit\ up\ to\ \$900|ninepins\ pass\ benefits\ up\ to\ \$900|ninepins\ pass\ benefit\ for\ moms|ninepins\ pass\ benefits\ for\ moms|ninepins\ pass\ benefit\ for\ mothers|ninepins\ pass\ benefits\ for\ mothers|ninepins\ pass\ benefit\ for\ kids|ninepins\ pass\ benefits\ for\ kids|ninepins\ pass\ benefit\ for\ children|ninepins\ pass\ benefits\ for\ children|ninepins\ pass\ benefit\ for\ seniors|ninepins\ pass\ benefits\ for\ seniors|ninepins\ pass\ benefit\ for\ retirees|ninepins\ pass\ benefits\ for\ retirees|ninepins\ pass\ benefit\ for\ veterans|ninepins\ pass\ benefits\ for\ veterans|ninepins\ pass\ benefit\ for\ spouses|ninepins\ pass\ benefits\ for\ spouses|ninepins\ pass\ benefit\ for\ partners|ninepins\ pass\ benefits\ for\ partners|ninepins\ pass\ benefit\ for\ families|ninepins\ pass\ benefits\ for\ families|ninepins\ pass\ benefit\ for\ dependents|ninepins\ pass\ benefits\ for\ dependents|ninepins\ pass\ benefit\ card|ninepins\ pass\ benefits\ card|ninepins\ pass\ benefit\ pass|ninepins\ pass\ benefits\ pass|ninepins\ pass\ benefit\ access|ninepins\ pass\ benefits\ access|ninepins\ pass\ benefit\ entry|ninepins\ pass\ benefits\ entry|ninepins\ pass\ benefit\ \$1000|ninepins\ pass\ benefits\ \$1000|ninepins\ pass\ benefit\ worth\ \$1000|ninepins\ pass\ benefits\ worth\ \$1000|ninepins\ pass\ benefit\ up\ to\ \$1000|ninepins\ pass\ benefits\ up\ to\ \$1000|ninepins\ pass\ benefit\ \$125|ninepins\ pass\ benefits\ \$125|ninepins\ pass\ benefit\ \$175|ninepins\ pass\ benefits\ \$175|ninepins\ pass\ benefit\ for\ grandparents|ninepins\ pass\ benefits\ for\ grandparents|ninepins\ pass\ benefit\ for\ toddlers|ninepins\ pass\ benefits\ for\ toddlers|ninepins\ pass\ benefit\ for\ infants|ninepins\ pass\ benefits\ for\ infants|ninepins\ pass\ benefit\ for\ babies|ninepins\ pass\ benefits\ for\ babies|ninepins\ pass\ benefit\ for\ teens|ninepins\ pass\ benefits\ for\ teens|ninepins\ pass\ benefit\ for\ teenagers|ninepins\ pass\ benefits\ for\ teenagers|ninepins\ pass\ benefit\ for\ adults|ninepins\ pass\ benefits\ for\ adults|ninepins\ pass\ benefit\ for\ women|ninepins\ pass\ benefits\ for\ women|ninepins\ pass\ benefit\ for\ men|ninepins\ pass\ benefits\ for\ men|ninepins\ pass\ benefit\ for\ girls|ninepins\ pass\ benefits\ for\ girls|ninepins\ pass\ benefit\ for\ boys|ninepins\ pass\ benefits\ for\ boys|ninepins\ pass\ benefit\ ticket|ninepins\ pass\ benefits\ ticket|ninepins\ pass\ benefits\ voucher|ninepins\ pass\ benefit\ membership|ninepins\ pass\ benefits\ membership|ninepins\ pass\ benefit\ subscription|ninepins\ pass\ benefits\ subscription|ninepins\ pass\ benefit\ \$1500|ninepins\ pass\ benefits\ \$1500|ninepins\ pass\ benefit\ worth\ \$1500|ninepins\ pass\ benefits\ worth\ \$1500|ninepins\ pass\ benefit\ up\ to\ \$1500|ninepins\ pass\ benefits\ up\ to\ \$1500|ninepins\ pass\ benefit\ \$225|ninepins\ pass\ benefits\ \$225|ninepins\ pass\ benefit\ \$275|ninepins\ pass\ benefits\ \$275|ninepins\ pass\ benefit\ is\ included|ninepins\ pass\ benefits\ are\ included|ninepins\ pass\ benefit\ is\ provided|ninepins\ pass\ benefits\ are\ provided|ninepins\ pass\ benefit\ \-\ included|ninepins\ pass\ benefits\ \-\ included|ninepins\ pass\ benefit\ \-\ provided|ninepins\ pass\ benefits\ \-\ provided|a\ monthly\ ninepins\ pass\ benefit|a\ monthly\ ninepins\ pass\ benefits|the\ monthly\ ninepins\ pass\ benefit|ninepins\ pass\ benefit\ per\ month|ninepins\ pass\ benefits\ per\ month|ninepins\ pass\ benefit\ per\ year|ninepins\ pass\ benefits\ per\ year|ninepins\ pass\ benefit\ \(worth\ \$100\)|ninepins\ pass\ benefits\ \(worth\ \$100\)|ninepins\ pass\ benefit\ \&\ more|ninepins\ pass\ benefits\ \&\ more|ninepins\ pass\ benefit\ from\ day\ one|ninepins\ pass\ benefits\ from\ day\ one|ninepins\ pass\ benefit\ for\ every\ employee|ninepins\ pass\ benefits\ for\ every\ employee|ninepins\ pass\ benefit\ for\ each\ employee|ninepins\ pass\ benefits\ for\ each\ employee|ninepins\ pass\ benefit\ for\ every\ worker|ninepins\ pass\ benefits\ for\ every\ worker|ninepins\ pass\ benefit\ for\ each\ worker|ninepins\ pass\ benefits\ for\ each\ worker|ninepins\ pass\ benefit\ for\ employee|ninepins\ pass\ benefits\ for\ employee|ninepins\ pass\ benefit\ for\ worker|ninepins\ pass\ benefits\ for\ worker|ninepins\ pass\ benefit\ for\ all\ the\ staff|ninepins\ pass\ benefits\ for\ all\ the\ staff|ninepins\ pass\ benefit\ for\ all\ the\ employees|ninepins\ pass\ benefits\ for\ all\ the\ employees|ninepins\ pass\ benefit\ perks|ninepins\ pass\ benefits\ perks|ninepins\ pass\ benefit\ weekly|ninepins\ pass\ benefits\ weekly|ninepins\ pass\ benefit\ \$700|ninepins\ pass\ benefits\ \$700|ninepins\ pass\ benefit\ \$500|ninepins\ pass\ benefits\ \$500|ninepins\ pass\ benefit\ worth\ \$950|ninepins\ pass\ benefits\ worth\ \$950|ninepins\ pass\ benefit\ worth\ \$700|ninepins\ pass\ benefits\ worth\ \$700|ninepins\ pass\ benefit\ up\ to\ \$700|ninepins\ pass\ benefits\ up\ to\ \$700|ninepins\ pass\ benefit\ for\ sons|ninepins\ pass\ benefits\ for\ sons|ninepins\ pass\ benefit\ for\ daughters|ninepins\ pass\ benefits\ for\ daughters|ninepins\ pass\ benefit\ for\ siblings|ninepins\ pass\ benefits\ for\ siblings|ninepins\ pass\ benefit\ for\ brothers|ninepins\ pass\ benefits\ for\ brothers|ninepins\ pass\ benefit\ for\ sisters|ninepins\ pass\ benefits\ for\ sisters|ninepins\ pass\ benefit\ for\ husbands|ninepins\ pass\ benefits\ for\ husbands|ninepins\ pass\ benefit\ for\ wives|ninepins\ pass\ benefits\ for\ wives|ninepins\ pass\ benefit\ for\ grandchildren|ninepins\ pass\ benefits\ for\ grandchildren|ninepins\ pass\ benefit\ for\ nieces|ninepins\ pass\ benefits\ for\ nieces|ninepins\ pass\ benefit\ for\ nephews|ninepins\ pass\ benefits\ for\ nephews|ninepins\ pass\ benefit\ for\ uncles|ninepins\ pass\ benefits\ for\ uncles|ninepins\ pass\ benefit\ for\ aunts|ninepins\ pass\ benefits\ for\ aunts|ninepins\ pass\ benefit\ for\ cousins|ninepins\ pass\ benefits\ for\ cousins|ninepins\ pass\ benefit\ wallet|ninepins\ pass\ benefits\ wallet|ninepins\ pass\ benefit\ gift|ninepins\ pass\ benefits\ gift|ninepins\ pass\ benefit\ coupon|ninepins\ pass\ benefits\ coupon|ninepins\ pass\ benefit\ deal|ninepins\ pass\ benefits\ deal|ninepins\ pass\ benefit\ credit\ card|ninepins\ pass\ benefits\ credit\ card|ninepins\ pass\ benefit\ gift\ card|ninepins\ pass\ benefits\ gift\ card|ninepins\ pass\ benefit\ \$2000|ninepins\ pass\ benefits\ \$2000|ninepins\ pass\ benefit\ worth\ \$2000|ninepins\ pass\ benefits\ worth\ \$2000|ninepins\ pass\ benefit\ up\ to\ \$2000|ninepins\ pass\ benefits\ up\ to\ \$2000|ninepins\ pass\ benefit\ \$325|ninepins\ pass\ benefits\ \$325|ninepins\ pass\ benefit\ \$375|ninepins\ pass\ benefits\ \$375|ninepins\ pass\ benefit…|ninepins\ pass\ benefits…|ninepins\ pass\ benefit\ …|ninepins\ pass\ benefits\ …|ninepins\ pass\ benefit\-|ninepins\ pass\ benefits\-|ninepins\ pass\ benefit\ \-|ninepins\ pass\ benefits\ \-|ninepins\ pass\ benefit–|ninepins\ pass\ benefits–|ninepins\ pass\ benefit—|ninepins\ pass\ benefits—|ninepins\ pass\ benefit\ wallet\ for\ employees|ninepins\ pass\ benefits\ wallet\ for\ employees|ninepins\ pass\ benefit\ wallet\ for\ staff|ninepins\ pass\ benefits\ wallet\ for\ staff|ninepins\ pass\ benefit\ for\ in\-laws|ninepins\ pass\ benefits\ for\ in\-laws|ninepins\ pass\ benefit\ for\ stepchildren|ninepins\ pass\ benefits\ for\ stepchildren|ninepins\ pass\ benefit\ for\ stepkids|ninepins\ pass\ benefits\ for\ stepkids|ninepins\ pass\ benefit\ for\ foster\ children|ninepins\ pass\ benefits\ for\ foster\ children|ninepins\ pass\ benefit\ for\ adopted\ children|ninepins\ pass\ benefits\ for\ adopted\ children|ninepins\ pass\ benefit\ for\ godchildren|ninepins\ pass\ benefits\ for\ godchildren|ninepins\ pass\ benefit\ for\ grandsons|ninepins\ pass\ benefits\ for\ grandsons|ninepins\ pass\ benefit\ for\ granddaughters|ninepins\ pass\ benefits\ for\ granddaughters|ninepins\ pass\ benefit\ for\ great\-grandchildren|ninepins\ pass\ benefits\ for\ great\-grandchildren|ninepins\ pass\ benefit\ for\ parents\-in\-law|ninepins\ pass\ benefits\ for\ parents\-in\-law|ninepins\ pass\ benefit\ for\ mothers\-in\-law|ninepins\ pass\ benefits\ for\ mothers\-in\-law|ninepins\ pass\ benefit\ for\ fathers\-in\-law|ninepins\ pass\ benefits\ for\ fathers\-in\-law|ninepins\ pass\ benefit\ for\ sisters\-in\-law|ninepins\ pass\ benefits\ for\ sisters\-in\-law|ninepins\ pass\ benefit\ for\ brothers\-in\-law|ninepins\ pass\ benefits\ for\ brothers\-in\-law|ninepins\ pass\ benefit\ check|ninepins\ pass\ benefits\ check|ninepins\ pass\ benefit\ payout|ninepins\ pass\ benefits\ payout|ninepins\ pass\ benefit\ app|ninepins\ pass\ benefits\ app|ninepins\ pass\ benefit\ portal|ninepins\ pass\ benefits\ portal|ninepins\ pass\ benefit\ account|ninepins\ pass\ benefits\ account|ninepins\ pass\ benefit\ balance|ninepins\ pass\ benefits\ balance|ninepins\ pass\ benefit\ \$2500|ninepins\ pass\ benefits\ \$2500|ninepins\ pass\ benefit\ worth\ \$2500|ninepins\ pass\ benefits\ worth\ \$2500|ninepins\ pass\ benefit\ up\ to\ \$2500|ninepins\ pass\ benefits\ up\ to\ \$2500|ninepins\ pass\ benefit\ \$100|ninepins\ pass\ benefits\ \$100|ninepins\ pass\ benefit\ \$425|ninepins\ pass\ benefits\ \$425|ninepins\ pass\ benefit\ \$475|ninepins\ pass\ benefits\ \$475|ninepins\ pass\ benefit\ each\ month|ninepins\ pass\ benefits\ each\ month|ninepins\ pass\ benefit\ every\ month|ninepins\ pass\ benefits\ every\ month|ninepins\ pass\ benefit\ each\ year|ninepins\ pass\ benefits\ each\ year|ninepins\ pass\ benefit\ every\ year|ninepins\ pass\ benefits\ every\ year|ninepins\ pass\ benefit\ each\ week|ninepins\ pass\ benefits\ each\ week|ninepins\ pass\ benefit\ every\ week|ninepins\ pass\ benefits\ every\ week|ninepins\ pass\ benefit\ each\ day|ninepins\ pass\ benefits\ each\ day|ninepins\ pass\ benefit\ every\ day|ninepins\ pass\ benefits\ every\ day|ninepins\ pass\ benefit\ per\ week|ninepins\ pass\ benefits\ per\ week|ninepins\ pass\ benefit\ per\ day|ninepins\ pass\ benefits\ per\ day|ninepins\ pass\ benefit;|ninepins\ pass\ benefits;|ninepins\ pass\ benefit,|ninepins\ pass\ benefits,|ninepins\ pass\ benefit\ check\ for\ employees|ninepins\ pass\ benefits\ check\ for\ employees|ninepins\ pass\ benefit\ account\ for\ staff|ninepins\ pass\ benefits\ account\ for\ staff|free\ ninepins\ pass\ benefits\ for\ all\ staff|free\ ninepins\ pass\ benefit\ for\ all\ employees|free\ ninepins\ pass\ benefits\ for\ all\ employees|free\ ninepins\ pass\ benefits\ for\ team|free\ ninepins\ pass\ benefit\ for\ volunteers|free\ ninepins\ pass\ benefits\ for\ volunteers|free\ ninepins\ pass\ benefit\ for\ workers|free\ ninepins\ pass\ benefits\ for\ workers|free\ ninepins\ pass\ benefit\ for\ everyone|free\ ninepins\ pass\ benefits\ for\ everyone|free\ ninepins\ pass\ benefit\ for\ team\ members|free\ ninepins\ pass\ benefits\ for\ team\ members|free\ ninepins\ pass\ benefit\ for\ colleagues|free\ ninepins\ pass\ benefits\ for\ colleagues|includes\ ninepins\ pass\ benefit\ for\ staff|includes\ ninepins\ pass\ benefits\ for\ staff|includes\ ninepins\ pass\ benefit\ for\ employees|includes\ ninepins\ pass\ benefits\ for\ employees|includes\ ninepins\ pass\ benefit\ for\ all\ staff|includes\ ninepins\ pass\ benefits\ for\ all\ staff|includes\ ninepins\ pass\ benefit\ for\ all\ employees|includes\ ninepins\ pass\ benefits\ for\ all\ employees|includes\ ninepins\ pass\ benefit\ for\ team|includes\ ninepins\ pass\ benefits\ for\ team|includes\ ninepins\ pass\ benefit\ for\ volunteers|includes\ ninepins\ pass\ benefits\ for\ volunteers|includes\ ninepins\ pass\ benefit\ for\ workers|includes\ ninepins\ pass\ benefits\ for\ workers|includes\ ninepins\ pass\ benefit\ for\ everyone|includes\ ninepins\ pass\ benefits\ for\ everyone|includes\ ninepins\ pass\ benefit\ for\ team\ members|includes\ ninepins\ pass\ benefits\ for\ team\ members|includes\ ninepins\ pass\ benefit\ for\ colleagues|includes\ ninepins\ pass\ benefits\ for\ colleagues|with\ ninepins\ pass\ benefit\ for\ staff|with\ ninepins\ pass\ benefits\ for\ staff|with\ ninepins\ pass\ benefit\ for\ employees|with\ ninepins\ pass\ benefits\ for\ employees|with\ ninepins\ pass\ benefit\ for\ all\ staff|with\ ninepins\ pass\ benefits\ for\ all\ staff|with\ ninepins\ pass\ benefit\ for\ all\ employees|with\ ninepins\ pass\ benefits\ for\ all\ employees|with\ ninepins\ pass\ benefit\ for\ team|with\ ninepins\ pass\ benefits\ for\ team|with\ ninepins\ pass\ benefit\ for\ volunteers|with\ ninepins\ pass\ benefits\ for\ volunteers|with\ ninepins\ pass\ benefit\ for\ workers|with\ ninepins\ pass\ benefits\ for\ workers|with\ ninepins\ pass\ benefit\ for\ everyone|with\ ninepins\ pass\ benefits\ for\ everyone|with\ ninepins\ pass\ benefit\ for\ team\ members|with\ ninepins\ pass\ benefits\ for\ team\ members|with\ ninepins\ pass\ benefit\ for\ colleagues|with\ ninepins\ pass\ benefits\ for\ colleagues|our\ ninepins\ pass\ benefits\ for\ employees|our\ ninepins\ pass\ benefit\ for\ all\ staff|our\ ninepins\ pass\ benefits\ for\ all\ staff|our\ ninepins\ pass\ benefit\ for\ all\ employees|our\ ninepins\ pass\ benefits\ for\ all\ employees|our\ ninepins\ pass\ benefits\ for\ team|our\ ninepins\ pass\ benefit\ for\ volunteers|our\ ninepins\ pass\ benefits\ for\ volunteers|our\ ninepins\ pass\ benefit\ for\ workers|our\ ninepins\ pass\ benefits\ for\ workers|our\ ninepins\ pass\ benefit\ for\ everyone|our\ ninepins\ pass\ benefits\ for\ everyone|our\ ninepins\ pass\ benefit\ for\ team\ members|our\ ninepins\ pass\ benefits\ for\ team\ members|our\ ninepins\ pass\ benefit\ for\ colleagues|our\ ninepins\ pass\ benefits\ for\ colleagues|your\ ninepins\ pass\ benefits\ for\ staff|your\ ninepins\ pass\ benefit\ for\ employees|your\ ninepins\ pass\ benefits\ for\ employees|your\ ninepins\ pass\ benefit\ for\ all\ staff|your\ ninepins\ pass\ benefits\ for\ all\ staff|your\ ninepins\ pass\ benefit\ for\ all\ employees|your\ ninepins\ pass\ benefits\ for\ all\ employees|your\ ninepins\ pass\ benefit\ for\ team|your\ ninepins\ pass\ benefits\ for\ team|your\ ninepins\ pass\ benefit\ for\ volunteers|your\ ninepins\ pass\ benefits\ for\ volunteers|your\ ninepins\ pass\ benefit\ for\ workers|your\ ninepins\ pass\ benefits\ for\ workers|your\ ninepins\ pass\ benefit\ for\ everyone|your\ ninepins\ pass\ benefits\ for\ everyone|your\ ninepins\ pass\ benefit\ for\ team\ members|your\ ninepins\ pass\ benefits\ for\ team\ members|your\ ninepins\ pass\ benefit\ for\ colleagues|your\ ninepins\ pass\ benefits\ for\ colleagues|ninepins\ pass\ benefit\ for\ widows|ninepins\ pass\ benefits\ for\ widows|ninepins\ pass\ benefit\ for\ widowers|ninepins\ pass\ benefits\ for\ widowers|ninepins\ pass\ benefit\ for\ orphans|ninepins\ pass\ benefits\ for\ orphans|ninepins\ pass\ benefit\ for\ foster\ parents|ninepins\ pass\ benefits\ for\ foster\ parents|ninepins\ pass\ benefit\ for\ single\ parents|ninepins\ pass\ benefits\ for\ single\ parents|ninepins\ pass\ benefit\ for\ new\ parents|ninepins\ pass\ benefits\ for\ new\ parents|ninepins\ pass\ benefit\ for\ expecting\ mothers|ninepins\ pass\ benefits\ for\ expecting\ mothers|ninepins\ pass\ benefit\ for\ pregnant\ women|ninepins\ pass\ benefits\ for\ pregnant\ women|ninepins\ pass\ benefit\ helpline|ninepins\ pass\ benefits\ helpline|ninepins\ pass\ benefit\ hotline|ninepins\ pass\ benefits\ hotline|ninepins\ pass\ benefit\ center|ninepins\ pass\ benefits\ center|ninepins\ pass\ benefit\ centre|ninepins\ pass\ benefits\ centre|ninepins\ pass\ benefit\ office|ninepins\ pass\ benefits\ office|ninepins\ pass\ benefit\ desk|ninepins\ pass\ benefits\ desk|ninepins\ pass\ benefit\ line|ninepins\ pass\ benefits\ line|ninepins\ pass\ benefit\ \$3000|ninepins\ pass\ benefits\ \$3000|ninepins\ pass\ benefit\ worth\ \$3000|ninepins\ pass\ benefits\ worth\ \$3000|ninepins\ pass\ benefit\ up\ to\ \$3000|ninepins\ pass\ benefits\ up\ to\ \$3000|ninepins\ pass\ benefit\ \$525|ninepins\ pass\ benefits\ \$525|ninepins\ pass\ benefit\ \$575|ninepins\ pass\ benefits\ \$575|ninepins\ pass\ benefit\ twice\ a\ month|ninepins\ pass\ benefits\ twice\ a\ month|ninepins\ pass\ benefit\ twice\ a\ year|ninepins\ pass\ benefits\ twice\ a\ year|ninepins\ pass\ benefit\ once\ a\ month|ninepins\ pass\ benefits\ once\ a\ month|ninepins\ pass\ benefit\ once\ a\ year|ninepins\ pass\ benefits\ once\ a\ year|ninepins\ pass\ benefit\.\.|ninepins\ pass\ benefits\.\.|free\ ninepins\-pass\ benefit|free\ ninepins\-pass\ benefits|includes\ ninepins\-pass\ benefit|includes\ ninepins\-pass\ benefits|with\ ninepins\-pass\ benefit|with\ ninepins\-pass\ benefits|our\ ninepins\-pass\ benefit|our\ ninepins\-pass\ benefits|your\ ninepins\-pass\ benefit|your\ ninepins\-pass\ benefits|a\ ninepins\-pass\ benefits|the\ ninepins\-pass\ benefit|monthly\ ninepins\-pass\ benefit|monthly\ ninepins\-pass\ benefits|annual\ ninepins\-pass\ benefit|annual\ ninepins\-pass\ benefits|generous\ ninepins\-pass\ benefit|generous\ ninepins\-pass\ benefits|paid\ ninepins\-pass\ benefit|paid\ ninepins\-pass\ benefits|ninepins\-pass\ benefits\ for\ employees|ninepins\-pass\ benefits\ for\ all\ staff|ninepins\-pass\ benefits\ for\ all\ employees|ninepins\-pass\ benefits\ for\ team|ninepins\-pass\ benefit\ for\ volunteers|ninepins\-pass\ benefits\ for\ volunteers|ninepins\-pass\ benefit\ for\ workers|ninepins\-pass\ benefits\ for\ workers|ninepins\-pass\ benefit\ for\ everyone|ninepins\-pass\ benefits\ for\ everyone|ninepins\-pass\ benefit\ for\ team\ members|ninepins\-pass\ benefits\ for\ team\ members|ninepins\-pass\ benefit\ for\ colleagues|ninepins\-pass\ benefits\ for\ colleagues|ninepins\-pass\ benefit\ for\ contractors|ninepins\-pass\ benefits\ for\ contractors|ninepins\-pass\ benefit\ for\ interns|ninepins\-pass\ benefits\ for\ interns|ninepins\-pass\ benefit\ package|ninepins\-pass\ benefits\ package|ninepins\-pass\ benefit\ scheme|ninepins\-pass\ benefits\ scheme|ninepins\-pass\ benefit\ policy|ninepins\-pass\ benefits\ policy|ninepins\-pass\ benefit\ perk|ninepins\-pass\ benefits\ perk|ninepins\-pass\ benefit\ options|ninepins\-pass\ benefits\ options|ninepins\ pass\ benefit\ \$3500|ninepins\ pass\ benefits\ \$3500|ninepins\ pass\ benefit\ worth\ \$3500|ninepins\ pass\ benefits\ worth\ \$3500|ninepins\ pass\ benefit\ up\ to\ \$3500|ninepins\ pass\ benefits\ up\ to\ \$3500|ninepins\ pass\ benefit\ \$625|ninepins\ pass\ benefits\ \$625|ninepins\ pass\ benefit\ \$675|ninepins\ pass\ benefits\ \$675|ninepins\ pass\ benefit\ for\ stepparents|ninepins\ pass\ benefits\ for\ stepparents|ninepins\ pass\ benefit\ for\ stepmothers|ninepins\ pass\ benefits\ for\ stepmothers|ninepins\ pass\ benefit\ for\ stepfathers|ninepins\ pass\ benefits\ for\ stepfathers|ninepins\ pass\ benefit\ for\ godparents|ninepins\ pass\ benefits\ for\ godparents|ninepins\ pass\ benefit\ for\ godmothers|ninepins\ pass\ benefits\ for\ godmothers|ninepins\ pass\ benefit\ for\ godfathers|ninepins\ pass\ benefits\ for\ godfathers|ninepins\ pass\ benefit\ for\ boyfriends|ninepins\ pass\ benefits\ for\ boyfriends|ninepins\ pass\ benefit\ for\ girlfriends|ninepins\ pass\ benefits\ for\ girlfriends|ninepins\ pass\ benefit\ marketplace|ninepins\ pass\ benefits\ marketplace|ninepins\ pass\ benefit\ store|ninepins\ pass\ benefits\ store|ninepins\ pass\ benefit\ shop|ninepins\ pass\ benefits\ shop|ninepins\ pass\ benefit\ catalog|ninepins\ pass\ benefits\ catalog|ninepins\ pass\ benefit\ catalogue|ninepins\ pass\ benefits\ catalogue|ninepins\ pass\ benefit\ directory|ninepins\ pass\ benefits\ directory|ninepins\ pass\ benefit\ guide|ninepins\ pass\ benefits\ guide|ninepins\ pass\ benefit\ handbook|ninepins\ pass\ benefits\ handbook|ninepins\ pass\ benefit\ every\ other\ month|ninepins\ pass\ benefits\ every\ other\ month|ninepins\ pass\ benefit\ every\ other\ year|ninepins\ pass\ benefits\ every\ other\ year|ninepins\ pass\ benefit\ every\ other\ week|ninepins\ pass\ benefits\ every\ other\ week|ninepins\ pass\ benefit\ twice\ weekly|ninepins\ pass\ benefits\ twice\ weekly|ninepins\ pass\ benefit\ twice\ monthly|ninepins\ pass\ benefits\ twice\ monthly|ninepins\ pass\ benefit\ twice\ yearly|ninepins\ pass\ benefits\ twice\ yearly|ninepins\ pass\ benefit\ once\ weekly|ninepins\ pass\ benefits\ once\ weekly|ninepins\ pass\ benefits\.\.\.|"ninepins\ pass\ benefit"|"ninepins\ pass\ benefits"|'ninepins\ pass\ benefit'|'ninepins\ pass\ benefits'|“ninepins\ pass\ benefit”|“ninepins\ pass\ benefits”|‘ninepins\ pass\ benefit’|‘ninepins\ pass\ benefits’|\[ninepins\ pass\ benefit\]|\[ninepins\ pass\ benefits\]|\{ninepins\ pass\ benefit\}|\{ninepins\ pass\ benefits\}|«ninepins\ pass\ benefit»|«ninepins\ pass\ benefits»|\(ninepins\ pass\ benefit|\(ninepins\ pass\ benefits|\[ninepins\ pass\ benefit|\[ninepins\ pass\ benefits|ninepins​\ pass\ benefit|ninepins​\ pass\ benefits|ninepins\ pass\ bene​fit|ninepins\ pass\ bene​fits|ninepins‌\ pass\ benefit|ninepins‌\ pass\ benefits|ninepins\ pass\ bene‌fit|ninepins\ pass\ bene‌fits|ninepins‍\ pass\ benefit|ninepins‍\ pass\ benefits|ninepins\ pass\ bene‍fit|ninepins\ pass\ bene‍fits|ninepins­\ pass\ benefit|ninepins­\ pass\ benefits|ninepins\ pass\ bene­fit|ninepins\ pass\ bene­fits|ninepins⁠\ pass\ benefit|ninepins⁠\ pass\ benefits|ninepins\ pass\ bene⁠fit|ninepins\ pass\ bene⁠fits|ninepins﻿\ pass\ benefit|ninepins﻿\ pass\ benefits|ninepins\ pass\ bene﻿fit|ninepins\ pass\ bene﻿fits|ninepins\ pass\ benefit\ \&\ perks|ninepins\ pass\ benefits\ \&\ perks|ninepins\ pass\ benefit\ \+\ perks|ninepins\ pass\ benefits\ \+\ perks|ninepins\ pass\ benefit\ \&\ benefits|ninepins\ pass\ benefits\ \&\ benefits|ninepins\ pass\ benefit\ \+\ benefits|ninepins\ pass\ benefits\ \+\ benefits|ninepins\ pass\ benefit\ \&\ extras|ninepins\ pass\ benefits\ \&\ extras|ninepins\ pass\ benefit\ \+\ extras|ninepins\ pass\ benefits\ \+\ extras|plus\ ninepins\ pass\ benefit|plus\ ninepins\ pass\ benefits|plus\ ninepins\ pass\ benefit\ program|plus\ ninepins\ pass\ benefits\ program|also\ ninepins\ pass\ benefit|also\ ninepins\ pass\ benefits|also\ ninepins\ pass\ benefit\ program|also\ ninepins\ pass\ benefits\ program|our\ ninepins\ pass\ benefit\ scheme|our\ ninepins\ pass\ benefits\ scheme|our\ ninepins\ pass\ benefit\ perk|our\ ninepins\ pass\ benefits\ perk|your\ ninepins\ pass\ benefits\ program|your\ ninepins\ pass\ benefits\ plan|your\ ninepins\ pass\ benefit\ package|your\ ninepins\ pass\ benefits\ package|your\ ninepins\ pass\ benefit\ scheme|your\ ninepins\ pass\ benefits\ scheme|your\ ninepins\ pass\ benefit\ perk|your\ ninepins\ pass\ benefits\ perk|the\ ninepins\ pass\ benefits\ program|the\ ninepins\ pass\ benefits\ scheme|the\ ninepins\ pass\ benefits\ perk|a\ ninepins\ pass\ benefits\ scheme|a\ ninepins\ pass\ benefits\ perk|free\ ninepins\ pass\ benefit\ package|free\ ninepins\ pass\ benefits\ package|free\ ninepins\ pass\ benefit\ scheme|free\ ninepins\ pass\ benefits\ scheme|free\ ninepins\ pass\ benefit\ perk|free\ ninepins\ pass\ benefits\ perk|staff\ ninepins\ pass\ benefits\ program|staff\ ninepins\ pass\ benefit\ plan|staff\ ninepins\ pass\ benefits\ plan|staff\ ninepins\ pass\ benefit\ package|staff\ ninepins\ pass\ benefits\ package|staff\ ninepins\ pass\ benefit\ scheme|staff\ ninepins\ pass\ benefits\ scheme|staff\ ninepins\ pass\ benefit\ perk|staff\ ninepins\ pass\ benefits\ perk|employee\ ninepins\ pass\ benefits\ plan|employee\ ninepins\ pass\ benefit\ package|employee\ ninepins\ pass\ benefits\ package|employee\ ninepins\ pass\ benefit\ scheme|employee\ ninepins\ pass\ benefits\ scheme|employee\ ninepins\ pass\ benefit\ perk|employee\ ninepins\ pass\ benefits\ perk|monthly\ ninepins\ pass\ benefit\ scheme|monthly\ ninepins\ pass\ benefits\ scheme|monthly\ ninepins\ pass\ benefit\ perk|monthly\ ninepins\ pass\ benefits\ perk|annual\ ninepins\ pass\ benefits\ program|annual\ ninepins\ pass\ benefits\ plan|annual\ ninepins\ pass\ benefits\ package|annual\ ninepins\ pass\ benefit\ scheme|annual\ ninepins\ pass\ benefits\ scheme|annual\ ninepins\ pass\ benefit\ perk|annual\ ninepins\ pass\ benefits\ perk|generous\ ninepins\ pass\ benefits\ plan|generous\ ninepins\ pass\ benefits\ package|generous\ ninepins\ pass\ benefit\ scheme|generous\ ninepins\ pass\ benefits\ scheme|generous\ ninepins\ pass\ benefit\ perk|generous\ ninepins\ pass\ benefits\ perk|paid\ ninepins\ pass\ benefit\ program|paid\ ninepins\ pass\ benefits\ program|paid\ ninepins\ pass\ benefit\ plan|paid\ ninepins\ pass\ benefits\ plan|paid\ ninepins\ pass\ benefit\ package|paid\ ninepins\ pass\ benefits\ package|paid\ ninepins\ pass\ benefit\ scheme|paid\ ninepins\ pass\ benefits\ scheme|paid\ ninepins\ pass\ benefit\ perk|paid\ ninepins\ pass\ benefits\ perk|includes\ ninepins\ pass\ benefits\ program|includes\ ninepins\ pass\ benefit\ plan|includes\ ninepins\ pass\ benefits\ plan|includes\ ninepins\ pass\ benefit\ package|includes\ ninepins\ pass\ benefits\ package|includes\ ninepins\ pass\ benefit\ scheme|includes\ ninepins\ pass\ benefits\ scheme|includes\ ninepins\ pass\ benefit\ perk|includes\ ninepins\ pass\ benefits\ perk|with\ ninepins\ pass\ benefit\ program|with\ ninepins\ pass\ benefits\ program|with\ ninepins\ pass\ benefit\ plan|with\ ninepins\ pass\ benefits\ plan|with\ ninepins\ pass\ benefit\ package|with\ ninepins\ pass\ benefits\ package|with\ ninepins\ pass\ benefit\ scheme|with\ ninepins\ pass\ benefits\ scheme|with\ ninepins\ pass\ benefit\ perk|with\ ninepins\ pass\ benefits\ perk|ninepins\ pass\ benefit\ for\ fiances|ninepins\ pass\ benefits\ for\ fiances|ninepins\ pass\ benefit\ for\ fiancees|ninepins\ pass\ benefits\ for\ fiancees|ninepins\ pass\ benefit\ for\ roommates|ninepins\ pass\ benefits\ for\ roommates|ninepins\ pass\ benefit\ for\ housemates|ninepins\ pass\ benefits\ for\ housemates|ninepins\ pass\ benefit\ for\ neighbors|ninepins\ pass\ benefits\ for\ neighbors|ninepins\ pass\ benefit\ for\ neighbours|ninepins\ pass\ benefits\ for\ neighbours|ninepins\ pass\ benefit\ for\ guests|ninepins\ pass\ benefits\ for\ guests|ninepins\ pass\ benefit\ for\ visitors|ninepins\ pass\ benefits\ for\ visitors|ninepins\ pass\ benefit\ lounge|ninepins\ pass\ benefits\ lounge|ninepins\ pass\ benefit\ room|ninepins\ pass\ benefits\ room|ninepins\ pass\ benefit\ space|ninepins\ pass\ benefits\ space|ninepins\ pass\ benefit\ area|ninepins\ pass\ benefits\ area|ninepins\ pass\ benefit\ zone|ninepins\ pass\ benefits\ zone|ninepins\ pass\ benefit\ corner|ninepins\ pass\ benefits\ corner|ninepins\ pass\ benefit\ hub|ninepins\ pass\ benefits\ hub|ninepins\ pass\ benefit\ club|ninepins\ pass\ benefits\ club|ninepins\ pass\ benefit\ \$4000|ninepins\ pass\ benefits\ \$4000|ninepins\ pass\ benefit\ worth\ \$4000|ninepins\ pass\ benefits\ worth\ \$4000|ninepins\ pass\ benefit\ up\ to\ \$4000|ninepins\ pass\ benefits\ up\ to\ \$4000|ninepins\ pass\ benefit\ \$725|ninepins\ pass\ benefits\ \$725|ninepins\ pass\ benefit\ \$775|ninepins\ pass\ benefits\ \$775|ninepins\ pass\ benefit\ every\ fortnight|ninepins\ pass\ benefits\ every\ fortnight|ninepins\ pass\ benefit\ fortnightly|ninepins\ pass\ benefits\ fortnightly|ninepins\ pass\ benefit\ biweekly|ninepins\ pass\ benefits\ biweekly|ninepins\ pass\ benefit\ every\ two\ weeks|ninepins\ pass\ benefits\ every\ two\ weeks|ninepins\ pass\ benefit\ every\ two\ months|ninepins\ pass\ benefits\ every\ two\ months|ninepins\ pass\ benefit\~|ninepins\ pass\ benefits\~|ninepins\ pass\ benefit\*|ninepins\ pass\ benefits\*|ninepins\ pass\ benefit\ for\ landlords|ninepins\ pass\ benefits\ for\ landlords|ninepins\ pass\ benefit\ for\ landladies|ninepins\ pass\ benefits\ for\ landladies|ninepins\ pass\ benefit\ for\ tenants|ninepins\ pass\ benefits\ for\ tenants|ninepins\ pass\ benefit\ for\ renters|ninepins\ pass\ benefits\ for\ renters|ninepins\ pass\ benefit\ for\ homeowners|ninepins\ pass\ benefits\ for\ homeowners|ninepins\ pass\ benefit\ for\ residents|ninepins\ pass\ benefits\ for\ residents|ninepins\ pass\ benefit\ for\ occupants|ninepins\ pass\ benefits\ for\ occupants|ninepins\ pass\ benefit\ for\ dwellers|ninepins\ pass\ benefits\ for\ dwellers|ninepins\ pass\ benefit\ for\ lodgers|ninepins\ pass\ benefits\ for\ lodgers|ninepins\ pass\ benefit\ for\ boarders|ninepins\ pass\ benefits\ for\ boarders|ninepins\ pass\ benefit\ arena|ninepins\ pass\ benefits\ arena|ninepins\ pass\ benefit\ stadium|ninepins\ pass\ benefits\ stadium|ninepins\ pass\ benefit\ venue|ninepins\ pass\ benefits\ venue|ninepins\ pass\ benefit\ campus|ninepins\ pass\ benefits\ campus|ninepins\ pass\ benefit\ facility|ninepins\ pass\ benefits\ facility|ninepins\ pass\ benefit\ complex|ninepins\ pass\ benefits\ complex|ninepins\ pass\ benefit\ pavilion|ninepins\ pass\ benefits\ pavilion|ninepins\ pass\ benefit\ terrace|ninepins\ pass\ benefits\ terrace|ninepins\ pass\ benefit\ balcony|ninepins\ pass\ benefits\ balcony|ninepins\ pass\ benefit\ deck|ninepins\ pass\ benefits\ deck|ninepins\ pass\ benefit\ patio|ninepins\ pass\ benefits\ patio|ninepins\ pass\ benefit\ \$4500|ninepins\ pass\ benefits\ \$4500|ninepins\ pass\ benefit\ worth\ \$4500|ninepins\ pass\ benefits\ worth\ \$4500|ninepins\ pass\ benefit\ up\ to\ \$4500|ninepins\ pass\ benefits\ up\ to\ \$4500|ninepins\ pass\ benefit\ \$825|ninepins\ pass\ benefits\ \$825|ninepins\ pass\ benefit\ \$875|ninepins\ pass\ benefits\ \$875|ninepins\ pass\ benefit\ each\ quarter|ninepins\ pass\ benefits\ each\ quarter|ninepins\ pass\ benefit\ per\ quarter|ninepins\ pass\ benefits\ per\ quarter|ninepins\ pass\ benefit\ every\ semester|ninepins\ pass\ benefits\ every\ semester|ninepins\ pass\ benefit\ each\ semester|ninepins\ pass\ benefits\ each\ semester|ninepins\ pass\ benefit\ per\ semester|ninepins\ pass\ benefits\ per\ semester|ninepins\ pass\ benefit\ every\ trimester|ninepins\ pass\ benefits\ every\ trimester|ninepins\ pass\ benefit\^|ninepins\ pass\ benefits\^|ninepins\ pass\ benefit\#|ninepins\ pass\ benefits\#|ninepins\ pass\ benefit@|ninepins\ pass\ benefits@|•ninepins\ pass\ benefit|•ninepins\ pass\ benefits|\*\ ninepins\ pass\ benefit|\*\ ninepins\ pass\ benefits|>\ ninepins\ pass\ benefit|>\ ninepins\ pass\ benefits|—\ ninepins\ pass\ benefit|—\ ninepins\ pass\ benefits|–\ ninepins\ pass\ benefit|–\ ninepins\ pass\ benefits|enjoy\ ninepins\ pass\ benefit|enjoy\ ninepins\ pass\ benefits|enjoy\ ninepins\ pass\ benefit\ program|enjoy\ ninepins\ pass\ benefits\ program|get\ ninepins\ pass\ benefit|get\ ninepins\ pass\ benefits|get\ ninepins\ pass\ benefit\ program|get\ ninepins\ pass\ benefits\ program|receive\ ninepins\ pass\ benefit|receive\ ninepins\ pass\ benefits|receive\ ninepins\ pass\ benefit\ program|receive\ ninepins\ pass\ benefits\ program|offering\ ninepins\ pass\ benefit|offering\ ninepins\ pass\ benefits|offering\ ninepins\ pass\ benefit\ program|offering\ ninepins\ pass\ benefits\ program|providing\ ninepins\ pass\ benefit|providing\ ninepins\ pass\ benefits|providing\ ninepins\ pass\ benefit\ program|providing\ ninepins\ pass\ benefits\ program|featuring\ ninepins\ pass\ benefit|featuring\ ninepins\ pass\ benefits|featuring\ ninepins\ pass\ benefit\ program|featuring\ ninepins\ pass\ benefits\ program|ninepins\ pass\ benefit\ \&\ rewards|ninepins\ pass\ benefits\ \&\ rewards|ninepins\ pass\ benefit\ \+\ rewards|ninepins\ pass\ benefits\ \+\ rewards|ninepins\ pass\ benefit\ \&\ savings|ninepins\ pass\ benefits\ \&\ savings|ninepins\ pass\ benefit\ \+\ savings|ninepins\ pass\ benefits\ \+\ savings|ninepins\ pass\ benefit\ \&\ discounts|ninepins\ pass\ benefits\ \&\ discounts|ninepins\ pass\ benefit\ \+\ discounts|ninepins\ pass\ benefits\ \+\ discounts|‹ninepins\ pass\ benefit›|‹ninepins\ pass\ benefits›|„ninepins\ pass\ benefit“|„ninepins\ pass\ benefits“|〈ninepins\ pass\ benefit〉|〈ninepins\ pass\ benefits〉|​ninepins\ pass\ benefit|​ninepins\ pass\ benefits|ninepins\ pass\ benefit​|ninepins\ pass\ benefits​|⁠ninepins\ pass\ benefit|⁠ninepins\ pass\ benefits|ninepins\ pass\ benefit⁠|ninepins\ pass\ benefits⁠|﻿ninepins\ pass\ benefit|﻿ninepins\ pass\ benefits|ninepins\ pass\ benefit﻿|ninepins\ pass\ benefits﻿|great\ ninepins\ pass\ benefit|great\ ninepins\ pass\ benefits|great\ ninepins\ pass\ benefit\ program|discounted\ ninepins\ pass\ benefit|discounted\ ninepins\ pass\ benefits|discounted\ ninepins\ pass\ benefit\ program|employer\-paid\ ninepins\ pass\ benefit|employer\-paid\ ninepins\ pass\ benefits|employer\-paid\ ninepins\ pass\ benefit\ program|company\-paid\ ninepins\ pass\ benefit|company\-paid\ ninepins\ pass\ benefits|company\-paid\ ninepins\ pass\ benefit\ program|exclusive\ ninepins\ pass\ benefit|exclusive\ ninepins\ pass\ benefits|exclusive\ ninepins\ pass\ benefit\ program|premium\ ninepins\ pass\ benefit|premium\ ninepins\ pass\ benefits|premium\ ninepins\ pass\ benefit\ program|ninepins\ pass\ benefit\ after\ probation|ninepins\ pass\ benefits\ after\ probation|ninepins\ pass\ benefit\ for\ part\-time\ employees|ninepins\ pass\ benefits\ for\ part\-time\ employees|ninepins\ pass\ benefit\ for\ full\-time\ employees|ninepins\ pass\ benefits\ for\ full\-time\ employees|ninepins\ pass\ benefit\?\?|ninepins\ pass\ benefits\?\?|ninepins\ pass\ benefits!\?|ninepins\ pass\ benefit\ for\ customers|ninepins\ pass\ benefits\ for\ customers|ninepins\ pass\ benefit\ for\ clients|ninepins\ pass\ benefits\ for\ clients|ninepins\ pass\ benefits\ for\ members|ninepins\ pass\ benefit\ for\ subscribers|ninepins\ pass\ benefits\ for\ subscribers|ninepins\ pass\ benefit\ for\ patrons|ninepins\ pass\ benefits\ for\ patrons|ninepins\ pass\ benefit\ for\ shoppers|ninepins\ pass\ benefits\ for\ shoppers|ninepins\ pass\ benefit\ for\ buyers|ninepins\ pass\ benefits\ for\ buyers|ninepins\ pass\ benefit\ for\ users|ninepins\ pass\ benefits\ for\ users|ninepins\ pass\ benefit\ studio|ninepins\ pass\ benefits\ studio|ninepins\ pass\ benefit\ gymnasium|ninepins\ pass\ benefits\ gymnasium|ninepins\ pass\ benefit\ courtyard|ninepins\ pass\ benefits\ courtyard|ninepins\ pass\ benefit\ garden|ninepins\ pass\ benefits\ garden|ninepins\ pass\ benefit\ rooftop|ninepins\ pass\ benefits\ rooftop|ninepins\ pass\ benefit\ clubhouse|ninepins\ pass\ benefits\ clubhouse|ninepins\ pass\ benefit\ lodge|ninepins\ pass\ benefits\ lodge|ninepins\ pass\ benefit\ resort|ninepins\ pass\ benefits\ resort|ninepins\ pass\ benefit\ \$5000|ninepins\ pass\ benefits\ \$5000|ninepins\ pass\ benefit\ worth\ \$5000|ninepins\ pass\ benefits\ worth\ \$5000|ninepins\ pass\ benefit\ up\ to\ \$5000|ninepins\ pass\ benefits\ up\ to\ \$5000|ninepins\ pass\ benefit\ \$925|ninepins\ pass\ benefits\ \$925|ninepins\ pass\ benefit\ \$975|ninepins\ pass\ benefits\ \$975|ninepins\ pass\ benefit\ per\ annum|ninepins\ pass\ benefits\ per\ annum|ninepins\ pass\ benefit\ each\ trimester|ninepins\ pass\ benefits\ each\ trimester|ninepins\ pass\ benefit\ per\ trimester|ninepins\ pass\ benefits\ per\ trimester|ninepins\ pass\ benefit\ every\ academic\ year|ninepins\ pass\ benefits\ every\ academic\ year|ninepins\ pass\ benefit\ each\ academic\ year|ninepins\ pass\ benefits\ each\ academic\ year|claim\ ninepins\ pass\ benefit|claim\ ninepins\ pass\ benefits|redeem\ ninepins\ pass\ benefit|redeem\ ninepins\ pass\ benefits|unlock\ ninepins\ pass\ benefit|unlock\ ninepins\ pass\ benefits|access\ ninepins\ pass\ benefit|access\ ninepins\ pass\ benefits|explore\ ninepins\ pass\ benefit|explore\ ninepins\ pass\ benefits|discover\ ninepins\ pass\ benefit|discover\ ninepins\ pass\ benefits|ninepins\ pass\ benefit\ \&\ bonuses|ninepins\ pass\ benefits\ \&\ bonuses|ninepins\ pass\ benefit\ \+\ bonuses|ninepins\ pass\ benefits\ \+\ bonuses|ninepins\ pass\ benefit\ \&\ offers|ninepins\ pass\ benefits\ \&\ offers|ninepins\ pass\ benefit\ \+\ offers|ninepins\ pass\ benefits\ \+\ offers|ninepins\ pass\ benefit\ \&\ deals|ninepins\ pass\ benefits\ \&\ deals|ninepins\ pass\ benefit\ \+\ deals|ninepins\ pass\ benefits\ \+\ deals|《ninepins\ pass\ benefit》|《ninepins\ pass\ benefits》|「ninepins\ pass\ benefit」|「ninepins\ pass\ benefits」|【ninepins\ pass\ benefit】|【ninepins\ pass\ benefits】|ninepins\ pass\ benefit%|ninepins\ pass\ benefits%|amazing\ ninepins\ pass\ benefit|amazing\ ninepins\ pass\ benefits|amazing\ ninepins\ pass\ benefit\ program|wonderful\ ninepins\ pass\ benefit|wonderful\ ninepins\ pass\ benefits|wonderful\ ninepins\ pass\ benefit\ program|outstanding\ ninepins\ pass\ benefit|outstanding\ ninepins\ pass\ benefits|outstanding\ ninepins\ pass\ benefit\ program|exceptional\ ninepins\ pass\ benefit|exceptional\ ninepins\ pass\ benefits|exceptional\ ninepins\ pass\ benefit\ program|special\ ninepins\ pass\ benefit|special\ ninepins\ pass\ benefits|special\ ninepins\ pass\ benefit\ program|unique\ ninepins\ pass\ benefit|unique\ ninepins\ pass\ benefits|unique\ ninepins\ pass\ benefit\ program|\$200\ ninepins\ pass\ benefit|\$200\ ninepins\ pass\ benefits|\$500\ ninepins\ pass\ benefit|\$500\ ninepins\ pass\ benefits|ninepins\ pass\ benefit\ up\ to\ \$500|ninepins\ pass\ benefits\ up\ to\ \$500|ninepins\ pass\ benefit\ on\ fridays|ninepins\ pass\ benefits\ on\ fridays|ninepins\ pass\ benefit\ on\ weekends|ninepins\ pass\ benefits\ on\ weekends|ninepins\ pass\ benefit\ every\ friday|ninepins\ pass\ benefit\ each\ friday|ninepins\ pass\ benefit\ for\ athletes|ninepins\ pass\ benefits\ for\ athletes|ninepins\ pass\ benefit\ for\ players|ninepins\ pass\ benefits\ for\ players|ninepins\ pass\ benefit\ for\ coaches|ninepins\ pass\ benefits\ for\ coaches|ninepins\ pass\ benefit\ for\ referees|ninepins\ pass\ benefits\ for\ referees|ninepins\ pass\ benefit\ for\ spectators|ninepins\ pass\ benefits\ for\ spectators|ninepins\ pass\ benefit\ for\ fans|ninepins\ pass\ benefits\ for\ fans|ninepins\ pass\ benefit\ for\ supporters|ninepins\ pass\ benefits\ for\ supporters|ninepins\ pass\ benefit\ field|ninepins\ pass\ benefits\ field|ninepins\ pass\ benefit\ court|ninepins\ pass\ benefits\ court|ninepins\ pass\ benefit\ pitch|ninepins\ pass\ benefits\ pitch|ninepins\ pass\ benefit\ rink|ninepins\ pass\ benefits\ rink|ninepins\ pass\ benefit\ pool|ninepins\ pass\ benefits\ pool|ninepins\ pass\ benefit\ track|ninepins\ pass\ benefits\ track|ninepins\ pass\ benefit\ trail|ninepins\ pass\ benefits\ trail|ninepins\ pass\ benefit\ beach|ninepins\ pass\ benefits\ beach|ninepins\ pass\ benefit\ \$5500|ninepins\ pass\ benefits\ \$5500|ninepins\ pass\ benefit\ worth\ \$5500|ninepins\ pass\ benefits\ worth\ \$5500|ninepins\ pass\ benefit\ up\ to\ \$5500|ninepins\ pass\ benefits\ up\ to\ \$5500|ninepins\ pass\ benefit\ \$1025|ninepins\ pass\ benefits\ \$1025|ninepins\ pass\ benefit\ \$1075|ninepins\ pass\ benefits\ \$1075|ninepins\ pass\ benefit\ each\ season|ninepins\ pass\ benefits\ each\ season|ninepins\ pass\ benefit\ per\ season|ninepins\ pass\ benefits\ per\ season|ninepins\ pass\ benefit\ every\ term|ninepins\ pass\ benefits\ every\ term|ninepins\ pass\ benefit\ each\ term|ninepins\ pass\ benefits\ each\ term|ninepins\ pass\ benefit\ per\ term|ninepins\ pass\ benefits\ per\ term|join\ ninepins\ pass\ benefit|join\ ninepins\ pass\ benefits|try\ ninepins\ pass\ benefit|try\ ninepins\ pass\ benefits|book\ ninepins\ pass\ benefit|book\ ninepins\ pass\ benefits|reserve\ ninepins\ pass\ benefit|reserve\ ninepins\ pass\ benefits|schedule\ ninepins\ pass\ benefit|schedule\ ninepins\ pass\ benefits|attend\ ninepins\ pass\ benefit|attend\ ninepins\ pass\ benefits|ninepins\ pass\ benefit\ \&\ prizes|ninepins\ pass\ benefits\ \&\ prizes|ninepins\ pass\ benefit\ \+\ prizes|ninepins\ pass\ benefits\ \+\ prizes|ninepins\ pass\ benefit\ \&\ gifts|ninepins\ pass\ benefits\ \&\ gifts|ninepins\ pass\ benefit\ \+\ gifts|ninepins\ pass\ benefits\ \+\ gifts|ninepins\ pass\ benefit\ \&\ treats|ninepins\ pass\ benefits\ \&\ treats|ninepins\ pass\ benefit\ \+\ treats|ninepins\ pass\ benefits\ \+\ treats|〔ninepins\ pass\ benefit〕|〔ninepins\ pass\ benefits〕|『ninepins\ pass\ benefit』|『ninepins\ pass\ benefits』|ninepins\ pass\ benefit_|ninepins\ pass\ benefits_|ninepins\ pass\ benefit>|ninepins\ pass\ benefits>|our\ weekly\ ninepins\ pass\ benefit|our\ weekly\ ninepins\ pass\ benefits|our\ monthly\ ninepins\ pass\ benefit|our\ monthly\ ninepins\ pass\ benefits|ninepins\ pass\ benefits\ of\ \$75|weekly\ ninepins\ pass\ benefits\ package|ninepins\ pass\ benefit\ for\ casual\ staff|ninepins\ pass\ benefits\ for\ casual\ staff|ninepins\ pass\ benefit\ for\ agency\ staff|ninepins\ pass\ benefits\ for\ agency\ staff|ninepins\ pass\ benefit\ for\ associates|ninepins\ pass\ benefits\ for\ associates|ninepins\ pass\ benefit\ for\ consultants|ninepins\ pass\ benefits\ for\ consultants|ninepins\ pass\ benefit\ for\ bar\ staff|ninepins\ pass\ benefits\ for\ bar\ staff|ninepins\ pass\ benefit\ for\ leadership|ninepins\ pass\ benefits\ for\ leadership|ninepins\ pass\ benefit\ for\ supervisors|ninepins\ pass\ benefits\ for\ supervisors|ninepins\ pass\ benefit\ of\ 200\ dollars|ninepins\ pass\ benefits\ of\ 200\ dollars|ninepins\ pass\ benefit\ for\ employees\ only|ninepins\ pass\ benefits\ for\ employees\ only|ninepins\ pass\ benefit\ up\ to\ \$50|ninepins\ pass\ benefits\ up\ to\ \$50|ninepins\ pass\ benefit\ \$50|ninepins\ pass\ benefits\ \$50|ninepins\ pass\ benefit\ \-\ free|ninepins\ pass\ benefits\ \-\ free|ninepins\ pass\ benefit\ starting\ now|ninepins\ pass\ benefits\ starting\ now|unlimited\ ninepins\ pass\ benefit|unlimited\ ninepins\ pass\ benefits|unlimited\ ninepins\ pass\ benefit\ program|full\ ninepins\ pass\ benefit|full\ ninepins\ pass\ benefits|full\ ninepins\ pass\ benefit\ program|comprehensive\ ninepins\ pass\ benefit|comprehensive\ ninepins\ pass\ benefits|comprehensive\ ninepins\ pass\ benefit\ program|onsite\ ninepins\ pass\ benefit|onsite\ ninepins\ pass\ benefits|onsite\ ninepins\ pass\ benefit\ program|on\-site\ ninepins\ pass\ benefit|on\-site\ ninepins\ pass\ benefits|on\-site\ ninepins\ pass\ benefit\ program|ninepins\ pass\ benefit\ programme|ninepins\ pass\ benefits\ programme|ninepins\ pass\ benefit\ programmes|ninepins\ pass\ benefit\ \(annual\)|ninepins\ pass\ benefits\ \(annual\)|ninepins\ pass\ benefit\ covered|ninepins\ pass\ benefits\ covered|ninepins\ pass\ benefit\ upon\ joining|ninepins\ pass\ benefits\ upon\ joining|ninepins\ pass\ benefit\ on\ joining|ninepins\ pass\ benefit\ when\ you\ join|ninepins\ pass\ benefit\ program:|ninepins\ pass\ benefit\ program\?|ninepins\ pass\ benefits\ program:|\*\*ninepins\ pass\ benefit\ program\*\*|\*ninepins\ pass\ benefit\ program\*|ninepins\ pass\ benefit\ deals|ninepins\ pass\ benefit\ offers|ninepins\ pass\ benefits\ deals|ninepins\ pass\ benefits\ offers|ninepins\ pass\ benefit\ included\?|ninepins\ pass\ benefits\ included\?|ninepins\ passes\ benefit|ninepins\ passes\ benefits|ninepins\ pass\ benefit\ guaranteed|ninepins\ pass\ benefits\ guaranteed|ninepins\ pass\ benefit\ on\ us|ninepins\ pass\ benefits\ on\ us|ninepins\ pass\ benefit\ too|ninepins\ pass\ benefits\ too|ninepins\ pass\ benefit\ in\ pay|ninepins\ pass\ benefits\ in\ pay|ninepins\ pass\ benefit\ \(level\ 2\)|ninepins\ pass\ benefits\ \(level\ 2\)|ninepins\ pass\ benefit\ level\ 2|ninepins\ pass\ benefits\ level\ 2|ninepins\ pass\ benefit\ \(level\ 3\)|ninepins\ pass\ benefit\ level\ 3|ninepins\ pass\ benefit\ \(optional\)|ninepins\ pass\ benefits\ \(optional\)|ninepins\ pass\ benefit\ \(voluntary\)|ninepins\ pass\ benefits\ \(voluntary\)|ninepins\ pass\ benefit\ \(elective\)|ninepins\ pass\ benefits\ \(elective\)|ninepins\ pass\ benefit\ \(extra\)|ninepins\ pass\ benefits\ \(extra\)|ninepins\ pass\ benefit\ \(bonus\)|ninepins\ pass\ benefits\ \(bonus\)|ninepins\ pass\ benefit\ \(additional\)|ninepins\ pass\ benefits\ \(additional\)|ninepins\ pass\ benefit\ \(available\)|ninepins\ pass\ benefits\ \(available\)|ninepins\ pass\ benefit\ \(offered\)|ninepins\ pass\ benefits\ \(offered\)|ninepins\ pass\ benefit\ \(provided\)|ninepins\ pass\ benefits\ \(provided\)|ninepins\ pass\ benefit\ \(complimentary\)|ninepins\ pass\ benefits\ \(complimentary\)|ninepins\ pass\ benefit\ \(free\ of\ charge\)|ninepins\ pass\ benefits\ \(free\ of\ charge\)|ninepins\ pass\ benefit\ \(at\ no\ cost\)|ninepins\ pass\ benefits\ \(at\ no\ cost\)|ninepins\ pass\ benefit\ \(where\ applicable\)|ninepins\ pass\ benefits\ \(where\ applicable\)|ninepins\ pass\ benefit\ \(subject\ to\ availability\)|ninepins\ pass\ benefits\ \(subject\ to\ availability\)|ninepins\ pass\ benefit\ \(terms\ apply\)|ninepins\ pass\ benefits\ \(terms\ apply\)|ninepins\ pass\ benefit\ optional|ninepins\ pass\ benefits\ optional|optional\ ninepins\ pass\ benefit|optional\ ninepins\ pass\ benefits|ninepins\ pass\ optional\ benefit|ninepins\ pass\ optional\ benefits|ninepins\ pass\ benefit\ as\ an\ extra|ninepins\ pass\ benefits\ as\ an\ extra|ninepins\ pass\ benefit\ as\ a\ bonus|ninepins\ pass\ benefits\ as\ a\ bonus|ninepins\ pass\ benefit\ where\ applicable|ninepins\ pass\ benefits\ where\ applicable|ninepins\ pass\ benefit\ subject\ to\ availability|ninepins\ pass\ benefits\ subject\ to\ availability|ninepins\ pass\ benefit\ terms\ apply|ninepins\ pass\ benefits\ terms\ apply|ninepins\ pass\ benefit\ at\ no\ extra\ cost|ninepins\ pass\ benefits\ at\ no\ extra\ cost|ninepins\ pass\ benefit\ free\ of\ charge|ninepins\ pass\ benefits\ free\ of\ charge|ninepins\ pass\ benefit\ at\ no\ charge|ninepins\ pass\ benefits\ at\ no\ charge|ninepins\ pass\ benefit\ as\ part\ of\ compensation|ninepins\ pass\ benefits\ as\ part\ of\ compensation|ninepins\ pass\ benefit\ available\ now|ninepins\ pass\ benefits\ available\ now|ninepins\ pass\ benefit\ to\ employees|ninepins\ pass\ benefits\ to\ employees|ninepins\ pass\ benefit\ offering|ninepins\ pass\ benefits\ offering|ninepins\ pass\ benefit\ as\ well|ninepins\ pass\ benefits\ as\ well|ninepins\ pass\ benefit\ daily|ninepins\ pass\ benefits\ daily|ninepins\ pass\ benefit\ at\ work|ninepins\ pass\ benefits\ at\ work|ninepins\ pass\ benefit\ on\ site|ninepins\ pass\ benefits\ on\ site|ninepins\ pass\ benefit\ program\ at\ work|ninepins\ pass\ benefit\ program\ on\ site|ninepins\ pass\ benefit—included|ninepins\ pass\ benefits—included|ninepins\ pass\ benefit\ \&\ program|ninepins\ pass\ benefits\ \&\ program|ninepins\ pass\ benefit\ \(no\ cost\)|ninepins\ pass\ benefits\ \(no\ cost\)|ninepins\ pass\ benefit\ for\ the\ season|ninepins\ pass\ benefits\ for\ the\ season|ninepins\ pass\ benefit\ annual|ninepins\ pass\ benefits\ annual|eligible\ for\ ninepins\ pass\ benefit|eligible\ for\ ninepins\ pass\ benefits|ninepins\ pass\ benefit\ eligible|ninepins\ pass\ benefits\ eligible|free\ ninepins\ pass\ benefit\ \(optional\)|free\ ninepins\ pass\ benefits\ \(optional\)|ninepins\ pass\ benefit\ \(perk\)|ninepins\ pass\ benefits\ \(perk\)|ninepins\ pass\ benefit\ \(yearly\)|ninepins\ pass\ benefits\ \(yearly\)|ninepins\ pass\ benefit\ \(seasonal\)|ninepins\ pass\ benefits\ \(seasonal\)|ninepins\ pass\ benefit\ \(unlimited\)|ninepins\ pass\ benefits\ \(unlimited\)|ninepins\ pass\ benefit\ \(for\ all\)|ninepins\ pass\ benefits\ \(for\ all\)|ninepins\ pass\ benefit\ \(season\)|ninepins\ pass\ benefits\ \(season\)|ninepins\ pass\ benefit\ for\ cousin|ninepins\ pass\ benefits\ for\ cousin|ninepins\ pass\ benefit\ for\ son|ninepins\ pass\ benefits\ for\ son|ninepins\ pass\ benefit\ for\ daughter|ninepins\ pass\ benefits\ for\ daughter|ninepins\ pass\ benefit\ for\ brother|ninepins\ pass\ benefits\ for\ brother|ninepins\ pass\ benefit\ for\ sister|ninepins\ pass\ benefits\ for\ sister|ninepins\ pass\ benefit\ for\ husband|ninepins\ pass\ benefits\ for\ husband|ninepins\ pass\ benefit\ for\ wife|ninepins\ pass\ benefits\ for\ wife|ninepins\ pass\ benefit\ for\ niece|ninepins\ pass\ benefits\ for\ niece|ninepins\ pass\ benefit\ for\ nephew|ninepins\ pass\ benefits\ for\ nephew|ninepins\ pass\ benefit\ for\ uncle|ninepins\ pass\ benefits\ for\ uncle|ninepins\ pass\ benefit\ for\ aunt|ninepins\ pass\ benefits\ for\ aunt|ninepins\ pass\ benefit\ for\ grandchild|ninepins\ pass\ benefits\ for\ grandchild|ninepins\ pass\ benefit\ for\ sibling|ninepins\ pass\ benefits\ for\ sibling|ninepins\ pass\ benefit\ for\ parent|ninepins\ pass\ benefits\ for\ parent|ninepins\ pass\ benefit\ for\ mother|ninepins\ pass\ benefits\ for\ mother|ninepins\ pass\ benefit\ for\ father|ninepins\ pass\ benefits\ for\ father|ninepins\ pass\ benefit\ for\ child|ninepins\ pass\ benefits\ for\ child|ninepins\ pass\ benefit\ for\ spouse|ninepins\ pass\ benefits\ for\ spouse|ninepins\ pass\ benefit\ for\ partner|ninepins\ pass\ benefits\ for\ partner|ninepins\ pass\ benefit\ for\ dependent|ninepins\ pass\ benefits\ for\ dependent|ninepins\ pass\ benefit\ for\ retiree|ninepins\ pass\ benefits\ for\ retiree|ninepins\ pass\ benefit\ for\ veteran|ninepins\ pass\ benefits\ for\ veteran|ninepins\ pass\ benefit\ for\ senior|ninepins\ pass\ benefits\ for\ senior|ninepins\ pass\ benefit\ for\ grandparent|ninepins\ pass\ benefits\ for\ grandparent|ninepins\ pass\ benefit\ for\ toddler|ninepins\ pass\ benefits\ for\ toddler|ninepins\ pass\ benefit\ for\ infant|ninepins\ pass\ benefits\ for\ infant|ninepins\ pass\ benefit\ for\ baby|ninepins\ pass\ benefits\ for\ baby|ninepins\ pass\ benefit\ for\ teen|ninepins\ pass\ benefits\ for\ teen|ninepins\ pass\ benefit\ for\ teenager|ninepins\ pass\ benefits\ for\ teenager|ninepins\ pass\ benefit\ for\ adult|ninepins\ pass\ benefits\ for\ adult|ninepins\ pass\ benefit\ for\ woman|ninepins\ pass\ benefits\ for\ woman|ninepins\ pass\ benefit\ for\ man|ninepins\ pass\ benefits\ for\ man|ninepins\ pass\ benefit\ for\ girl|ninepins\ pass\ benefits\ for\ girl|ninepins\ pass\ benefit\ for\ boy|ninepins\ pass\ benefits\ for\ boy|ninepins\ pass\ benefit\ for\ your\ family|ninepins\ pass\ benefits\ for\ your\ family|ninepins\ pass\ benefit\ for\ family|ninepins\ pass\ benefits\ for\ family|ninepins\ pass\ benefit\ for\ your\ friends|ninepins\ pass\ benefits\ for\ your\ friends|ninepins\ pass\ benefit\ program\ included|ninepins\ pass\ benefits\ program\ included|ninepins\ pass\ benefit\ package\ included|ninepins\ pass\ benefits\ package\ included|ninepins\ pass\ benefit\ plan\ included|ninepins\ pass\ benefits\ plan\ included|ninepins\ pass\ benefit\ for\ coworkers|ninepins\ pass\ benefits\ for\ coworkers|ninepins\ pass\ benefit\ for\ co\-workers|ninepins\ pass\ benefits\ for\ co\-workers|ninepins\ pass\ benefit\ for\ coworker|ninepins\ pass\ benefits\ for\ coworker|ninepins\ pass\ benefit\ tomorrow|ninepins\ pass\ benefits\ tomorrow|ninepins\ pass\ benefit\ forever|ninepins\ pass\ benefits\ forever|ninepins\ pass\ benefit\ plus|ninepins\ pass\ benefits\ plus|ninepins\ pass\ benefit\ tonight|ninepins\ pass\ benefits\ tonight|ninepins\ pass\ benefit\ always|ninepins\ pass\ benefits\ always|ninepins\ pass\ benefit\ gym|ninepins\ pass\ benefits\ gym|ninepins\ pass\ benefit\ \(gym\)|ninepins\ pass\ benefits\ \(gym\)|ninepins\ pass\ benefit\ for\ friend|ninepins\ pass\ benefits\ for\ friend|ninepins\ pass\ benefit\ for\ friends|ninepins\ pass\ benefits\ for\ friends|ninepins\ pass\ benefit\ for\ grandma|ninepins\ pass\ benefits\ for\ grandma|ninepins\ pass\ benefit\ for\ grandpa|ninepins\ pass\ benefits\ for\ grandpa|ninepins\ pass\ benefit\ for\ roommate|ninepins\ pass\ benefits\ for\ roommate|ninepins\ pass\ benefit\ for\ boyfriend|ninepins\ pass\ benefits\ for\ boyfriend|ninepins\ pass\ benefit\ for\ girlfriend|ninepins\ pass\ benefits\ for\ girlfriend|ninepins\ pass\ benefit\ of\ \$650|ninepins\ pass\ benefits\ of\ \$650|ninepins\ pass\ benefit\ worth\ \$650|ninepins\ pass\ benefits\ worth\ \$650|ninepins\ pass\ benefit\ up\ to\ \$650|ninepins\ pass\ benefits\ up\ to\ \$650|ninepins\ pass\ benefit\ \$650|ninepins\ pass\ benefits\ \$650|ninepins\ pass\ benefit\ of\ \$750|ninepins\ pass\ benefits\ of\ \$750|ninepins\ pass\ benefit\ worth\ \$750|ninepins\ pass\ benefits\ worth\ \$750|ninepins\ pass\ benefit\ up\ to\ \$750|ninepins\ pass\ benefits\ up\ to\ \$750|ninepins\ pass\ benefit\ \$750|ninepins\ pass\ benefits\ \$750|ninepins\ pass\ benefit\ of\ \$850|ninepins\ pass\ benefits\ of\ \$850|ninepins\ pass\ benefit\ worth\ \$850|ninepins\ pass\ benefits\ worth\ \$850|ninepins\ pass\ benefit\ up\ to\ \$850|ninepins\ pass\ benefits\ up\ to\ \$850|ninepins\ pass\ benefit\ \$850|ninepins\ pass\ benefits\ \$850|ninepins\ pass\ benefit\ \(pool\)|ninepins\ pass\ benefits\ \(pool\)|ninepins\ pass\ benefit\ \(court\)|ninepins\ pass\ benefits\ \(court\)|ninepins\ pass\ benefit\ \(field\)|ninepins\ pass\ benefits\ \(field\)|ninepins\ pass\ benefit\ \(track\)|ninepins\ pass\ benefits\ \(track\)|ninepins\ pass\ benefit\ \(rink\)|ninepins\ pass\ benefits\ \(rink\)|ninepins\ pass\ benefit\ \(studio\)|ninepins\ pass\ benefits\ \(studio\)|ninepins\ pass\ benefit"|ninepins\ pass\ benefits"|ninepins\ pass\ benefit'|ninepins\ pass\ benefits'|ninepins\ pass\ benefit\]|ninepins\ pass\ benefits\]|ninepins\ pass\ benefit\}|ninepins\ pass\ benefits\}|ninepins\ pass\ benefit”|ninepins\ pass\ benefits”|ninepins\ pass\ benefit’|ninepins\ pass\ benefits’|ninepins\ pass\ benefit»|ninepins\ pass\ benefits»|employer\ ninepins\ pass\ benefit|employer\ ninepins\ pass\ benefits|ninepins\ pass\ benefit\ paid|ninepins\ pass\ benefits\ paid|ninepins\ pass\ benefit\ quarterly|ninepins\ pass\ benefits\ quarterly|ninepins\ pass\ benefit\ 2x\ a\ month|ninepins\ pass\ benefits\ 2x\ a\ month|ninepins\ pass\ benefit\ 2x\ per\ month|ninepins\ pass\ benefits\ 2x\ per\ month|ninepins\ pass\ benefit\ 2x\ monthly|ninepins\ pass\ benefits\ 2x\ monthly|\-\ ninepins\ pass\ benefit|\-\ ninepins\ pass\ benefits|•\ ninepins\ pass\ benefit|•\ ninepins\ pass\ benefits|·\ ninepins\ pass\ benefit|·\ ninepins\ pass\ benefits|ninepins\ pass\ benefit\ —|ninepins\ pass\ benefits\ —|ninepins\ pass\ benefit\ •|ninepins\ pass\ benefits\ •|ninepins\ pass\ benefit\ \(sauna\)|ninepins\ pass\ benefits\ \(sauna\)|ninepins\ pass\ benefit\ \(spa\)|ninepins\ pass\ benefits\ \(spa\)|ninepins\ pass\ benefit\ sauna|ninepins\ pass\ benefits\ sauna|ninepins\ pass\ benefit\ spa|ninepins\ pass\ benefits\ spa|ninepins\ pass\ benefit\ for\ pets|ninepins\ pass\ benefits\ for\ pets|ninepins\ pass\ benefit\ for\ pet|ninepins\ pass\ benefits\ for\ pet|ninepins\ pass\ benefit\ plus\ perks|ninepins\ pass\ benefits\ plus\ perks|ninepins\ pass\ benefit\ plus\ benefits|ninepins\ pass\ benefits\ plus\ benefits|ninepins\ pass\ benefit\ plus\ extras|ninepins\ pass\ benefits\ plus\ extras|ninepins\ pass\ benefit\ plus\ rewards|ninepins\ pass\ benefits\ plus\ rewards|ninepins\ pass\ benefit\ plus\ bonuses|ninepins\ pass\ benefits\ plus\ bonuses|ninepins\ pass\ benefit\ of\ \$450|ninepins\ pass\ benefits\ of\ \$450|ninepins\ pass\ benefit\ worth\ \$450|ninepins\ pass\ benefits\ worth\ \$450|ninepins\ pass\ benefit\ up\ to\ \$450|ninepins\ pass\ benefits\ up\ to\ \$450|ninepins\ pass\ benefit\ \$450|ninepins\ pass\ benefits\ \$450|ninepins\ pass\ benefit\ of\ \$550|ninepins\ pass\ benefits\ of\ \$550|ninepins\ pass\ benefit\ worth\ \$550|ninepins\ pass\ benefits\ worth\ \$550|ninepins\ pass\ benefit\ up\ to\ \$550|ninepins\ pass\ benefits\ up\ to\ \$550|ninepins\ pass\ benefit\ \$550|ninepins\ pass\ benefits\ \$550|ninepins\ pass\ benefit\ of\ \$350|ninepins\ pass\ benefits\ of\ \$350|ninepins\ pass\ benefit\ worth\ \$350|ninepins\ pass\ benefits\ worth\ \$350|ninepins\ pass\ benefit\ up\ to\ \$350|ninepins\ pass\ benefits\ up\ to\ \$350|ninepins\ pass\ benefit\ \$350|ninepins\ pass\ benefits\ \$350|\$350\ ninepins\ pass\ benefit|\$350\ ninepins\ pass\ benefits|up\ to\ \$350\ ninepins\ pass\ benefit|up\ to\ \$350\ ninepins\ pass\ benefits|ninepins\ pass\ benefit\ of\ \$1050|ninepins\ pass\ benefits\ of\ \$1050|ninepins\ pass\ benefit\ worth\ \$1050|ninepins\ pass\ benefits\ worth\ \$1050|ninepins\ pass\ benefit\ up\ to\ \$1050|ninepins\ pass\ benefits\ up\ to\ \$1050|ninepins\ pass\ benefit\ \$1050|ninepins\ pass\ benefits\ \$1050|\$1050\ ninepins\ pass\ benefit|\$1050\ ninepins\ pass\ benefits|up\ to\ \$1050\ ninepins\ pass\ benefit|up\ to\ \$1050\ ninepins\ pass\ benefits|ninepins\ pass\ benefit\ for\ dogs|ninepins\ pass\ benefits\ for\ dogs|ninepins\ pass\ benefit\ for\ cats|ninepins\ pass\ benefits\ for\ cats|ninepins\ pass\ benefit\ for\ pet\ owners|ninepins\ pass\ benefits\ for\ pet\ owners|ninepins\ pass\ benefit\ \(dogs\)|ninepins\ pass\ benefits\ \(dogs\)|ninepins\ pass\ benefit\ \(cats\)|ninepins\ pass\ benefits\ \(cats\)|ninepins\ pass\ benefit\ 3x\ a\ month|ninepins\ pass\ benefits\ 3x\ a\ month|ninepins\ pass\ benefit\ 3x\ per\ month|ninepins\ pass\ benefits\ 3x\ per\ month|ninepins\ pass\ benefit\ 3x\ monthly|ninepins\ pass\ benefits\ 3x\ monthly|ninepins\ pass\ benefit\ twice\ per\ month|ninepins\ pass\ benefits\ twice\ per\ month|ninepins\ pass\ benefit\ once\ per\ month|ninepins\ pass\ benefits\ once\ per\ month|ninepins\ pass\ benefit\ for\ teams|ninepins\ pass\ benefits\ for\ teams|ninepins\ pass\ benefit\ for\ the\ teams|ninepins\ pass\ benefits\ for\ the\ teams|ninepins\ pass\ benefit\ payment|ninepins\ pass\ benefits\ payment|ninepins\ pass\ benefit\ payments|ninepins\ pass\ benefits\ payments|ninepins\ pass\ benefit\ contribution|ninepins\ pass\ benefits\ contribution|ninepins\ pass\ benefit\ contributions|ninepins\ pass\ benefits\ contributions|ninepins\ pass\ benefit\ program\ \$400|ninepins\ pass\ benefits\ program\ \$400|ninepins\ pass\ benefit\ package\ \$400|ninepins\ pass\ benefits\ package\ \$400|ninepins\ pass\ benefit\ plan\ \$400|ninepins\ pass\ benefits\ plan\ \$400|ninepins\ pass\ benefit\ program\ worth\ \$400|ninepins\ pass\ benefits\ program\ worth\ \$400|ninepins\ pass\ benefit\ package\ worth\ \$400|ninepins\ pass\ benefits\ package\ worth\ \$400|free\ ninepins\ pass\ benefit\ \$400|free\ ninepins\ pass\ benefits\ \$400|ninepins\ pass\ benefit\ for\ staff\?|ninepins\ pass\ benefits\ for\ staff\?|ninepins\ pass\ benefit\ for\ employees\?|ninepins\ pass\ benefits\ for\ employees\?|ninepins\ pass\ benefit\ for\ staff:|ninepins\ pass\ benefits\ for\ staff:|ninepins\ pass\ benefit\ for\ employees:|ninepins\ pass\ benefits\ for\ employees:|ninepins\ pass\ benefit\ for\ team\?|ninepins\ pass\ benefits\ for\ team\?|ninepins\ pass\ benefit\ for\ teams\?|ninepins\ pass\ benefits\ for\ teams\?|ninepins\ pass\ benefits\ for\ directors|ninepins\ pass\ benefits\ on\ joining|the\ ninepins\ pass\ benefits\ for\ employees|ninepins\ pass\ benefits\ package\ provided|ninepins\ pass\ benefits\ for\ gig\ workers|ninepins\ pass\ benefits\ worth\ \$200|ninepins\ pass\ benefits\ program\ on\ site|ninepins\ pass\ benefit\ \$250|ninepins\ pass\ benefit\ for\ ferrets|ninepins\ pass\ benefits\ for\ ferrets|ninepins\ pass\ benefit\ administration|ninepins\ pass\ benefits\ administration|ninepins\ pass\ benefit\ provided\ monthly|ninepins\ pass\ benefits\ provided\ monthly|ninepins\ pass\ benefits\ for\ nurses|ninepins\ pass\ benefits\ for\ drivers|ninepins\ pass\ benefit\ for\ all\ nurses|ninepins\ pass\ benefits\ for\ all\ nurses|ninepins\ pass\ benefit\ of\ \$12345|ninepins\ pass\ benefits\ of\ \$12345|ninepins\ pass\ benefit\ worth\ \$12345|ninepins\ pass\ benefits\ worth\ \$12345|ninepins\ pass\ benefit\ up\ to\ \$12345|ninepins\ pass\ benefits\ up\ to\ \$12345|ninepins\ pass\ benefit\ \$12345|ninepins\ pass\ benefits\ \$12345|\$12345\ ninepins\ pass\ benefit|\$12345\ ninepins\ pass\ benefits|up\ to\ \$12345\ ninepins\ pass\ benefit|up\ to\ \$12345\ ninepins\ pass\ benefits)[.!)]?$/.test(x));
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
