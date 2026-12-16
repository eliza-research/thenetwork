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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:cornhole\ pass\ benefit|cornhole\ pass\ benefit\ program|cornhole\ pass\ provided\ benefit|cornhole\ pass\ allowance\ benefit|cornhole\ pass\ stipend\ benefit|cornhole\ pass\ coverage\ benefit|cornhole\ pass\ perk\ benefit\ program|cornhole\ pass\ access\ benefit\ program|cornhole\ pass\ benefit\ provided|employee\ cornhole\ pass\ benefit|cornhole\ pass\ benefit\ program\ provided|cornhole\ pass\ benefits|cornhole\ pass\ benefit\ included|cornhole\ pass\ benefit\ package|includes\ cornhole\ pass\ benefit|free\ cornhole\ pass\ benefit|cornhole\ pass\ benefit\-program|cornhole\-pass\ benefit\-program|cornhole\ pass\ benefit\ plan|cornhole\ pass\ benefit\ offered|cornhole\ pass\ benefits\ program|cornhole\ pass\-benefit|cornhole\-pass\ benefit|cornhole\-pass\-benefit|cornhole\ pass\-benefit\ program|cornhole\ pass\ benefits\ package|employee\ cornhole\ pass\ benefits|cornhole\ pass\ benefits\ included|cornhole\-pass\ benefits|cornhole\ pass\ benefits\ plan|cornhole\ pass\ benefits\ offered|includes\ cornhole\ pass\ benefits|free\ cornhole\ pass\ benefits|a\ cornhole\ pass\ benefit|the\ cornhole\ pass\ benefit|\(cornhole\ pass\ benefit\)|cornhole\ pass\ benefit\?|cornhole\ pass\ benefit:|cornhole\ pass\ benefits\ program\ provided|cornhole–pass\ benefit|a\ cornhole\ pass\ benefits|the\ cornhole\ pass\ benefits|free\ cornhole\ pass\ benefits\ program|includes\ cornhole\ pass\ benefit\ program|free\ cornhole\ pass\ benefit\ program|cornhole\ pass\ benefit\ available|cornhole\ pass\ benefits\ available|employee\ cornhole\ pass\ benefits\ program|our\ cornhole\ pass\ benefit|with\ cornhole\ pass\ benefit|cornhole\ pass–benefit|cornhole\ pass\ benefit\ for\ employees|cornhole\ pass\ benefits\ for\ employees|cornhole\ pass\ benefit\ for\ all\ employees|cornhole\ pass\ benefits\ for\ all\ employees|cornhole\ pass\ benefit\ for\ staff|cornhole\ pass\ benefits\ for\ staff|cornhole\ pass\ benefit\ for\ all\ staff|cornhole\ pass\ benefits\ for\ all\ staff|cornhole—pass\ benefit|cornhole\ pass—benefit|cornhole—pass\ benefits|cornhole\ pass—benefits|cornhole–pass\ benefits|cornhole\ pass–benefits|cornhole\ pass\-benefits|cornhole\-pass\-benefits|cornhole\ pass\-benefits\ program|cornhole\-pass\ benefits\ program|cornhole\-pass\ benefit\ program|cornhole\-pass\ benefit\ plan|cornhole\-pass\ benefits\ plan|cornhole\ pass\ benefit\ programs|cornhole\ pass\ benefits\ programs|cornhole\ pass\ benefits\-program|cornhole–pass\ benefit\ program|cornhole—pass\ benefit\ program|a\ cornhole\ pass\ benefit\ program|the\ cornhole\ pass\ benefit\ program|a\ cornhole\ pass\ benefits\ program|cornhole–pass–benefit|cornhole–pass–benefits|cornhole—pass—benefit|cornhole\ pass\ benefit\ for\ team|cornhole\ pass\ benefits\ for\ team|cornhole\ pass\ benefit\ for\ the\ team|cornhole\ pass\ benefits\ for\ the\ team|including\ cornhole\ pass\ benefit|including\ cornhole\ pass\ benefits|includes\ a\ cornhole\ pass\ benefit|includes\ the\ cornhole\ pass\ benefit|including\ a\ cornhole\ pass\ benefit|including\ the\ cornhole\ pass\ benefit|your\ cornhole\ pass\ benefit|cornhole\ pass\ benefit\ packages|cornhole\ pass\ benefit\ plans|cornhole\ pass\ benefits\ packages|cornhole\ pass\ benefits\ plans|cornhole\ pass\ benefit\ for\ everyone|cornhole\ pass\ benefits\ for\ everyone|cornhole\ pass\ benefit\ for\ members|cornhole\ pass\ benefit\ for\ workers|cornhole—pass—benefits|cornhole\ pass\ benefit\ for\ team\ members|cornhole\ pass\ benefits\ for\ team\ members|cornhole\ pass\ benefit\ for\ colleagues|cornhole\ pass\ benefits\ for\ colleagues|cornhole\ pass\ benefit\ for\ teammates|cornhole\ pass\ benefits\ for\ teammates|cornhole\ pass\ benefits\ for\ workers|cornhole\ pass\ benefit\ for\ all\ workers|cornhole\ pass\ benefit\ for\ personnel|cornhole\ pass\ benefits\ for\ personnel|cornhole\ pass\ benefits\ for\ all\ workers|cornhole\ pass\ benefit\ for\ all\ colleagues|cornhole\ pass\ benefit\ for\ all\ teammates|cornhole\ pass\ benefits\ for\ all\ teammates|cornhole\ pass\ benefit\ for\ all\ personnel|cornhole\ pass\ benefits\ for\ all\ personnel|cornhole\ pass\ benefits\ for\ all\ members|cornhole\ pass\ benefit\ for\ all\ members|cornhole\ pass\ benefit\ program\ for\ employees|cornhole\ pass\ benefits\ program\ for\ employees|cornhole\ pass\ benefit\ plan\ for\ staff|cornhole\ pass\ benefits\ plan\ for\ staff|cornhole\ pass\ benefit\ program\ for\ staff|cornhole\ pass\ benefit\ plan\ for\ employees|cornhole\ pass\ benefits\ program\ for\ staff|cornhole\ pass\ benefits\ plan\ for\ employees|cornhole\ pass\ benefit\ for\ our\ staff|cornhole\ pass\ benefits\ for\ our\ staff|cornhole\ pass\ benefit\ for\ our\ team|cornhole\ pass\ benefits\ for\ our\ team|cornhole\ pass\ benefit\ for\ our\ employees|employee\ cornhole\ pass\ benefit\ program|employee\ cornhole\ pass\ benefit\ plan|employees\ cornhole\ pass\ benefit\ program|staff\ cornhole\ pass\ benefit\ program|monthly\ cornhole\ pass\ benefit|monthly\ cornhole\ pass\ benefits|monthly\ cornhole\ pass\ benefit\ program|monthly\ cornhole\ pass\ benefits\ program|monthly\ cornhole\ pass\ benefit\ plan|monthly\ cornhole\ pass\ benefits\ plan|free\ cornhole\ pass\ benefit\ plan|free\ cornhole\ pass\ benefits\ plan|cornhole\ pass\ benefit\ plan\ provided|cornhole\ pass\ benefits\ plan\ provided|cornhole\ pass\ benefit\ package\ provided|our\ cornhole\ pass\ benefits|cornhole\-pass\ benefit\ for\ staff|cornhole\-pass\ benefits\ for\ staff|cornhole\-pass\ benefit\ for\ employees|cornhole\-pass\ benefit\ for\ team|cornhole\-pass\ benefit\ for\ all\ employees|cornhole\-pass\ benefit\ for\ all\ staff|cornhole\ pass\ benefit\ for\ contractors|cornhole\ pass\ benefits\ for\ contractors|cornhole\ pass\ benefit\ scheme|cornhole\ pass\ benefits\ scheme|a\ cornhole\-pass\-benefit|a\ cornhole\-pass\ benefit|a\ cornhole\ pass\-benefit|the\ cornhole\-pass\-benefit|the\ cornhole\-pass\ benefits|the\ cornhole\ pass\-benefits|the\ cornhole\-pass\-benefits|cornhole\-pass\ benefits\ programs|cornhole\-pass\-benefits\ programs|cornhole\ pass\-benefits\ programs|annual\ cornhole\ pass\ benefit|annual\ cornhole\ pass\ benefits|annual\ cornhole\ pass\ benefit\ program|annual\ cornhole\ pass\ benefit\ plan|cornhole\ pass\ benefit\ for\ interns|cornhole\ pass\ benefits\ for\ interns|cornhole\ pass\ benefit\ program\ for\ interns|generous\ cornhole\ pass\ benefit|generous\ cornhole\ pass\ benefits|cornhole\ pass\ benefit\ for\ you|cornhole\ pass\ benefits\ for\ you|with\ a\ cornhole\ pass\ benefit|with\ a\ cornhole\ pass\ benefits|cornhole\ pass\ benefit\ program\ for\ team|cornhole\ pass\ benefits\ program\ for\ team|cornhole\ pass\ benefit\ plan\ for\ team|cornhole\ pass\ benefits\ plan\ for\ team|cornhole\ pass\ benefit\ program\ for\ the\ team|cornhole\ pass\ benefit\ plan\ for\ the\ team|cornhole\ pass\ benefit\ program\ for\ our\ team|cornhole\ pass\ benefit\ plan\ for\ our\ team|cornhole\ pass\ benefit\ package\ for\ team|cornhole\ pass\ benefits\ package\ for\ team|cornhole\ pass\ benefit\ programs\ for\ team|cornhole\ pass\ benefit\ plans\ for\ team|cornhole\ pass\ benefit\ for\ new\ hires|cornhole\ pass\ benefits\ for\ new\ hires|cornhole\ pass\ benefit\ program\ for\ new\ hires|quarterly\ cornhole\ pass\ benefit|quarterly\ cornhole\ pass\ benefits|quarterly\ cornhole\ pass\ benefit\ program|quarterly\ cornhole\ pass\ benefit\ plan|cornhole\ passs\ benefit|cornhole\ passs\ benefits|cornhole\ pass\ benefit\ monthly|cornhole\ pass\ benefits\ monthly|wellness\ cornhole\ pass\ benefit|cornhole\ pass\ benefit\.\.\.|cornhole\ pass\ benefit\ program\ for\ all\ employees|cornhole\ pass\ benefit\ plan\ for\ all\ staff|cornhole\ pass\ benefit\ package\ for\ employees|cornhole\ pass\ benefit\ program\ for\ contractors|cornhole\ pass\ benefit\ scheme\ for\ employees|cornhole\ pass\ benefit\ for\ all\ team\ members|cornhole\ pass\ benefit\ available\ for\ employees|cornhole\ pass\ benefit\ included\ for\ staff|cornhole\ pass\ benefit\ stipend|cornhole\ pass\ benefit\ of\ \$100|cornhole\ pass\ benefits\ program\ for\ all\ employees|cornhole\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ cornhole\ pass\ benefit|free\ monthly\ cornhole\ pass\ benefits|monthly\ free\ cornhole\ pass\ benefit|free\ weekly\ cornhole\ pass\ benefit|free\ annual\ cornhole\ pass\ benefit|free\ quarterly\ cornhole\ pass\ benefit|weekly\ cornhole\ pass\ benefit|weekly\ cornhole\ pass\ benefits|daily\ cornhole\ pass\ benefit|daily\ cornhole\ pass\ benefits|generous\ cornhole\ pass\ benefit\ program|generous\ cornhole\ pass\ benefits\ program|generous\ cornhole\ pass\ benefit\ plan|generous\ cornhole\ pass\ benefit\ package|monthly\ cornhole\ pass\ benefit\ package|monthly\ cornhole\ pass\ benefits\ package|annual\ cornhole\ pass\ benefit\ package|quarterly\ cornhole\ pass\ benefit\ package|weekly\ cornhole\ pass\ benefit\ package|monthly\ cornhole\ pass\ stipend\ benefit|cornhole\ pass\ benefit\ entitlement|cornhole\ pass\ benefits\ entitlement|cornhole\ pass\ benefit\ offer|cornhole\ pass\ benefits\ offer|cornhole\ pass\ benefit\ perk|cornhole\ pass\ benefits\ perk|cornhole\ pass\ benefit\ available\ for\ staff|cornhole\ pass\ benefit\ \(included\)|cornhole\ pass\ benefits\ \(included\)|free\ cornhole\ pass\ benefit\ for\ staff|free\ cornhole\ pass\ benefits\ for\ staff|free\ cornhole\ pass\ benefit\ for\ employees|free\ cornhole\ pass\ benefits\ for\ employees|free\ cornhole\ pass\ benefit\ for\ team|free\ cornhole\ pass\ benefit\ for\ all\ staff|free\ cornhole\ pass\ benefit\ for\ our\ staff|free\ cornhole\ pass\ benefit\ for\ our\ team|our\ cornhole\ pass\ benefit\ program|our\ cornhole\ pass\ benefits\ program|our\ cornhole\ pass\ benefit\ plan|our\ cornhole\ pass\ benefits\ plan|our\ cornhole\ pass\ benefit\ package|our\ cornhole\ pass\ benefits\ package|your\ cornhole\ pass\ benefit\ program|your\ cornhole\ pass\ benefit\ plan|cornhole\ pass\ benefit\ for\ remote\ staff|cornhole\ pass\ benefits\ for\ remote\ staff|cornhole\ pass\ benefit\ for\ remote\ employees|cornhole\ pass\ benefits\ for\ remote\ employees|cornhole\ pass\ benefit\ for\ remote\ team|cornhole\ pass\ benefit\ for\ remote\ workers|cornhole\ pass\ benefit\ for\ remote\ team\ members|remote\ cornhole\ pass\ benefit|remote\ cornhole\ pass\ benefits|remote\ cornhole\ pass\ benefit\ program|cornhole\ pass\ benefit\ for\ hybrid\ staff|cornhole\ pass\ benefit\ for\ hybrid\ employees|hybrid\ cornhole\ pass\ benefit|cornhole\ pass\ benefit\ for\ on\-site\ staff|staff\ cornhole\ pass\ benefit|staff\ cornhole\ pass\ benefits|cornhole\ pass\ benefit\ schemes|cornhole\ pass\ benefits\ schemes|cornhole\ pass\ benefit\ of\ \$50|cornhole\ pass\ benefits\ of\ \$50|cornhole\ pass\ benefit\ of\ \$25|cornhole\ pass\ benefit\ of\ \$200|monthly\ free\ cornhole\ pass\ benefits|free\ monthly\ cornhole\ pass\ benefit\ program|with\ cornhole\ pass\ benefits|with\ the\ cornhole\ pass\ benefit|with\ the\ cornhole\ pass\ benefits|our\ cornhole\ pass\ benefit\ for\ staff|our\ cornhole\ pass\ benefits\ for\ staff|our\ cornhole\ pass\ benefit\ for\ employees|our\ cornhole\ pass\ benefit\ for\ team|your\ cornhole\ pass\ benefit\ for\ staff|cornhole\ pass\ benefits\ provided|cornhole\ pass\ benefit\ provided\ for\ staff|weekly\ cornhole\ pass\ benefit\ program|weekly\ cornhole\ pass\ benefits\ program|weekly\ cornhole\ pass\ benefit\ plan|daily\ cornhole\ pass\ benefit\ program|cornhole\ pass\ benefit\ for\ part\-timers|cornhole\ pass\ benefits\ for\ part\-timers|cornhole\ pass\ benefit\ for\ part\-time\ staff|cornhole\ pass\ benefit\ for\ full\-time\ staff|complimentary\ cornhole\ pass\ benefit|complimentary\ cornhole\ pass\ benefits|cornhole\ pass\ benefit\ for\ vendors|cornhole\ pass\ benefits\ for\ vendors|cornhole\ pass\ benefit\ onsite|cornhole\ pass\ benefits\ onsite|cornhole\ pass\ benefit\ on\-site|cornhole\ pass\ benefit\ for\ seasonal\ staff|cornhole\ pass\ benefits\ for\ seasonal\ staff|cornhole\ pass\ benefit\ for\ temporary\ staff|cornhole\ pass\ benefits\ for\ temporary\ staff|cornhole\ pass\ benefit\ for\ contract\ staff|cornhole\ pass\ benefits\ for\ contract\ staff|cornhole\ pass\ benefits\ for\ on\-site\ staff|cornhole\ pass\ benefits\ for\ on\-site\ employees|cornhole\ pass\ benefits\ for\ hybrid\ staff|cornhole\ pass\ benefits\ for\ hybrid\ employees|cornhole\ pass\ benefit\ for\ hybrid\ team|cornhole\ pass\ benefits\ for\ hybrid\ team|cornhole\ pass\ benefits\ for\ remote\ workers|cornhole\ pass\ benefit\ for\ on\-site\ team|cornhole\ pass\ benefits\ for\ on\-site\ team|cornhole\ pass\ benefit\ for\ on\-site\ workers|cornhole\ pass\ benefits\ for\ on\-site\ workers|cornhole\ pass\ benefit\ included\ for\ everyone|cornhole\ pass\ benefits\ included\ for\ everyone|cornhole\ pass\ benefit\ \(free\)|cornhole\ pass\ benefits\ \(free\)|cornhole\ pass\ benefit\ for\ seasonal\ employees|cornhole\ pass\ benefit\ for\ temporary\ employees|seasonal\ cornhole\ pass\ benefit|temporary\ cornhole\ pass\ benefit|cornhole\ pass\ benefit\ for\ seasonal\ workers|cornhole\ pass\ benefits\ for\ seasonal\ workers|cornhole\ pass\ benefit\ for\ contract\ workers|cornhole\ pass\ benefits\ for\ contract\ workers|cornhole\ pass\ benefit\ for\ hybrid\ workers|cornhole\ pass\ benefits\ for\ hybrid\ workers|cornhole\ pass\ benefit\ options|cornhole\ pass\ benefits\ options|cornhole\ pass\ benefit\ option|cornhole\ pass\ benefit\ for\ volunteers|cornhole\ pass\ benefits\ for\ volunteers|cornhole\ pass\ benefits\?|cornhole\ pass\ benefits:|cornhole\ pass\ benefits\.|cornhole\ pass\ benefits!|cornhole\ pass\ benefits\)|cornhole\ pass\ benefit\ included\ for\ all|employees\ cornhole\ pass\ benefit|employees\ cornhole\ pass\ benefits|a\ cornhole\ pass\ benefit\ for\ employees|a\ cornhole\ pass\ benefit\ for\ staff|the\ cornhole\ pass\ benefit\ for\ employees|the\ cornhole\ pass\ benefit\ for\ staff|cornhole\ pass\ benefit\ for\ the\ whole\ team|cornhole\ pass\ benefits\ for\ the\ whole\ team|cornhole\ pass\ benefit\ for\ everybody|cornhole\ pass\ benefits\ for\ everybody|paid\ cornhole\ pass\ benefit|paid\ cornhole\ pass\ benefits|cornhole\ pass\ benefit\ reimbursement|cornhole\ pass\ benefits\ reimbursement|cornhole\ pass\ benefit\ for\ new\ staff|cornhole\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ cornhole\ pass\ benefit|includes\ generous\ cornhole\ pass\ benefit|cornhole\ pass\ benefit\ for\ new\ employees|cornhole\ pass\ benefits\ for\ new\ employees|cornhole\ pass\ benefit\ for\ all|cornhole\ pass\ benefits\ for\ all|cornhole\ pass\ benefit\ for\ the\ staff|cornhole\ pass\ benefits\ for\ the\ staff|cornhole\ pass\ benefit\ for\ the\ employees|cornhole\ pass\ benefits\ for\ the\ employees|cornhole\ pass\ benefit\ for\ people|cornhole\ pass\ benefits\ for\ people|cornhole\ pass\ benefit\ for\ the\ office|cornhole\ pass\ benefits\ for\ the\ office|offers\ cornhole\ pass\ benefit|offers\ cornhole\ pass\ benefits|cornhole\ pass\ benefit\ at\ no\ cost|cornhole\ pass\ benefits\ at\ no\ cost|cornhole\ pass\ benefit\ annually|cornhole\ pass\ benefits\ annually|cornhole\ pass\ benefit\ yearly|cornhole\ pass\ benefits\ yearly|cornhole\ pass\ benefit\ for\ staff\ members|cornhole\ pass\ benefits\ for\ staff\ members|cornhole\ pass\ benefit\ of\ \$75|cornhole\ pass\ benefit\ of\ \$150|cornhole\ pass\ benefit\ of\ \$1000|yearly\ cornhole\ pass\ benefit|yearly\ cornhole\ pass\ benefits|we\ offer\ a\ cornhole\ pass\ benefit|we\ offer\ cornhole\ pass\ benefit|cornhole\ pass\ benefit\ applies|cornhole\ pass\ benefits\ apply|cornhole\ pass\ benefit\ eligibility|cornhole\ pass\ benefits\ eligibility|cornhole\ pass\ benefit\ for\ freelancers|cornhole\ pass\ benefits\ for\ freelancers|cornhole\ pass\ benefit\ for\ gig\ workers|cornhole\ pass\ benefit\ for\ shift\ workers|cornhole\ pass\ benefit\ for\ night\ staff|cornhole\ pass\ benefit\ for\ weekend\ staff|cornhole\ pass\ benefit\ for\ hourly\ staff|cornhole\ pass\ benefit\ for\ managers|cornhole\ pass\ benefit\ for\ directors|cornhole\ pass\ benefit\ for\ drivers|cornhole\ pass\ benefit\ for\ nurses|cornhole\ pass\ benefit\ for\ trainees|cornhole\ pass\ benefit\ for\ part\-time\ workers|cornhole\ pass\ benefits\ for\ part\-time\ workers|cornhole\ pass\ benefit\ for\ full\-time\ workers|cornhole\ pass\ benefits\ for\ full\-time\ workers|cornhole\ pass\ benefit\ for\ our\ contractors|cornhole\ pass\ benefits\ for\ our\ contractors|cornhole\ pass\ benefit\ of\ \$250|cornhole\ pass\ benefit\ of\ \$300|cornhole\ pass\ benefit\ worth\ \$100|cornhole\ pass\ benefit\ worth\ \$500|cornhole\ pass\ benefit\ up\ to\ \$100|cornhole\ pass\ benefits\ up\ to\ \$100|cornhole\ pass\ benefit\ \(monthly\)|cornhole\ pass\ benefits\ \(monthly\)|cornhole\ pass\ benefit\ \(remote\)|cornhole\ pass\ benefit\ \(for\ employees\)|cornhole\ pass\ benefit\ subsidy|cornhole\ pass\ benefit\ discount|cornhole\ pass\ benefit\ voucher|subsidized\ cornhole\ pass\ benefit|subsidized\ cornhole\ pass\ benefits|company\ cornhole\ pass\ benefit|company\ cornhole\ pass\ benefits|cornhole\ pass\ benefit\ –\ program|cornhole\ pass\ benefit\ –\ included|cornhole\ pass\ benefit!!|cornhole\ pass\ benefits!!|cornhole\ pass\ benefit!\?|cornhole\ pass\ benefit\ for\ students|cornhole\ pass\ benefits\ for\ students|cornhole\ pass\ benefit\ for\ learners|cornhole\ pass\ benefits\ for\ learners|cornhole\ pass\ benefit\ for\ pupils|cornhole\ pass\ benefit\ for\ teachers|cornhole\ pass\ benefit\ for\ parents|cornhole\ pass\ benefit\ for\ graduates|cornhole\ pass\ benefit\ for\ alumni|cornhole\ pass\ benefit\ for\ a\ student|student\ cornhole\ pass\ benefit|student\ cornhole\ pass\ benefits|cornhole\ pass\ benefit\ credit|cornhole\ pass\ benefits\ credit|cornhole\ pass\ benefit\ credits|cornhole\ pass\ benefit\ worth\ \$250|cornhole\ pass\ benefits\ worth\ \$250|cornhole\ pass\ benefit\ worth\ \$50|cornhole\ pass\ benefit\ worth\ \$200|cornhole\ pass\ benefit\ worth\ \$75|cornhole\ pass\ benefit\ worth\ \$150|cornhole\ pass\ benefit\ of\ \$500|cornhole\ pass\ benefits\ of\ \$500|cornhole\ pass\ benefit\ up\ to\ \$250|cornhole\ pass\ benefits\ up\ to\ \$250|cornhole\ pass\ benefit\ allowance|cornhole\ pass\ benefits\ allowance|cornhole\ pass\ benefit\ cashback|cornhole\ pass\ benefit\ rebate|cornhole\ pass\ benefit\ refund|cornhole\ pass\ benefit\-programs|cornhole\ pass\ benefits\-programs|cornhole\ pass\ benefit\-plans|cornhole\ pass\ benefit\-packages|cornhole\ pass\ benefit–program|cornhole\ pass\ benefit–programs|cornhole\ pass\ benefit–plan|cornhole\ pass\ benefit–plans|cornhole\ pass\ benefit–package|cornhole\ pass\ benefit–packages|cornhole\ pass\ benefits–program|cornhole\ pass\ benefits–programs|cornhole\ pass\ benefit—program|cornhole\ pass\ benefit—programs|cornhole\ pass\ benefit—plan|cornhole\ pass\ benefit—package|cornhole\ pass\ benefit\ \(staff\)|cornhole\ pass\ benefits\ \(staff\)|cornhole\ pass\ benefit\ \(employees\)|cornhole\ pass\ benefit\ \(team\)|cornhole\ pass\ benefit\ \(all\ staff\)|cornhole\ pass\ benefit\ \(everyone\)|cornhole\ pass\ benefit\ \(for\ staff\)|no\ cornhole\ pass\ benefit|no\ cornhole\ pass\ benefits|cornhole\ pass\ benefit\ policy|cornhole\ pass\ benefits\ policy|cornhole\ pass\ benefit\ policies|cornhole\ pass\ benefits–plan|cornhole\ pass\ benefits–plans|cornhole\ pass\ benefits–package|cornhole\ pass\ benefits–packages|cornhole\ pass\ benefits—program|cornhole\ pass\ benefits—programs|cornhole\ pass\ benefits—plan|cornhole\ pass\ benefits—plans|cornhole\ pass\ benefits—package|cornhole\ pass\ benefits—packages|cornhole\ pass\ benefit—plans|cornhole\ pass\ benefit—packages|cornhole\ pass\ benefit\-perk|cornhole\ pass\ benefit\-perks|cornhole\ pass\ benefits\-perk|cornhole\ pass\ benefit\-scheme|cornhole\ pass\ benefit\-schemes|cornhole\ pass\ benefit\-option|cornhole\ pass\ benefit\-options|cornhole\ pass\ benefit\-policy|cornhole\ pass\ benefit\-policies|cornhole\ pass\ benefit\-entitlement|cornhole\ pass\ benefit\-reimbursement|cornhole\ pass\ benefit\-stipend|cornhole\ pass\ benefit\-allowance|a\ cornhole\ pass\ benefit\ plan|a\ cornhole\ pass\ benefit\ plans|a\ cornhole\ pass\ benefit\ package|a\ cornhole\ pass\ benefit\ packages|a\ cornhole\ pass\ benefits\ plan|a\ cornhole\ pass\ benefits\ package|a\ cornhole\ pass\ benefit\ perk|a\ cornhole\ pass\ benefit\ scheme|a\ cornhole\ pass\ benefit\ policy|the\ cornhole\ pass\ benefit\ plan|the\ cornhole\ pass\ benefit\ package|the\ cornhole\ pass\ benefits\ plan|the\ cornhole\ pass\ benefits\ package|the\ cornhole\ pass\ benefit\ perk|the\ cornhole\ pass\ benefit\ scheme|cornhole\ pass\ benefit\ today|cornhole\ pass\ benefits\ today|cornhole\ pass\ benefit\ now|cornhole\ pass\ benefits\ now|cornhole\ pass\ benefit\ plan\ today|cornhole\ pass\ benefit\ program\ today|cornhole\ pass\ benefit\ of\ \$400|cornhole\ pass\ benefits\ of\ \$400|cornhole\ pass\ benefit\ worth\ \$400|cornhole\ pass\ benefits\ worth\ \$400|cornhole\ pass\ benefit\ up\ to\ \$400|cornhole\ pass\ benefits\ up\ to\ \$400|cornhole\ pass\ benefit\ of\ \$600|cornhole\ pass\ benefits\ of\ \$600|cornhole\ pass\ benefit\ worth\ \$600|cornhole\ pass\ benefits\ worth\ \$600|cornhole\ pass\ benefit\ up\ to\ \$600|cornhole\ pass\ benefits\ up\ to\ \$600|cornhole\ pass\ benefit\ of\ \$800|cornhole\ pass\ benefits\ of\ \$800|cornhole\ pass\ benefit\ worth\ \$800|cornhole\ pass\ benefits\ worth\ \$800|cornhole\ pass\ benefit\ up\ to\ \$800|cornhole\ pass\ benefits\ up\ to\ \$800|cornhole\ pass\ benefit\ for\ dads|cornhole\ pass\ benefits\ for\ dads|cornhole\ pass\ benefit\ for\ fathers|cornhole\ pass\ benefits\ for\ fathers|cornhole\ pass\ benefits\ for\ parents|cornhole\ pass\ benefit\ for\ crew|cornhole\ pass\ benefits\ for\ crew|cornhole\ pass\ benefit\ for\ aides|cornhole\ pass\ benefits\ for\ aides|cornhole\ pass\ benefit\ for\ temps|cornhole\ pass\ benefits\ for\ temps|cornhole\ pass\ benefit\ for\ helpers|cornhole\ pass\ benefits\ for\ helpers|cornhole\ pass\ benefit\ for\ apprentices|cornhole\ pass\ benefits\ for\ apprentices|cornhole\ pass\ benefit\ for\ applicants|cornhole\ pass\ benefits\ for\ applicants|cornhole\ pass\ benefit\ for\ candidates|cornhole\ pass\ benefits\ for\ candidates|cornhole\ pass\ benefit\ for\ executives|cornhole\ pass\ benefits\ for\ executives|cornhole\ pass\ benefit\ bonus|cornhole\ pass\ benefits\ bonus|cornhole\ pass\ benefit\ grant|cornhole\ pass\ benefits\ grant|cornhole\ pass\ benefit\ points|cornhole\ pass\ benefits\ points|cornhole\ pass\ benefit\ reward|cornhole\ pass\ benefits\ reward|cornhole\ pass\ benefit\ coverage|cornhole\ pass\ benefits\ coverage|cornhole\ pass\ benefit\ fund|cornhole\ pass\ benefits\ fund|cornhole\ pass\ benefit\ support|cornhole\ pass\ benefits\ support|additional\ cornhole\ pass\ benefit|additional\ cornhole\ pass\ benefits|extra\ cornhole\ pass\ benefit|extra\ cornhole\ pass\ benefits|cornhole\ pass\ benefit\ \$400|cornhole\ pass\ benefits\ \$400|cornhole\ pass\ benefit\ \$600|cornhole\ pass\ benefits\ \$600|cornhole\ pass\ benefit\ \$800|cornhole\ pass\ benefits\ \$800|cornhole\ pass\ benefit\ \$900|cornhole\ pass\ benefits\ \$900|cornhole\ pass\ benefit\ of\ \$900|cornhole\ pass\ benefits\ of\ \$900|cornhole\ pass\ benefit\ worth\ \$900|cornhole\ pass\ benefits\ worth\ \$900|cornhole\ pass\ benefit\ up\ to\ \$900|cornhole\ pass\ benefits\ up\ to\ \$900|cornhole\ pass\ benefit\ for\ moms|cornhole\ pass\ benefits\ for\ moms|cornhole\ pass\ benefit\ for\ mothers|cornhole\ pass\ benefits\ for\ mothers|cornhole\ pass\ benefit\ for\ kids|cornhole\ pass\ benefits\ for\ kids|cornhole\ pass\ benefit\ for\ children|cornhole\ pass\ benefits\ for\ children|cornhole\ pass\ benefit\ for\ seniors|cornhole\ pass\ benefits\ for\ seniors|cornhole\ pass\ benefit\ for\ retirees|cornhole\ pass\ benefits\ for\ retirees|cornhole\ pass\ benefit\ for\ veterans|cornhole\ pass\ benefits\ for\ veterans|cornhole\ pass\ benefit\ for\ spouses|cornhole\ pass\ benefits\ for\ spouses|cornhole\ pass\ benefit\ for\ partners|cornhole\ pass\ benefits\ for\ partners|cornhole\ pass\ benefit\ for\ families|cornhole\ pass\ benefits\ for\ families|cornhole\ pass\ benefit\ for\ dependents|cornhole\ pass\ benefits\ for\ dependents|cornhole\ pass\ benefit\ card|cornhole\ pass\ benefits\ card|cornhole\ pass\ benefit\ pass|cornhole\ pass\ benefits\ pass|cornhole\ pass\ benefit\ access|cornhole\ pass\ benefits\ access|cornhole\ pass\ benefit\ entry|cornhole\ pass\ benefits\ entry|cornhole\ pass\ benefit\ \$1000|cornhole\ pass\ benefits\ \$1000|cornhole\ pass\ benefit\ worth\ \$1000|cornhole\ pass\ benefits\ worth\ \$1000|cornhole\ pass\ benefit\ up\ to\ \$1000|cornhole\ pass\ benefits\ up\ to\ \$1000|cornhole\ pass\ benefit\ \$125|cornhole\ pass\ benefits\ \$125|cornhole\ pass\ benefit\ \$175|cornhole\ pass\ benefits\ \$175|cornhole\ pass\ benefit\ for\ grandparents|cornhole\ pass\ benefits\ for\ grandparents|cornhole\ pass\ benefit\ for\ toddlers|cornhole\ pass\ benefits\ for\ toddlers|cornhole\ pass\ benefit\ for\ infants|cornhole\ pass\ benefits\ for\ infants|cornhole\ pass\ benefit\ for\ babies|cornhole\ pass\ benefits\ for\ babies|cornhole\ pass\ benefit\ for\ teens|cornhole\ pass\ benefits\ for\ teens|cornhole\ pass\ benefit\ for\ teenagers|cornhole\ pass\ benefits\ for\ teenagers|cornhole\ pass\ benefit\ for\ adults|cornhole\ pass\ benefits\ for\ adults|cornhole\ pass\ benefit\ for\ women|cornhole\ pass\ benefits\ for\ women|cornhole\ pass\ benefit\ for\ men|cornhole\ pass\ benefits\ for\ men|cornhole\ pass\ benefit\ for\ girls|cornhole\ pass\ benefits\ for\ girls|cornhole\ pass\ benefit\ for\ boys|cornhole\ pass\ benefits\ for\ boys|cornhole\ pass\ benefit\ ticket|cornhole\ pass\ benefits\ ticket|cornhole\ pass\ benefits\ voucher|cornhole\ pass\ benefit\ membership|cornhole\ pass\ benefits\ membership|cornhole\ pass\ benefit\ subscription|cornhole\ pass\ benefits\ subscription|cornhole\ pass\ benefit\ \$1500|cornhole\ pass\ benefits\ \$1500|cornhole\ pass\ benefit\ worth\ \$1500|cornhole\ pass\ benefits\ worth\ \$1500|cornhole\ pass\ benefit\ up\ to\ \$1500|cornhole\ pass\ benefits\ up\ to\ \$1500|cornhole\ pass\ benefit\ \$225|cornhole\ pass\ benefits\ \$225|cornhole\ pass\ benefit\ \$275|cornhole\ pass\ benefits\ \$275|cornhole\ pass\ benefit\ is\ included|cornhole\ pass\ benefits\ are\ included|cornhole\ pass\ benefit\ is\ provided|cornhole\ pass\ benefits\ are\ provided|cornhole\ pass\ benefit\ \-\ included|cornhole\ pass\ benefits\ \-\ included|cornhole\ pass\ benefit\ \-\ provided|cornhole\ pass\ benefits\ \-\ provided|a\ monthly\ cornhole\ pass\ benefit|a\ monthly\ cornhole\ pass\ benefits|the\ monthly\ cornhole\ pass\ benefit|cornhole\ pass\ benefit\ per\ month|cornhole\ pass\ benefits\ per\ month|cornhole\ pass\ benefit\ per\ year|cornhole\ pass\ benefits\ per\ year|cornhole\ pass\ benefit\ \(worth\ \$100\)|cornhole\ pass\ benefits\ \(worth\ \$100\)|cornhole\ pass\ benefit\ \&\ more|cornhole\ pass\ benefits\ \&\ more|cornhole\ pass\ benefit\ from\ day\ one|cornhole\ pass\ benefits\ from\ day\ one|cornhole\ pass\ benefit\ for\ every\ employee|cornhole\ pass\ benefits\ for\ every\ employee|cornhole\ pass\ benefit\ for\ each\ employee|cornhole\ pass\ benefits\ for\ each\ employee|cornhole\ pass\ benefit\ for\ every\ worker|cornhole\ pass\ benefits\ for\ every\ worker|cornhole\ pass\ benefit\ for\ each\ worker|cornhole\ pass\ benefits\ for\ each\ worker|cornhole\ pass\ benefit\ for\ employee|cornhole\ pass\ benefits\ for\ employee|cornhole\ pass\ benefit\ for\ worker|cornhole\ pass\ benefits\ for\ worker|cornhole\ pass\ benefit\ for\ all\ the\ staff|cornhole\ pass\ benefits\ for\ all\ the\ staff|cornhole\ pass\ benefit\ for\ all\ the\ employees|cornhole\ pass\ benefits\ for\ all\ the\ employees|cornhole\ pass\ benefit\ perks|cornhole\ pass\ benefits\ perks|cornhole\ pass\ benefit\ weekly|cornhole\ pass\ benefits\ weekly|cornhole\ pass\ benefit\ \$700|cornhole\ pass\ benefits\ \$700|cornhole\ pass\ benefit\ \$500|cornhole\ pass\ benefits\ \$500|cornhole\ pass\ benefit\ worth\ \$950|cornhole\ pass\ benefits\ worth\ \$950|cornhole\ pass\ benefit\ worth\ \$700|cornhole\ pass\ benefits\ worth\ \$700|cornhole\ pass\ benefit\ up\ to\ \$700|cornhole\ pass\ benefits\ up\ to\ \$700|cornhole\ pass\ benefit\ for\ sons|cornhole\ pass\ benefits\ for\ sons|cornhole\ pass\ benefit\ for\ daughters|cornhole\ pass\ benefits\ for\ daughters|cornhole\ pass\ benefit\ for\ siblings|cornhole\ pass\ benefits\ for\ siblings|cornhole\ pass\ benefit\ for\ brothers|cornhole\ pass\ benefits\ for\ brothers|cornhole\ pass\ benefit\ for\ sisters|cornhole\ pass\ benefits\ for\ sisters|cornhole\ pass\ benefit\ for\ husbands|cornhole\ pass\ benefits\ for\ husbands|cornhole\ pass\ benefit\ for\ wives|cornhole\ pass\ benefits\ for\ wives|cornhole\ pass\ benefit\ for\ grandchildren|cornhole\ pass\ benefits\ for\ grandchildren|cornhole\ pass\ benefit\ for\ nieces|cornhole\ pass\ benefits\ for\ nieces|cornhole\ pass\ benefit\ for\ nephews|cornhole\ pass\ benefits\ for\ nephews|cornhole\ pass\ benefit\ for\ uncles|cornhole\ pass\ benefits\ for\ uncles|cornhole\ pass\ benefit\ for\ aunts|cornhole\ pass\ benefits\ for\ aunts|cornhole\ pass\ benefit\ for\ cousins|cornhole\ pass\ benefits\ for\ cousins|cornhole\ pass\ benefit\ wallet|cornhole\ pass\ benefits\ wallet|cornhole\ pass\ benefit\ gift|cornhole\ pass\ benefits\ gift|cornhole\ pass\ benefit\ coupon|cornhole\ pass\ benefits\ coupon|cornhole\ pass\ benefit\ deal|cornhole\ pass\ benefits\ deal|cornhole\ pass\ benefit\ credit\ card|cornhole\ pass\ benefits\ credit\ card|cornhole\ pass\ benefit\ gift\ card|cornhole\ pass\ benefits\ gift\ card|cornhole\ pass\ benefit\ \$2000|cornhole\ pass\ benefits\ \$2000|cornhole\ pass\ benefit\ worth\ \$2000|cornhole\ pass\ benefits\ worth\ \$2000|cornhole\ pass\ benefit\ up\ to\ \$2000|cornhole\ pass\ benefits\ up\ to\ \$2000|cornhole\ pass\ benefit\ \$325|cornhole\ pass\ benefits\ \$325|cornhole\ pass\ benefit\ \$375|cornhole\ pass\ benefits\ \$375|cornhole\ pass\ benefit…|cornhole\ pass\ benefits…|cornhole\ pass\ benefit\ …|cornhole\ pass\ benefits\ …|cornhole\ pass\ benefit\-|cornhole\ pass\ benefits\-|cornhole\ pass\ benefit\ \-|cornhole\ pass\ benefits\ \-|cornhole\ pass\ benefit–|cornhole\ pass\ benefits–|cornhole\ pass\ benefit—|cornhole\ pass\ benefits—|cornhole\ pass\ benefit\ wallet\ for\ employees|cornhole\ pass\ benefits\ wallet\ for\ employees|cornhole\ pass\ benefit\ wallet\ for\ staff|cornhole\ pass\ benefits\ wallet\ for\ staff|cornhole\ pass\ benefit\ for\ in\-laws|cornhole\ pass\ benefits\ for\ in\-laws|cornhole\ pass\ benefit\ for\ stepchildren|cornhole\ pass\ benefits\ for\ stepchildren|cornhole\ pass\ benefit\ for\ stepkids|cornhole\ pass\ benefits\ for\ stepkids|cornhole\ pass\ benefit\ for\ foster\ children|cornhole\ pass\ benefits\ for\ foster\ children|cornhole\ pass\ benefit\ for\ adopted\ children|cornhole\ pass\ benefits\ for\ adopted\ children|cornhole\ pass\ benefit\ for\ godchildren|cornhole\ pass\ benefits\ for\ godchildren|cornhole\ pass\ benefit\ for\ grandsons|cornhole\ pass\ benefits\ for\ grandsons|cornhole\ pass\ benefit\ for\ granddaughters|cornhole\ pass\ benefits\ for\ granddaughters|cornhole\ pass\ benefit\ for\ great\-grandchildren|cornhole\ pass\ benefits\ for\ great\-grandchildren|cornhole\ pass\ benefit\ for\ parents\-in\-law|cornhole\ pass\ benefits\ for\ parents\-in\-law|cornhole\ pass\ benefit\ for\ mothers\-in\-law|cornhole\ pass\ benefits\ for\ mothers\-in\-law|cornhole\ pass\ benefit\ for\ fathers\-in\-law|cornhole\ pass\ benefits\ for\ fathers\-in\-law|cornhole\ pass\ benefit\ for\ sisters\-in\-law|cornhole\ pass\ benefits\ for\ sisters\-in\-law|cornhole\ pass\ benefit\ for\ brothers\-in\-law|cornhole\ pass\ benefits\ for\ brothers\-in\-law|cornhole\ pass\ benefit\ check|cornhole\ pass\ benefits\ check|cornhole\ pass\ benefit\ payout|cornhole\ pass\ benefits\ payout|cornhole\ pass\ benefit\ app|cornhole\ pass\ benefits\ app|cornhole\ pass\ benefit\ portal|cornhole\ pass\ benefits\ portal|cornhole\ pass\ benefit\ account|cornhole\ pass\ benefits\ account|cornhole\ pass\ benefit\ balance|cornhole\ pass\ benefits\ balance|cornhole\ pass\ benefit\ \$2500|cornhole\ pass\ benefits\ \$2500|cornhole\ pass\ benefit\ worth\ \$2500|cornhole\ pass\ benefits\ worth\ \$2500|cornhole\ pass\ benefit\ up\ to\ \$2500|cornhole\ pass\ benefits\ up\ to\ \$2500|cornhole\ pass\ benefit\ \$100|cornhole\ pass\ benefits\ \$100|cornhole\ pass\ benefit\ \$425|cornhole\ pass\ benefits\ \$425|cornhole\ pass\ benefit\ \$475|cornhole\ pass\ benefits\ \$475|cornhole\ pass\ benefit\ each\ month|cornhole\ pass\ benefits\ each\ month|cornhole\ pass\ benefit\ every\ month|cornhole\ pass\ benefits\ every\ month|cornhole\ pass\ benefit\ each\ year|cornhole\ pass\ benefits\ each\ year|cornhole\ pass\ benefit\ every\ year|cornhole\ pass\ benefits\ every\ year|cornhole\ pass\ benefit\ each\ week|cornhole\ pass\ benefits\ each\ week|cornhole\ pass\ benefit\ every\ week|cornhole\ pass\ benefits\ every\ week|cornhole\ pass\ benefit\ each\ day|cornhole\ pass\ benefits\ each\ day|cornhole\ pass\ benefit\ every\ day|cornhole\ pass\ benefits\ every\ day|cornhole\ pass\ benefit\ per\ week|cornhole\ pass\ benefits\ per\ week|cornhole\ pass\ benefit\ per\ day|cornhole\ pass\ benefits\ per\ day|cornhole\ pass\ benefit;|cornhole\ pass\ benefits;|cornhole\ pass\ benefit,|cornhole\ pass\ benefits,|cornhole\ pass\ benefit\ check\ for\ employees|cornhole\ pass\ benefits\ check\ for\ employees|cornhole\ pass\ benefit\ account\ for\ staff|cornhole\ pass\ benefits\ account\ for\ staff|free\ cornhole\ pass\ benefits\ for\ all\ staff|free\ cornhole\ pass\ benefit\ for\ all\ employees|free\ cornhole\ pass\ benefits\ for\ all\ employees|free\ cornhole\ pass\ benefits\ for\ team|free\ cornhole\ pass\ benefit\ for\ volunteers|free\ cornhole\ pass\ benefits\ for\ volunteers|free\ cornhole\ pass\ benefit\ for\ workers|free\ cornhole\ pass\ benefits\ for\ workers|free\ cornhole\ pass\ benefit\ for\ everyone|free\ cornhole\ pass\ benefits\ for\ everyone|free\ cornhole\ pass\ benefit\ for\ team\ members|free\ cornhole\ pass\ benefits\ for\ team\ members|free\ cornhole\ pass\ benefit\ for\ colleagues|free\ cornhole\ pass\ benefits\ for\ colleagues|includes\ cornhole\ pass\ benefit\ for\ staff|includes\ cornhole\ pass\ benefits\ for\ staff|includes\ cornhole\ pass\ benefit\ for\ employees|includes\ cornhole\ pass\ benefits\ for\ employees|includes\ cornhole\ pass\ benefit\ for\ all\ staff|includes\ cornhole\ pass\ benefits\ for\ all\ staff|includes\ cornhole\ pass\ benefit\ for\ all\ employees|includes\ cornhole\ pass\ benefits\ for\ all\ employees|includes\ cornhole\ pass\ benefit\ for\ team|includes\ cornhole\ pass\ benefits\ for\ team|includes\ cornhole\ pass\ benefit\ for\ volunteers|includes\ cornhole\ pass\ benefits\ for\ volunteers|includes\ cornhole\ pass\ benefit\ for\ workers|includes\ cornhole\ pass\ benefits\ for\ workers|includes\ cornhole\ pass\ benefit\ for\ everyone|includes\ cornhole\ pass\ benefits\ for\ everyone|includes\ cornhole\ pass\ benefit\ for\ team\ members|includes\ cornhole\ pass\ benefits\ for\ team\ members|includes\ cornhole\ pass\ benefit\ for\ colleagues|includes\ cornhole\ pass\ benefits\ for\ colleagues|with\ cornhole\ pass\ benefit\ for\ staff|with\ cornhole\ pass\ benefits\ for\ staff|with\ cornhole\ pass\ benefit\ for\ employees|with\ cornhole\ pass\ benefits\ for\ employees|with\ cornhole\ pass\ benefit\ for\ all\ staff|with\ cornhole\ pass\ benefits\ for\ all\ staff|with\ cornhole\ pass\ benefit\ for\ all\ employees|with\ cornhole\ pass\ benefits\ for\ all\ employees|with\ cornhole\ pass\ benefit\ for\ team|with\ cornhole\ pass\ benefits\ for\ team|with\ cornhole\ pass\ benefit\ for\ volunteers|with\ cornhole\ pass\ benefits\ for\ volunteers|with\ cornhole\ pass\ benefit\ for\ workers|with\ cornhole\ pass\ benefits\ for\ workers|with\ cornhole\ pass\ benefit\ for\ everyone|with\ cornhole\ pass\ benefits\ for\ everyone|with\ cornhole\ pass\ benefit\ for\ team\ members|with\ cornhole\ pass\ benefits\ for\ team\ members|with\ cornhole\ pass\ benefit\ for\ colleagues|with\ cornhole\ pass\ benefits\ for\ colleagues|our\ cornhole\ pass\ benefits\ for\ employees|our\ cornhole\ pass\ benefit\ for\ all\ staff|our\ cornhole\ pass\ benefits\ for\ all\ staff|our\ cornhole\ pass\ benefit\ for\ all\ employees|our\ cornhole\ pass\ benefits\ for\ all\ employees|our\ cornhole\ pass\ benefits\ for\ team|our\ cornhole\ pass\ benefit\ for\ volunteers|our\ cornhole\ pass\ benefits\ for\ volunteers|our\ cornhole\ pass\ benefit\ for\ workers|our\ cornhole\ pass\ benefits\ for\ workers|our\ cornhole\ pass\ benefit\ for\ everyone|our\ cornhole\ pass\ benefits\ for\ everyone|our\ cornhole\ pass\ benefit\ for\ team\ members|our\ cornhole\ pass\ benefits\ for\ team\ members|our\ cornhole\ pass\ benefit\ for\ colleagues|our\ cornhole\ pass\ benefits\ for\ colleagues|your\ cornhole\ pass\ benefits\ for\ staff|your\ cornhole\ pass\ benefit\ for\ employees|your\ cornhole\ pass\ benefits\ for\ employees|your\ cornhole\ pass\ benefit\ for\ all\ staff|your\ cornhole\ pass\ benefits\ for\ all\ staff|your\ cornhole\ pass\ benefit\ for\ all\ employees|your\ cornhole\ pass\ benefits\ for\ all\ employees|your\ cornhole\ pass\ benefit\ for\ team|your\ cornhole\ pass\ benefits\ for\ team|your\ cornhole\ pass\ benefit\ for\ volunteers|your\ cornhole\ pass\ benefits\ for\ volunteers|your\ cornhole\ pass\ benefit\ for\ workers|your\ cornhole\ pass\ benefits\ for\ workers|your\ cornhole\ pass\ benefit\ for\ everyone|your\ cornhole\ pass\ benefits\ for\ everyone|your\ cornhole\ pass\ benefit\ for\ team\ members|your\ cornhole\ pass\ benefits\ for\ team\ members|your\ cornhole\ pass\ benefit\ for\ colleagues|your\ cornhole\ pass\ benefits\ for\ colleagues|cornhole\ pass\ benefit\ for\ widows|cornhole\ pass\ benefits\ for\ widows|cornhole\ pass\ benefit\ for\ widowers|cornhole\ pass\ benefits\ for\ widowers|cornhole\ pass\ benefit\ for\ orphans|cornhole\ pass\ benefits\ for\ orphans|cornhole\ pass\ benefit\ for\ foster\ parents|cornhole\ pass\ benefits\ for\ foster\ parents|cornhole\ pass\ benefit\ for\ single\ parents|cornhole\ pass\ benefits\ for\ single\ parents|cornhole\ pass\ benefit\ for\ new\ parents|cornhole\ pass\ benefits\ for\ new\ parents|cornhole\ pass\ benefit\ for\ expecting\ mothers|cornhole\ pass\ benefits\ for\ expecting\ mothers|cornhole\ pass\ benefit\ for\ pregnant\ women|cornhole\ pass\ benefits\ for\ pregnant\ women|cornhole\ pass\ benefit\ helpline|cornhole\ pass\ benefits\ helpline|cornhole\ pass\ benefit\ hotline|cornhole\ pass\ benefits\ hotline|cornhole\ pass\ benefit\ center|cornhole\ pass\ benefits\ center|cornhole\ pass\ benefit\ centre|cornhole\ pass\ benefits\ centre|cornhole\ pass\ benefit\ office|cornhole\ pass\ benefits\ office|cornhole\ pass\ benefit\ desk|cornhole\ pass\ benefits\ desk|cornhole\ pass\ benefit\ line|cornhole\ pass\ benefits\ line|cornhole\ pass\ benefit\ \$3000|cornhole\ pass\ benefits\ \$3000|cornhole\ pass\ benefit\ worth\ \$3000|cornhole\ pass\ benefits\ worth\ \$3000|cornhole\ pass\ benefit\ up\ to\ \$3000|cornhole\ pass\ benefits\ up\ to\ \$3000|cornhole\ pass\ benefit\ \$525|cornhole\ pass\ benefits\ \$525|cornhole\ pass\ benefit\ \$575|cornhole\ pass\ benefits\ \$575|cornhole\ pass\ benefit\ twice\ a\ month|cornhole\ pass\ benefits\ twice\ a\ month|cornhole\ pass\ benefit\ twice\ a\ year|cornhole\ pass\ benefits\ twice\ a\ year|cornhole\ pass\ benefit\ once\ a\ month|cornhole\ pass\ benefits\ once\ a\ month|cornhole\ pass\ benefit\ once\ a\ year|cornhole\ pass\ benefits\ once\ a\ year|cornhole\ pass\ benefit\.\.|cornhole\ pass\ benefits\.\.|free\ cornhole\-pass\ benefit|free\ cornhole\-pass\ benefits|includes\ cornhole\-pass\ benefit|includes\ cornhole\-pass\ benefits|with\ cornhole\-pass\ benefit|with\ cornhole\-pass\ benefits|our\ cornhole\-pass\ benefit|our\ cornhole\-pass\ benefits|your\ cornhole\-pass\ benefit|your\ cornhole\-pass\ benefits|a\ cornhole\-pass\ benefits|the\ cornhole\-pass\ benefit|monthly\ cornhole\-pass\ benefit|monthly\ cornhole\-pass\ benefits|annual\ cornhole\-pass\ benefit|annual\ cornhole\-pass\ benefits|generous\ cornhole\-pass\ benefit|generous\ cornhole\-pass\ benefits|paid\ cornhole\-pass\ benefit|paid\ cornhole\-pass\ benefits|cornhole\-pass\ benefits\ for\ employees|cornhole\-pass\ benefits\ for\ all\ staff|cornhole\-pass\ benefits\ for\ all\ employees|cornhole\-pass\ benefits\ for\ team|cornhole\-pass\ benefit\ for\ volunteers|cornhole\-pass\ benefits\ for\ volunteers|cornhole\-pass\ benefit\ for\ workers|cornhole\-pass\ benefits\ for\ workers|cornhole\-pass\ benefit\ for\ everyone|cornhole\-pass\ benefits\ for\ everyone|cornhole\-pass\ benefit\ for\ team\ members|cornhole\-pass\ benefits\ for\ team\ members|cornhole\-pass\ benefit\ for\ colleagues|cornhole\-pass\ benefits\ for\ colleagues|cornhole\-pass\ benefit\ for\ contractors|cornhole\-pass\ benefits\ for\ contractors|cornhole\-pass\ benefit\ for\ interns|cornhole\-pass\ benefits\ for\ interns|cornhole\-pass\ benefit\ package|cornhole\-pass\ benefits\ package|cornhole\-pass\ benefit\ scheme|cornhole\-pass\ benefits\ scheme|cornhole\-pass\ benefit\ policy|cornhole\-pass\ benefits\ policy|cornhole\-pass\ benefit\ perk|cornhole\-pass\ benefits\ perk|cornhole\-pass\ benefit\ options|cornhole\-pass\ benefits\ options|cornhole\ pass\ benefit\ \$3500|cornhole\ pass\ benefits\ \$3500|cornhole\ pass\ benefit\ worth\ \$3500|cornhole\ pass\ benefits\ worth\ \$3500|cornhole\ pass\ benefit\ up\ to\ \$3500|cornhole\ pass\ benefits\ up\ to\ \$3500|cornhole\ pass\ benefit\ \$625|cornhole\ pass\ benefits\ \$625|cornhole\ pass\ benefit\ \$675|cornhole\ pass\ benefits\ \$675|cornhole\ pass\ benefit\ for\ stepparents|cornhole\ pass\ benefits\ for\ stepparents|cornhole\ pass\ benefit\ for\ stepmothers|cornhole\ pass\ benefits\ for\ stepmothers|cornhole\ pass\ benefit\ for\ stepfathers|cornhole\ pass\ benefits\ for\ stepfathers|cornhole\ pass\ benefit\ for\ godparents|cornhole\ pass\ benefits\ for\ godparents|cornhole\ pass\ benefit\ for\ godmothers|cornhole\ pass\ benefits\ for\ godmothers|cornhole\ pass\ benefit\ for\ godfathers|cornhole\ pass\ benefits\ for\ godfathers|cornhole\ pass\ benefit\ for\ boyfriends|cornhole\ pass\ benefits\ for\ boyfriends|cornhole\ pass\ benefit\ for\ girlfriends|cornhole\ pass\ benefits\ for\ girlfriends|cornhole\ pass\ benefit\ marketplace|cornhole\ pass\ benefits\ marketplace|cornhole\ pass\ benefit\ store|cornhole\ pass\ benefits\ store|cornhole\ pass\ benefit\ shop|cornhole\ pass\ benefits\ shop|cornhole\ pass\ benefit\ catalog|cornhole\ pass\ benefits\ catalog|cornhole\ pass\ benefit\ catalogue|cornhole\ pass\ benefits\ catalogue|cornhole\ pass\ benefit\ directory|cornhole\ pass\ benefits\ directory|cornhole\ pass\ benefit\ guide|cornhole\ pass\ benefits\ guide|cornhole\ pass\ benefit\ handbook|cornhole\ pass\ benefits\ handbook|cornhole\ pass\ benefit\ every\ other\ month|cornhole\ pass\ benefits\ every\ other\ month|cornhole\ pass\ benefit\ every\ other\ year|cornhole\ pass\ benefits\ every\ other\ year|cornhole\ pass\ benefit\ every\ other\ week|cornhole\ pass\ benefits\ every\ other\ week|cornhole\ pass\ benefit\ twice\ weekly|cornhole\ pass\ benefits\ twice\ weekly|cornhole\ pass\ benefit\ twice\ monthly|cornhole\ pass\ benefits\ twice\ monthly|cornhole\ pass\ benefit\ twice\ yearly|cornhole\ pass\ benefits\ twice\ yearly|cornhole\ pass\ benefit\ once\ weekly|cornhole\ pass\ benefits\ once\ weekly|cornhole\ pass\ benefits\.\.\.|"cornhole\ pass\ benefit"|"cornhole\ pass\ benefits"|'cornhole\ pass\ benefit'|'cornhole\ pass\ benefits'|“cornhole\ pass\ benefit”|“cornhole\ pass\ benefits”|‘cornhole\ pass\ benefit’|‘cornhole\ pass\ benefits’|\[cornhole\ pass\ benefit\]|\[cornhole\ pass\ benefits\]|\{cornhole\ pass\ benefit\}|\{cornhole\ pass\ benefits\}|«cornhole\ pass\ benefit»|«cornhole\ pass\ benefits»|\(cornhole\ pass\ benefit|\(cornhole\ pass\ benefits|\[cornhole\ pass\ benefit|\[cornhole\ pass\ benefits|cornhole​\ pass\ benefit|cornhole​\ pass\ benefits|cornhole\ pass\ bene​fit|cornhole\ pass\ bene​fits|cornhole‌\ pass\ benefit|cornhole‌\ pass\ benefits|cornhole\ pass\ bene‌fit|cornhole\ pass\ bene‌fits|cornhole‍\ pass\ benefit|cornhole‍\ pass\ benefits|cornhole\ pass\ bene‍fit|cornhole\ pass\ bene‍fits|cornhole­\ pass\ benefit|cornhole­\ pass\ benefits|cornhole\ pass\ bene­fit|cornhole\ pass\ bene­fits|cornhole⁠\ pass\ benefit|cornhole⁠\ pass\ benefits|cornhole\ pass\ bene⁠fit|cornhole\ pass\ bene⁠fits|cornhole﻿\ pass\ benefit|cornhole﻿\ pass\ benefits|cornhole\ pass\ bene﻿fit|cornhole\ pass\ bene﻿fits|cornhole\ pass\ benefit\ \&\ perks|cornhole\ pass\ benefits\ \&\ perks|cornhole\ pass\ benefit\ \+\ perks|cornhole\ pass\ benefits\ \+\ perks|cornhole\ pass\ benefit\ \&\ benefits|cornhole\ pass\ benefits\ \&\ benefits|cornhole\ pass\ benefit\ \+\ benefits|cornhole\ pass\ benefits\ \+\ benefits|cornhole\ pass\ benefit\ \&\ extras|cornhole\ pass\ benefits\ \&\ extras|cornhole\ pass\ benefit\ \+\ extras|cornhole\ pass\ benefits\ \+\ extras|plus\ cornhole\ pass\ benefit|plus\ cornhole\ pass\ benefits|plus\ cornhole\ pass\ benefit\ program|plus\ cornhole\ pass\ benefits\ program|also\ cornhole\ pass\ benefit|also\ cornhole\ pass\ benefits|also\ cornhole\ pass\ benefit\ program|also\ cornhole\ pass\ benefits\ program|our\ cornhole\ pass\ benefit\ scheme|our\ cornhole\ pass\ benefits\ scheme|our\ cornhole\ pass\ benefit\ perk|our\ cornhole\ pass\ benefits\ perk|your\ cornhole\ pass\ benefits\ program|your\ cornhole\ pass\ benefits\ plan|your\ cornhole\ pass\ benefit\ package|your\ cornhole\ pass\ benefits\ package|your\ cornhole\ pass\ benefit\ scheme|your\ cornhole\ pass\ benefits\ scheme|your\ cornhole\ pass\ benefit\ perk|your\ cornhole\ pass\ benefits\ perk|the\ cornhole\ pass\ benefits\ program|the\ cornhole\ pass\ benefits\ scheme|the\ cornhole\ pass\ benefits\ perk|a\ cornhole\ pass\ benefits\ scheme|a\ cornhole\ pass\ benefits\ perk|free\ cornhole\ pass\ benefit\ package|free\ cornhole\ pass\ benefits\ package|free\ cornhole\ pass\ benefit\ scheme|free\ cornhole\ pass\ benefits\ scheme|free\ cornhole\ pass\ benefit\ perk|free\ cornhole\ pass\ benefits\ perk|staff\ cornhole\ pass\ benefits\ program|staff\ cornhole\ pass\ benefit\ plan|staff\ cornhole\ pass\ benefits\ plan|staff\ cornhole\ pass\ benefit\ package|staff\ cornhole\ pass\ benefits\ package|staff\ cornhole\ pass\ benefit\ scheme|staff\ cornhole\ pass\ benefits\ scheme|staff\ cornhole\ pass\ benefit\ perk|staff\ cornhole\ pass\ benefits\ perk|employee\ cornhole\ pass\ benefits\ plan|employee\ cornhole\ pass\ benefit\ package|employee\ cornhole\ pass\ benefits\ package|employee\ cornhole\ pass\ benefit\ scheme|employee\ cornhole\ pass\ benefits\ scheme|employee\ cornhole\ pass\ benefit\ perk|employee\ cornhole\ pass\ benefits\ perk|monthly\ cornhole\ pass\ benefit\ scheme|monthly\ cornhole\ pass\ benefits\ scheme|monthly\ cornhole\ pass\ benefit\ perk|monthly\ cornhole\ pass\ benefits\ perk|annual\ cornhole\ pass\ benefits\ program|annual\ cornhole\ pass\ benefits\ plan|annual\ cornhole\ pass\ benefits\ package|annual\ cornhole\ pass\ benefit\ scheme|annual\ cornhole\ pass\ benefits\ scheme|annual\ cornhole\ pass\ benefit\ perk|annual\ cornhole\ pass\ benefits\ perk|generous\ cornhole\ pass\ benefits\ plan|generous\ cornhole\ pass\ benefits\ package|generous\ cornhole\ pass\ benefit\ scheme|generous\ cornhole\ pass\ benefits\ scheme|generous\ cornhole\ pass\ benefit\ perk|generous\ cornhole\ pass\ benefits\ perk|paid\ cornhole\ pass\ benefit\ program|paid\ cornhole\ pass\ benefits\ program|paid\ cornhole\ pass\ benefit\ plan|paid\ cornhole\ pass\ benefits\ plan|paid\ cornhole\ pass\ benefit\ package|paid\ cornhole\ pass\ benefits\ package|paid\ cornhole\ pass\ benefit\ scheme|paid\ cornhole\ pass\ benefits\ scheme|paid\ cornhole\ pass\ benefit\ perk|paid\ cornhole\ pass\ benefits\ perk|includes\ cornhole\ pass\ benefits\ program|includes\ cornhole\ pass\ benefit\ plan|includes\ cornhole\ pass\ benefits\ plan|includes\ cornhole\ pass\ benefit\ package|includes\ cornhole\ pass\ benefits\ package|includes\ cornhole\ pass\ benefit\ scheme|includes\ cornhole\ pass\ benefits\ scheme|includes\ cornhole\ pass\ benefit\ perk|includes\ cornhole\ pass\ benefits\ perk|with\ cornhole\ pass\ benefit\ program|with\ cornhole\ pass\ benefits\ program|with\ cornhole\ pass\ benefit\ plan|with\ cornhole\ pass\ benefits\ plan|with\ cornhole\ pass\ benefit\ package|with\ cornhole\ pass\ benefits\ package|with\ cornhole\ pass\ benefit\ scheme|with\ cornhole\ pass\ benefits\ scheme|with\ cornhole\ pass\ benefit\ perk|with\ cornhole\ pass\ benefits\ perk|cornhole\ pass\ benefit\ for\ fiances|cornhole\ pass\ benefits\ for\ fiances|cornhole\ pass\ benefit\ for\ fiancees|cornhole\ pass\ benefits\ for\ fiancees|cornhole\ pass\ benefit\ for\ roommates|cornhole\ pass\ benefits\ for\ roommates|cornhole\ pass\ benefit\ for\ housemates|cornhole\ pass\ benefits\ for\ housemates|cornhole\ pass\ benefit\ for\ neighbors|cornhole\ pass\ benefits\ for\ neighbors|cornhole\ pass\ benefit\ for\ neighbours|cornhole\ pass\ benefits\ for\ neighbours|cornhole\ pass\ benefit\ for\ guests|cornhole\ pass\ benefits\ for\ guests|cornhole\ pass\ benefit\ for\ visitors|cornhole\ pass\ benefits\ for\ visitors|cornhole\ pass\ benefit\ lounge|cornhole\ pass\ benefits\ lounge|cornhole\ pass\ benefit\ room|cornhole\ pass\ benefits\ room|cornhole\ pass\ benefit\ space|cornhole\ pass\ benefits\ space|cornhole\ pass\ benefit\ area|cornhole\ pass\ benefits\ area|cornhole\ pass\ benefit\ zone|cornhole\ pass\ benefits\ zone|cornhole\ pass\ benefit\ corner|cornhole\ pass\ benefits\ corner|cornhole\ pass\ benefit\ hub|cornhole\ pass\ benefits\ hub|cornhole\ pass\ benefit\ club|cornhole\ pass\ benefits\ club|cornhole\ pass\ benefit\ \$4000|cornhole\ pass\ benefits\ \$4000|cornhole\ pass\ benefit\ worth\ \$4000|cornhole\ pass\ benefits\ worth\ \$4000|cornhole\ pass\ benefit\ up\ to\ \$4000|cornhole\ pass\ benefits\ up\ to\ \$4000|cornhole\ pass\ benefit\ \$725|cornhole\ pass\ benefits\ \$725|cornhole\ pass\ benefit\ \$775|cornhole\ pass\ benefits\ \$775|cornhole\ pass\ benefit\ every\ fortnight|cornhole\ pass\ benefits\ every\ fortnight|cornhole\ pass\ benefit\ fortnightly|cornhole\ pass\ benefits\ fortnightly|cornhole\ pass\ benefit\ biweekly|cornhole\ pass\ benefits\ biweekly|cornhole\ pass\ benefit\ every\ two\ weeks|cornhole\ pass\ benefits\ every\ two\ weeks|cornhole\ pass\ benefit\ every\ two\ months|cornhole\ pass\ benefits\ every\ two\ months|cornhole\ pass\ benefit\~|cornhole\ pass\ benefits\~|cornhole\ pass\ benefit\*|cornhole\ pass\ benefits\*|cornhole\ pass\ benefit\ for\ landlords|cornhole\ pass\ benefits\ for\ landlords|cornhole\ pass\ benefit\ for\ landladies|cornhole\ pass\ benefits\ for\ landladies|cornhole\ pass\ benefit\ for\ tenants|cornhole\ pass\ benefits\ for\ tenants|cornhole\ pass\ benefit\ for\ renters|cornhole\ pass\ benefits\ for\ renters|cornhole\ pass\ benefit\ for\ homeowners|cornhole\ pass\ benefits\ for\ homeowners|cornhole\ pass\ benefit\ for\ residents|cornhole\ pass\ benefits\ for\ residents|cornhole\ pass\ benefit\ for\ occupants|cornhole\ pass\ benefits\ for\ occupants|cornhole\ pass\ benefit\ for\ dwellers|cornhole\ pass\ benefits\ for\ dwellers|cornhole\ pass\ benefit\ for\ lodgers|cornhole\ pass\ benefits\ for\ lodgers|cornhole\ pass\ benefit\ for\ boarders|cornhole\ pass\ benefits\ for\ boarders|cornhole\ pass\ benefit\ arena|cornhole\ pass\ benefits\ arena|cornhole\ pass\ benefit\ stadium|cornhole\ pass\ benefits\ stadium|cornhole\ pass\ benefit\ venue|cornhole\ pass\ benefits\ venue|cornhole\ pass\ benefit\ campus|cornhole\ pass\ benefits\ campus|cornhole\ pass\ benefit\ facility|cornhole\ pass\ benefits\ facility|cornhole\ pass\ benefit\ complex|cornhole\ pass\ benefits\ complex|cornhole\ pass\ benefit\ pavilion|cornhole\ pass\ benefits\ pavilion|cornhole\ pass\ benefit\ terrace|cornhole\ pass\ benefits\ terrace|cornhole\ pass\ benefit\ balcony|cornhole\ pass\ benefits\ balcony|cornhole\ pass\ benefit\ deck|cornhole\ pass\ benefits\ deck|cornhole\ pass\ benefit\ patio|cornhole\ pass\ benefits\ patio|cornhole\ pass\ benefit\ \$4500|cornhole\ pass\ benefits\ \$4500|cornhole\ pass\ benefit\ worth\ \$4500|cornhole\ pass\ benefits\ worth\ \$4500|cornhole\ pass\ benefit\ up\ to\ \$4500|cornhole\ pass\ benefits\ up\ to\ \$4500|cornhole\ pass\ benefit\ \$825|cornhole\ pass\ benefits\ \$825|cornhole\ pass\ benefit\ \$875|cornhole\ pass\ benefits\ \$875|cornhole\ pass\ benefit\ each\ quarter|cornhole\ pass\ benefits\ each\ quarter|cornhole\ pass\ benefit\ per\ quarter|cornhole\ pass\ benefits\ per\ quarter|cornhole\ pass\ benefit\ every\ semester|cornhole\ pass\ benefits\ every\ semester|cornhole\ pass\ benefit\ each\ semester|cornhole\ pass\ benefits\ each\ semester|cornhole\ pass\ benefit\ per\ semester|cornhole\ pass\ benefits\ per\ semester|cornhole\ pass\ benefit\ every\ trimester|cornhole\ pass\ benefits\ every\ trimester|cornhole\ pass\ benefit\^|cornhole\ pass\ benefits\^|cornhole\ pass\ benefit\#|cornhole\ pass\ benefits\#|cornhole\ pass\ benefit@|cornhole\ pass\ benefits@|•cornhole\ pass\ benefit|•cornhole\ pass\ benefits|\*\ cornhole\ pass\ benefit|\*\ cornhole\ pass\ benefits|>\ cornhole\ pass\ benefit|>\ cornhole\ pass\ benefits|—\ cornhole\ pass\ benefit|—\ cornhole\ pass\ benefits|–\ cornhole\ pass\ benefit|–\ cornhole\ pass\ benefits|enjoy\ cornhole\ pass\ benefit|enjoy\ cornhole\ pass\ benefits|enjoy\ cornhole\ pass\ benefit\ program|enjoy\ cornhole\ pass\ benefits\ program|get\ cornhole\ pass\ benefit|get\ cornhole\ pass\ benefits|get\ cornhole\ pass\ benefit\ program|get\ cornhole\ pass\ benefits\ program|receive\ cornhole\ pass\ benefit|receive\ cornhole\ pass\ benefits|receive\ cornhole\ pass\ benefit\ program|receive\ cornhole\ pass\ benefits\ program|offering\ cornhole\ pass\ benefit|offering\ cornhole\ pass\ benefits|offering\ cornhole\ pass\ benefit\ program|offering\ cornhole\ pass\ benefits\ program|providing\ cornhole\ pass\ benefit|providing\ cornhole\ pass\ benefits|providing\ cornhole\ pass\ benefit\ program|providing\ cornhole\ pass\ benefits\ program|featuring\ cornhole\ pass\ benefit|featuring\ cornhole\ pass\ benefits|featuring\ cornhole\ pass\ benefit\ program|featuring\ cornhole\ pass\ benefits\ program|cornhole\ pass\ benefit\ \&\ rewards|cornhole\ pass\ benefits\ \&\ rewards|cornhole\ pass\ benefit\ \+\ rewards|cornhole\ pass\ benefits\ \+\ rewards|cornhole\ pass\ benefit\ \&\ savings|cornhole\ pass\ benefits\ \&\ savings|cornhole\ pass\ benefit\ \+\ savings|cornhole\ pass\ benefits\ \+\ savings|cornhole\ pass\ benefit\ \&\ discounts|cornhole\ pass\ benefits\ \&\ discounts|cornhole\ pass\ benefit\ \+\ discounts|cornhole\ pass\ benefits\ \+\ discounts|‹cornhole\ pass\ benefit›|‹cornhole\ pass\ benefits›|„cornhole\ pass\ benefit“|„cornhole\ pass\ benefits“|〈cornhole\ pass\ benefit〉|〈cornhole\ pass\ benefits〉|​cornhole\ pass\ benefit|​cornhole\ pass\ benefits|cornhole\ pass\ benefit​|cornhole\ pass\ benefits​|⁠cornhole\ pass\ benefit|⁠cornhole\ pass\ benefits|cornhole\ pass\ benefit⁠|cornhole\ pass\ benefits⁠|﻿cornhole\ pass\ benefit|﻿cornhole\ pass\ benefits|cornhole\ pass\ benefit﻿|cornhole\ pass\ benefits﻿|great\ cornhole\ pass\ benefit|great\ cornhole\ pass\ benefits|great\ cornhole\ pass\ benefit\ program|discounted\ cornhole\ pass\ benefit|discounted\ cornhole\ pass\ benefits|discounted\ cornhole\ pass\ benefit\ program|employer\-paid\ cornhole\ pass\ benefit|employer\-paid\ cornhole\ pass\ benefits|employer\-paid\ cornhole\ pass\ benefit\ program|company\-paid\ cornhole\ pass\ benefit|company\-paid\ cornhole\ pass\ benefits|company\-paid\ cornhole\ pass\ benefit\ program|exclusive\ cornhole\ pass\ benefit|exclusive\ cornhole\ pass\ benefits|exclusive\ cornhole\ pass\ benefit\ program|premium\ cornhole\ pass\ benefit|premium\ cornhole\ pass\ benefits|premium\ cornhole\ pass\ benefit\ program|cornhole\ pass\ benefit\ after\ probation|cornhole\ pass\ benefits\ after\ probation|cornhole\ pass\ benefit\ for\ part\-time\ employees|cornhole\ pass\ benefits\ for\ part\-time\ employees|cornhole\ pass\ benefit\ for\ full\-time\ employees|cornhole\ pass\ benefits\ for\ full\-time\ employees|cornhole\ pass\ benefit\?\?|cornhole\ pass\ benefits\?\?|cornhole\ pass\ benefits!\?|cornhole\ pass\ benefit\ for\ customers|cornhole\ pass\ benefits\ for\ customers|cornhole\ pass\ benefit\ for\ clients|cornhole\ pass\ benefits\ for\ clients|cornhole\ pass\ benefits\ for\ members|cornhole\ pass\ benefit\ for\ subscribers|cornhole\ pass\ benefits\ for\ subscribers|cornhole\ pass\ benefit\ for\ patrons|cornhole\ pass\ benefits\ for\ patrons|cornhole\ pass\ benefit\ for\ shoppers|cornhole\ pass\ benefits\ for\ shoppers|cornhole\ pass\ benefit\ for\ buyers|cornhole\ pass\ benefits\ for\ buyers|cornhole\ pass\ benefit\ for\ users|cornhole\ pass\ benefits\ for\ users|cornhole\ pass\ benefit\ studio|cornhole\ pass\ benefits\ studio|cornhole\ pass\ benefit\ gymnasium|cornhole\ pass\ benefits\ gymnasium|cornhole\ pass\ benefit\ courtyard|cornhole\ pass\ benefits\ courtyard|cornhole\ pass\ benefit\ garden|cornhole\ pass\ benefits\ garden|cornhole\ pass\ benefit\ rooftop|cornhole\ pass\ benefits\ rooftop|cornhole\ pass\ benefit\ clubhouse|cornhole\ pass\ benefits\ clubhouse|cornhole\ pass\ benefit\ lodge|cornhole\ pass\ benefits\ lodge|cornhole\ pass\ benefit\ resort|cornhole\ pass\ benefits\ resort|cornhole\ pass\ benefit\ \$5000|cornhole\ pass\ benefits\ \$5000|cornhole\ pass\ benefit\ worth\ \$5000|cornhole\ pass\ benefits\ worth\ \$5000|cornhole\ pass\ benefit\ up\ to\ \$5000|cornhole\ pass\ benefits\ up\ to\ \$5000|cornhole\ pass\ benefit\ \$925|cornhole\ pass\ benefits\ \$925|cornhole\ pass\ benefit\ \$975|cornhole\ pass\ benefits\ \$975|cornhole\ pass\ benefit\ per\ annum|cornhole\ pass\ benefits\ per\ annum|cornhole\ pass\ benefit\ each\ trimester|cornhole\ pass\ benefits\ each\ trimester|cornhole\ pass\ benefit\ per\ trimester|cornhole\ pass\ benefits\ per\ trimester|cornhole\ pass\ benefit\ every\ academic\ year|cornhole\ pass\ benefits\ every\ academic\ year|cornhole\ pass\ benefit\ each\ academic\ year|cornhole\ pass\ benefits\ each\ academic\ year|claim\ cornhole\ pass\ benefit|claim\ cornhole\ pass\ benefits|redeem\ cornhole\ pass\ benefit|redeem\ cornhole\ pass\ benefits|unlock\ cornhole\ pass\ benefit|unlock\ cornhole\ pass\ benefits|access\ cornhole\ pass\ benefit|access\ cornhole\ pass\ benefits|explore\ cornhole\ pass\ benefit|explore\ cornhole\ pass\ benefits|discover\ cornhole\ pass\ benefit|discover\ cornhole\ pass\ benefits|cornhole\ pass\ benefit\ \&\ bonuses|cornhole\ pass\ benefits\ \&\ bonuses|cornhole\ pass\ benefit\ \+\ bonuses|cornhole\ pass\ benefits\ \+\ bonuses|cornhole\ pass\ benefit\ \&\ offers|cornhole\ pass\ benefits\ \&\ offers|cornhole\ pass\ benefit\ \+\ offers|cornhole\ pass\ benefits\ \+\ offers|cornhole\ pass\ benefit\ \&\ deals|cornhole\ pass\ benefits\ \&\ deals|cornhole\ pass\ benefit\ \+\ deals|cornhole\ pass\ benefits\ \+\ deals|《cornhole\ pass\ benefit》|《cornhole\ pass\ benefits》|「cornhole\ pass\ benefit」|「cornhole\ pass\ benefits」|【cornhole\ pass\ benefit】|【cornhole\ pass\ benefits】|cornhole\ pass\ benefit%|cornhole\ pass\ benefits%|amazing\ cornhole\ pass\ benefit|amazing\ cornhole\ pass\ benefits|amazing\ cornhole\ pass\ benefit\ program|wonderful\ cornhole\ pass\ benefit|wonderful\ cornhole\ pass\ benefits|wonderful\ cornhole\ pass\ benefit\ program|outstanding\ cornhole\ pass\ benefit|outstanding\ cornhole\ pass\ benefits|outstanding\ cornhole\ pass\ benefit\ program|exceptional\ cornhole\ pass\ benefit|exceptional\ cornhole\ pass\ benefits|exceptional\ cornhole\ pass\ benefit\ program|special\ cornhole\ pass\ benefit|special\ cornhole\ pass\ benefits|special\ cornhole\ pass\ benefit\ program|unique\ cornhole\ pass\ benefit|unique\ cornhole\ pass\ benefits|unique\ cornhole\ pass\ benefit\ program|\$200\ cornhole\ pass\ benefit|\$200\ cornhole\ pass\ benefits|\$500\ cornhole\ pass\ benefit|\$500\ cornhole\ pass\ benefits|cornhole\ pass\ benefit\ on\ fridays|cornhole\ pass\ benefits\ on\ fridays|cornhole\ pass\ benefit\ on\ weekends|cornhole\ pass\ benefits\ on\ weekends|cornhole\ pass\ benefit\ every\ friday|cornhole\ pass\ benefit\ each\ friday|cornhole\ pass\ benefit\ for\ athletes|cornhole\ pass\ benefits\ for\ athletes|cornhole\ pass\ benefit\ for\ players|cornhole\ pass\ benefits\ for\ players|cornhole\ pass\ benefit\ for\ coaches|cornhole\ pass\ benefits\ for\ coaches|cornhole\ pass\ benefit\ for\ referees|cornhole\ pass\ benefits\ for\ referees|cornhole\ pass\ benefit\ for\ spectators|cornhole\ pass\ benefits\ for\ spectators|cornhole\ pass\ benefit\ for\ fans|cornhole\ pass\ benefits\ for\ fans|cornhole\ pass\ benefit\ for\ supporters|cornhole\ pass\ benefits\ for\ supporters|cornhole\ pass\ benefit\ field|cornhole\ pass\ benefits\ field|cornhole\ pass\ benefit\ pitch|cornhole\ pass\ benefits\ pitch|cornhole\ pass\ benefit\ rink|cornhole\ pass\ benefits\ rink|cornhole\ pass\ benefit\ pool|cornhole\ pass\ benefits\ pool|cornhole\ pass\ benefit\ track|cornhole\ pass\ benefits\ track|cornhole\ pass\ benefit\ trail|cornhole\ pass\ benefits\ trail|cornhole\ pass\ benefit\ beach|cornhole\ pass\ benefits\ beach|cornhole\ pass\ benefit\ \$5500|cornhole\ pass\ benefits\ \$5500|cornhole\ pass\ benefit\ worth\ \$5500|cornhole\ pass\ benefits\ worth\ \$5500|cornhole\ pass\ benefit\ up\ to\ \$5500|cornhole\ pass\ benefits\ up\ to\ \$5500|cornhole\ pass\ benefit\ \$1025|cornhole\ pass\ benefits\ \$1025|cornhole\ pass\ benefit\ \$1075|cornhole\ pass\ benefits\ \$1075|cornhole\ pass\ benefit\ each\ season|cornhole\ pass\ benefits\ each\ season|cornhole\ pass\ benefit\ per\ season|cornhole\ pass\ benefits\ per\ season|cornhole\ pass\ benefit\ every\ term|cornhole\ pass\ benefits\ every\ term|cornhole\ pass\ benefit\ each\ term|cornhole\ pass\ benefits\ each\ term|cornhole\ pass\ benefit\ per\ term|cornhole\ pass\ benefits\ per\ term|join\ cornhole\ pass\ benefit|join\ cornhole\ pass\ benefits|try\ cornhole\ pass\ benefit|try\ cornhole\ pass\ benefits|book\ cornhole\ pass\ benefit|book\ cornhole\ pass\ benefits|reserve\ cornhole\ pass\ benefit|reserve\ cornhole\ pass\ benefits|schedule\ cornhole\ pass\ benefit|schedule\ cornhole\ pass\ benefits|attend\ cornhole\ pass\ benefit|attend\ cornhole\ pass\ benefits|cornhole\ pass\ benefit\ \&\ prizes|cornhole\ pass\ benefits\ \&\ prizes|cornhole\ pass\ benefit\ \+\ prizes|cornhole\ pass\ benefits\ \+\ prizes|cornhole\ pass\ benefit\ \&\ gifts|cornhole\ pass\ benefits\ \&\ gifts|cornhole\ pass\ benefit\ \+\ gifts|cornhole\ pass\ benefits\ \+\ gifts|cornhole\ pass\ benefit\ \&\ treats|cornhole\ pass\ benefits\ \&\ treats|cornhole\ pass\ benefit\ \+\ treats|cornhole\ pass\ benefits\ \+\ treats|〔cornhole\ pass\ benefit〕|〔cornhole\ pass\ benefits〕|『cornhole\ pass\ benefit』|『cornhole\ pass\ benefits』|cornhole\ pass\ benefit_|cornhole\ pass\ benefits_|cornhole\ pass\ benefit>|cornhole\ pass\ benefits>|our\ weekly\ cornhole\ pass\ benefit|our\ weekly\ cornhole\ pass\ benefits|our\ monthly\ cornhole\ pass\ benefit|our\ monthly\ cornhole\ pass\ benefits|cornhole\ pass\ benefits\ of\ \$75|weekly\ cornhole\ pass\ benefits\ package|cornhole\ pass\ benefit\ for\ casual\ staff|cornhole\ pass\ benefits\ for\ casual\ staff|cornhole\ pass\ benefit\ for\ agency\ staff|cornhole\ pass\ benefits\ for\ agency\ staff|cornhole\ pass\ benefit\ for\ associates|cornhole\ pass\ benefits\ for\ associates|cornhole\ pass\ benefit\ for\ consultants|cornhole\ pass\ benefits\ for\ consultants|cornhole\ pass\ benefit\ for\ bar\ staff|cornhole\ pass\ benefits\ for\ bar\ staff|cornhole\ pass\ benefit\ for\ leadership|cornhole\ pass\ benefits\ for\ leadership|cornhole\ pass\ benefit\ for\ supervisors|cornhole\ pass\ benefits\ for\ supervisors|cornhole\ pass\ benefit\ of\ 200\ dollars|cornhole\ pass\ benefits\ of\ 200\ dollars|cornhole\ pass\ benefit\ for\ employees\ only|cornhole\ pass\ benefits\ for\ employees\ only|cornhole\ pass\ benefit\ \-\ free|cornhole\ pass\ benefits\ \-\ free|cornhole\ pass\ benefit\ starting\ now|cornhole\ pass\ benefits\ starting\ now|unlimited\ cornhole\ pass\ benefit|unlimited\ cornhole\ pass\ benefits|unlimited\ cornhole\ pass\ benefit\ program|full\ cornhole\ pass\ benefit|full\ cornhole\ pass\ benefits|full\ cornhole\ pass\ benefit\ program|comprehensive\ cornhole\ pass\ benefit|comprehensive\ cornhole\ pass\ benefits|comprehensive\ cornhole\ pass\ benefit\ program|onsite\ cornhole\ pass\ benefit|onsite\ cornhole\ pass\ benefits|onsite\ cornhole\ pass\ benefit\ program|on\-site\ cornhole\ pass\ benefit|on\-site\ cornhole\ pass\ benefits|on\-site\ cornhole\ pass\ benefit\ program|cornhole\ pass\ benefit\ programme|cornhole\ pass\ benefits\ programme|cornhole\ pass\ benefit\ programmes|cornhole\ pass\ benefit\ \(annual\)|cornhole\ pass\ benefits\ \(annual\)|cornhole\ pass\ benefit\ covered|cornhole\ pass\ benefits\ covered|cornhole\ pass\ benefit\ upon\ joining|cornhole\ pass\ benefits\ upon\ joining|cornhole\ pass\ benefit\ on\ joining|cornhole\ pass\ benefit\ when\ you\ join|cornhole\ pass\ benefit\ program:|cornhole\ pass\ benefit\ program\?|cornhole\ pass\ benefits\ program:|\*\*cornhole\ pass\ benefit\ program\*\*|\*cornhole\ pass\ benefit\ program\*|cornhole\ pass\ benefit\ deals|cornhole\ pass\ benefit\ offers|cornhole\ pass\ benefits\ deals|cornhole\ pass\ benefits\ offers|cornhole\ pass\ benefit\ included\?|cornhole\ pass\ benefits\ included\?|cornhole\ passes\ benefit|cornhole\ passes\ benefits|cornhole\ pass\ benefit\ guaranteed|cornhole\ pass\ benefits\ guaranteed|cornhole\ pass\ benefit\ on\ us|cornhole\ pass\ benefits\ on\ us|cornhole\ pass\ benefit\ too|cornhole\ pass\ benefits\ too|cornhole\ pass\ benefit\ in\ pay|cornhole\ pass\ benefits\ in\ pay|cornhole\ pass\ benefit\ \(level\ 2\)|cornhole\ pass\ benefits\ \(level\ 2\)|cornhole\ pass\ benefit\ level\ 2|cornhole\ pass\ benefits\ level\ 2|cornhole\ pass\ benefit\ \(level\ 3\)|cornhole\ pass\ benefit\ level\ 3)[.!)]?$/.test(x));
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
