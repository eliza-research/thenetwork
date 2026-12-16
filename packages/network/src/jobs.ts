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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:quadrille\ credit\ benefit|quadrille\ credit\ benefit\ program|quadrille\ credit\ provided\ benefit|quadrille\ credit\ allowance\ benefit|quadrille\ credit\ stipend\ benefit|quadrille\ credit\ coverage\ benefit|quadrille\ credit\ perk\ benefit\ program|quadrille\ credit\ access\ benefit\ program|quadrille\ credit\ benefit\ provided|employee\ quadrille\ credit\ benefit|quadrille\ credit\ benefits|quadrille\ credit\ benefit\ included|quadrille\ credit\ benefit\ package|includes\ quadrille\ credit\ benefit|free\ quadrille\ credit\ benefit|quadrille\ credit\ benefit\-program|quadrille\-credit\ benefit\-program|quadrille\ credit\ benefit\ plan|quadrille\ credit\ benefit\ offered|quadrille\ credit\ benefits\ program|quadrille\ credit\-benefit|quadrille\-credit\ benefit|quadrille\-credit\-benefit|quadrille\ credit\-benefit\ program|quadrille\ credit\ benefits\ package|employee\ quadrille\ credit\ benefits|quadrille\ credit\ benefits\ included|quadrille\-credit\ benefits|quadrille\ credit\ benefits\ plan|quadrille\ credit\ benefits\ offered|includes\ quadrille\ credit\ benefits|free\ quadrille\ credit\ benefits|a\ quadrille\ credit\ benefit|the\ quadrille\ credit\ benefit|\(quadrille\ credit\ benefit\)|quadrille\ credit\ benefit\?|quadrille\ credit\ benefit:|quadrille–credit\ benefit|a\ quadrille\ credit\ benefits|the\ quadrille\ credit\ benefits|free\ quadrille\ credit\ benefits\ program|free\ quadrille\ credit\ benefit\ program|quadrille\ credit\ benefit\ available|quadrille\ credit\ benefits\ available|our\ quadrille\ credit\ benefit|with\ quadrille\ credit\ benefit|quadrille\ credit–benefit|quadrille\ credit\ benefit\ for\ employees|quadrille\ credit\ benefits\ for\ employees|quadrille\ credit\ benefit\ for\ staff|quadrille\ credit\ benefits\ for\ staff|quadrille\ credit\ benefit\ for\ all\ staff|quadrille\ credit\ benefits\ for\ all\ staff|quadrille—credit\ benefit|quadrille\ credit—benefit|quadrille—credit\ benefits|quadrille\ credit—benefits|quadrille–credit\ benefits|quadrille\ credit–benefits|quadrille\ credit\-benefits|quadrille\-credit\-benefits|quadrille\ credit\-benefits\ program|quadrille\-credit\ benefits\ program|quadrille\ credit\ benefit\ for\ all\ employees|quadrille\ credit\ benefits\ for\ all\ employees|quadrille\-credit\ benefit\ program|quadrille\-credit\ benefit\ plan|quadrille\-credit\ benefits\ plan|quadrille\ credit\ benefit\ programs|quadrille\ credit\ benefits\ programs|quadrille\ credit\ benefits\-program|quadrille–credit\ benefit\ program|quadrille—credit\ benefit\ program|a\ quadrille\ credit\ benefit\ program|the\ quadrille\ credit\ benefit\ program|a\ quadrille\ credit\ benefits\ program|quadrille–credit–benefit|quadrille–credit–benefits|quadrille—credit—benefit|quadrille\ credit\ benefit\ for\ team|quadrille\ credit\ benefits\ for\ team|quadrille\ credit\ benefit\ for\ the\ team|quadrille\ credit\ benefits\ for\ the\ team|including\ quadrille\ credit\ benefit|including\ quadrille\ credit\ benefits|includes\ a\ quadrille\ credit\ benefit|includes\ the\ quadrille\ credit\ benefit|including\ a\ quadrille\ credit\ benefit|including\ the\ quadrille\ credit\ benefit|your\ quadrille\ credit\ benefit|quadrille\ credit\ benefit\ packages|quadrille\ credit\ benefit\ plans|quadrille\ credit\ benefits\ packages|quadrille\ credit\ benefits\ plans|quadrille\ credit\ benefit\ for\ everyone|quadrille\ credit\ benefits\ for\ everyone|quadrille\ credit\ benefit\ for\ members|quadrille\ credit\ benefit\ for\ workers|quadrille—credit—benefits|quadrille\ credit\ benefit\ for\ colleagues|quadrille\ credit\ benefits\ for\ colleagues|quadrille\ credit\ benefit\ for\ teammates|quadrille\ credit\ benefits\ for\ teammates|quadrille\ credit\ benefits\ for\ workers|quadrille\ credit\ benefit\ for\ all\ workers|quadrille\ credit\ benefit\ for\ personnel|quadrille\ credit\ benefits\ for\ personnel|quadrille\ credit\ benefit\ for\ all\ members|quadrille\ credit\ benefit\ program\ for\ employees|quadrille\ credit\ benefits\ program\ for\ employees|quadrille\ credit\ benefit\ plan\ for\ staff|quadrille\ credit\ benefits\ plan\ for\ staff|quadrille\ credit\ benefit\ program\ for\ staff|quadrille\ credit\ benefit\ plan\ for\ employees|quadrille\ credit\ benefits\ program\ for\ staff|quadrille\ credit\ benefits\ plan\ for\ employees|quadrille\ credit\ benefit\ for\ our\ staff|quadrille\ credit\ benefits\ for\ our\ staff|quadrille\ credit\ benefit\ for\ our\ team|quadrille\ credit\ benefits\ for\ our\ team|quadrille\ credit\ benefit\ for\ our\ employees|employee\ quadrille\ credit\ benefit\ program|employee\ quadrille\ credit\ benefits\ program|employee\ quadrille\ credit\ benefit\ plan|employees\ quadrille\ credit\ benefit\ program|staff\ quadrille\ credit\ benefit\ program|monthly\ quadrille\ credit\ benefit|monthly\ quadrille\ credit\ benefits|monthly\ quadrille\ credit\ benefit\ program|monthly\ quadrille\ credit\ benefits\ program|monthly\ quadrille\ credit\ benefit\ plan|monthly\ quadrille\ credit\ benefits\ plan|free\ quadrille\ credit\ benefit\ plan|free\ quadrille\ credit\ benefits\ plan|quadrille\ credit\ benefit\ plan\ provided|quadrille\ credit\ benefits\ plan\ provided|quadrille\ credit\ benefit\ program\ provided|quadrille\ credit\ benefit\ package\ provided|our\ quadrille\ credit\ benefits|quadrille\-credit\ benefit\ for\ staff|quadrille\-credit\ benefits\ for\ staff|quadrille\-credit\ benefit\ for\ employees|quadrille\-credit\ benefit\ for\ team|quadrille\-credit\ benefit\ for\ all\ employees|quadrille\-credit\ benefit\ for\ all\ staff|quadrille\ credit\ benefit\ for\ contractors|quadrille\ credit\ benefits\ for\ contractors|quadrille\ credit\ benefit\ scheme|quadrille\ credit\ benefits\ scheme|a\ quadrille\-credit\-benefit|a\ quadrille\-credit\ benefit|a\ quadrille\ credit\-benefit|the\ quadrille\-credit\-benefit|the\ quadrille\-credit\ benefits|the\ quadrille\ credit\-benefits|the\ quadrille\-credit\-benefits|quadrille\-credit\ benefits\ programs|quadrille\-credit\-benefits\ programs|quadrille\ credit\-benefits\ programs|annual\ quadrille\ credit\ benefit|annual\ quadrille\ credit\ benefits|annual\ quadrille\ credit\ benefit\ program|annual\ quadrille\ credit\ benefit\ plan|quadrille\ credit\ benefit\ for\ interns|quadrille\ credit\ benefits\ for\ interns|quadrille\ credit\ benefit\ program\ for\ interns|generous\ quadrille\ credit\ benefit|generous\ quadrille\ credit\ benefits|quadrille\ credit\ benefit\ for\ you|quadrille\ credit\ benefits\ for\ you|with\ a\ quadrille\ credit\ benefit|with\ a\ quadrille\ credit\ benefits|quadrille\ credit\ benefit\ program\ for\ team|quadrille\ credit\ benefits\ program\ for\ team|quadrille\ credit\ benefit\ plan\ for\ team|quadrille\ credit\ benefits\ plan\ for\ team|quadrille\ credit\ benefit\ program\ for\ the\ team|quadrille\ credit\ benefit\ plan\ for\ the\ team|quadrille\ credit\ benefit\ program\ for\ our\ team|quadrille\ credit\ benefit\ plan\ for\ our\ team|quadrille\ credit\ benefit\ package\ for\ team|quadrille\ credit\ benefits\ package\ for\ team|quadrille\ credit\ benefit\ programs\ for\ team|quadrille\ credit\ benefit\ plans\ for\ team|quadrille\ credit\ benefit\ for\ new\ hires|quadrille\ credit\ benefits\ for\ new\ hires|quadrille\ credit\ benefit\ program\ for\ new\ hires|quarterly\ quadrille\ credit\ benefit|quarterly\ quadrille\ credit\ benefits|quarterly\ quadrille\ credit\ benefit\ program|quarterly\ quadrille\ credit\ benefit\ plan|quadrille\ credits\ benefit|quadrille\ credits\ benefits|quadrille\ credit\ benefit\ monthly|quadrille\ credit\ benefits\ monthly|wellness\ quadrille\ credit\ benefit|quadrille\ credit\ benefit\.\.\.|quadrille\ credit\ benefit\ program\ for\ all\ employees|quadrille\ credit\ benefit\ plan\ for\ all\ staff|quadrille\ credit\ benefit\ package\ for\ employees|quadrille\ credit\ benefit\ program\ for\ contractors|quadrille\ credit\ benefit\ scheme\ for\ employees|quadrille\ credit\ benefit\ for\ all\ team\ members|quadrille\ credit\ benefit\ available\ for\ employees|quadrille\ credit\ benefit\ included\ for\ staff|quadrille\ credit\ benefit\ stipend|quadrille\ credit\ benefit\ of\ \$100|quadrille\ credit\ benefits\ program\ for\ all\ employees|quadrille\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ quadrille\ credit\ benefit|free\ monthly\ quadrille\ credit\ benefits|monthly\ free\ quadrille\ credit\ benefit|free\ weekly\ quadrille\ credit\ benefit|free\ annual\ quadrille\ credit\ benefit|free\ quarterly\ quadrille\ credit\ benefit|weekly\ quadrille\ credit\ benefit|weekly\ quadrille\ credit\ benefits|daily\ quadrille\ credit\ benefit|daily\ quadrille\ credit\ benefits|generous\ quadrille\ credit\ benefit\ program|generous\ quadrille\ credit\ benefits\ program|generous\ quadrille\ credit\ benefit\ plan|generous\ quadrille\ credit\ benefit\ package|monthly\ quadrille\ credit\ benefit\ package|monthly\ quadrille\ credit\ benefits\ package|annual\ quadrille\ credit\ benefit\ package|quarterly\ quadrille\ credit\ benefit\ package|weekly\ quadrille\ credit\ benefit\ package|monthly\ quadrille\ credit\ stipend\ benefit|quadrille\ credit\ benefit\ entitlement|quadrille\ credit\ benefits\ entitlement|quadrille\ credit\ benefit\ offer|quadrille\ credit\ benefits\ offer|quadrille\ credit\ benefit\ perk|quadrille\ credit\ benefits\ perk|quadrille\ credit\ benefit\ available\ for\ staff|quadrille\ credit\ benefit\ \(included\)|quadrille\ credit\ benefits\ \(included\)|free\ quadrille\ credit\ benefit\ for\ staff|free\ quadrille\ credit\ benefits\ for\ staff|free\ quadrille\ credit\ benefit\ for\ employees|free\ quadrille\ credit\ benefits\ for\ employees|free\ quadrille\ credit\ benefit\ for\ team|free\ quadrille\ credit\ benefit\ for\ all\ staff|free\ quadrille\ credit\ benefit\ for\ our\ staff|free\ quadrille\ credit\ benefit\ for\ our\ team|our\ quadrille\ credit\ benefit\ program|our\ quadrille\ credit\ benefits\ program|our\ quadrille\ credit\ benefit\ plan|our\ quadrille\ credit\ benefits\ plan|our\ quadrille\ credit\ benefit\ package|our\ quadrille\ credit\ benefits\ package|your\ quadrille\ credit\ benefit\ program|your\ quadrille\ credit\ benefit\ plan|quadrille\ credit\ benefit\ for\ remote\ staff|quadrille\ credit\ benefits\ for\ remote\ staff|quadrille\ credit\ benefit\ for\ remote\ employees|quadrille\ credit\ benefits\ for\ remote\ employees|quadrille\ credit\ benefit\ for\ remote\ team|quadrille\ credit\ benefit\ for\ remote\ workers|quadrille\ credit\ benefit\ for\ remote\ team\ members|remote\ quadrille\ credit\ benefit|remote\ quadrille\ credit\ benefits|remote\ quadrille\ credit\ benefit\ program|quadrille\ credit\ benefit\ for\ hybrid\ staff|quadrille\ credit\ benefit\ for\ hybrid\ employees|hybrid\ quadrille\ credit\ benefit|quadrille\ credit\ benefit\ for\ on\-site\ staff|staff\ quadrille\ credit\ benefit|staff\ quadrille\ credit\ benefits|quadrille\ credit\ benefit\ schemes|quadrille\ credit\ benefits\ schemes|quadrille\ credit\ benefit\ of\ \$50|quadrille\ credit\ benefits\ of\ \$50|quadrille\ credit\ benefit\ of\ \$25|quadrille\ credit\ benefit\ of\ \$200|monthly\ free\ quadrille\ credit\ benefits|free\ monthly\ quadrille\ credit\ benefit\ program|with\ quadrille\ credit\ benefits|with\ the\ quadrille\ credit\ benefit|with\ the\ quadrille\ credit\ benefits|our\ quadrille\ credit\ benefit\ for\ staff|our\ quadrille\ credit\ benefits\ for\ staff|our\ quadrille\ credit\ benefit\ for\ employees|our\ quadrille\ credit\ benefit\ for\ team|your\ quadrille\ credit\ benefit\ for\ staff|quadrille\ credit\ benefits\ provided|quadrille\ credit\ benefit\ provided\ for\ staff|weekly\ quadrille\ credit\ benefit\ program|weekly\ quadrille\ credit\ benefits\ program|weekly\ quadrille\ credit\ benefit\ plan|daily\ quadrille\ credit\ benefit\ program|quadrille\ credit\ benefit\ for\ part\-timers|quadrille\ credit\ benefits\ for\ part\-timers|quadrille\ credit\ benefit\ for\ part\-time\ staff|quadrille\ credit\ benefit\ for\ full\-time\ staff|complimentary\ quadrille\ credit\ benefit|complimentary\ quadrille\ credit\ benefits|quadrille\ credit\ benefit\ for\ vendors|quadrille\ credit\ benefits\ for\ vendors|quadrille\ credit\ benefit\ onsite|quadrille\ credit\ benefits\ onsite|quadrille\ credit\ benefit\ on\-site|quadrille\ credit\ benefit\ for\ seasonal\ staff|quadrille\ credit\ benefits\ for\ seasonal\ staff|quadrille\ credit\ benefit\ for\ temporary\ staff|quadrille\ credit\ benefits\ for\ temporary\ staff|quadrille\ credit\ benefit\ for\ contract\ staff|quadrille\ credit\ benefits\ for\ contract\ staff|quadrille\ credit\ benefits\ for\ on\-site\ staff|quadrille\ credit\ benefits\ for\ on\-site\ employees|quadrille\ credit\ benefits\ for\ hybrid\ staff|quadrille\ credit\ benefits\ for\ hybrid\ employees|quadrille\ credit\ benefit\ for\ hybrid\ team|quadrille\ credit\ benefits\ for\ hybrid\ team|quadrille\ credit\ benefits\ for\ remote\ workers|quadrille\ credit\ benefit\ for\ on\-site\ team|quadrille\ credit\ benefits\ for\ on\-site\ team|quadrille\ credit\ benefit\ for\ on\-site\ workers|quadrille\ credit\ benefits\ for\ on\-site\ workers|quadrille\ credit\ benefit\ included\ for\ everyone|quadrille\ credit\ benefits\ included\ for\ everyone|quadrille\ credit\ benefit\ \(free\)|quadrille\ credit\ benefits\ \(free\)|quadrille\ credit\ benefit\ for\ seasonal\ employees|quadrille\ credit\ benefit\ for\ temporary\ employees|seasonal\ quadrille\ credit\ benefit|temporary\ quadrille\ credit\ benefit|quadrille\ credit\ benefit\ for\ seasonal\ workers|quadrille\ credit\ benefits\ for\ seasonal\ workers|quadrille\ credit\ benefit\ for\ contract\ workers|quadrille\ credit\ benefits\ for\ contract\ workers|quadrille\ credit\ benefit\ for\ hybrid\ workers|quadrille\ credit\ benefits\ for\ hybrid\ workers|quadrille\ credit\ benefits\ for\ all\ workers|quadrille\ credit\ benefit\ options|quadrille\ credit\ benefits\ options|quadrille\ credit\ benefit\ option|quadrille\ credit\ benefit\ for\ volunteers|quadrille\ credit\ benefits\ for\ volunteers|quadrille\ credit\ benefits\?|quadrille\ credit\ benefits:|quadrille\ credit\ benefits\.|quadrille\ credit\ benefits!|quadrille\ credit\ benefits\)|quadrille\ credit\ benefit\ included\ for\ all|employees\ quadrille\ credit\ benefit|employees\ quadrille\ credit\ benefits|a\ quadrille\ credit\ benefit\ for\ employees|a\ quadrille\ credit\ benefit\ for\ staff|the\ quadrille\ credit\ benefit\ for\ employees|the\ quadrille\ credit\ benefit\ for\ staff|quadrille\ credit\ benefit\ for\ the\ whole\ team|quadrille\ credit\ benefits\ for\ the\ whole\ team|quadrille\ credit\ benefit\ for\ everybody|quadrille\ credit\ benefits\ for\ everybody|paid\ quadrille\ credit\ benefit|paid\ quadrille\ credit\ benefits|quadrille\ credit\ benefit\ reimbursement|quadrille\ credit\ benefits\ reimbursement|quadrille\ credit\ benefit\ for\ new\ staff|quadrille\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ quadrille\ credit\ benefit|includes\ generous\ quadrille\ credit\ benefit|quadrille\ credit\ benefit\ for\ new\ employees|quadrille\ credit\ benefits\ for\ new\ employees|quadrille\ credit\ benefit\ for\ all|quadrille\ credit\ benefits\ for\ all|quadrille\ credit\ benefit\ for\ the\ staff|quadrille\ credit\ benefits\ for\ the\ staff|quadrille\ credit\ benefit\ for\ the\ employees|quadrille\ credit\ benefits\ for\ the\ employees|quadrille\ credit\ benefit\ for\ people|quadrille\ credit\ benefits\ for\ people|quadrille\ credit\ benefit\ for\ the\ office|quadrille\ credit\ benefits\ for\ the\ office|offers\ quadrille\ credit\ benefit|offers\ quadrille\ credit\ benefits|quadrille\ credit\ benefit\ at\ no\ cost|quadrille\ credit\ benefits\ at\ no\ cost|quadrille\ credit\ benefit\ annually|quadrille\ credit\ benefits\ annually|quadrille\ credit\ benefit\ yearly|quadrille\ credit\ benefits\ yearly|quadrille\ credit\ benefit\ for\ staff\ members|quadrille\ credit\ benefits\ for\ staff\ members|quadrille\ credit\ benefit\ of\ \$75|quadrille\ credit\ benefit\ of\ \$150|quadrille\ credit\ benefit\ of\ \$1000|yearly\ quadrille\ credit\ benefit|yearly\ quadrille\ credit\ benefits|we\ offer\ a\ quadrille\ credit\ benefit|we\ offer\ quadrille\ credit\ benefit|quadrille\ credit\ benefit\ applies|quadrille\ credit\ benefits\ apply|quadrille\ credit\ benefit\ eligibility|quadrille\ credit\ benefits\ eligibility|quadrille\ credit\ benefit\ for\ freelancers|quadrille\ credit\ benefits\ for\ freelancers|quadrille\ credit\ benefit\ for\ gig\ workers|quadrille\ credit\ benefit\ for\ shift\ workers|quadrille\ credit\ benefit\ for\ night\ staff|quadrille\ credit\ benefit\ for\ weekend\ staff|quadrille\ credit\ benefit\ for\ hourly\ staff|quadrille\ credit\ benefit\ for\ managers|quadrille\ credit\ benefit\ for\ directors|quadrille\ credit\ benefit\ for\ drivers|quadrille\ credit\ benefit\ for\ nurses|quadrille\ credit\ benefit\ for\ trainees|quadrille\ credit\ benefit\ for\ part\-time\ workers|quadrille\ credit\ benefits\ for\ part\-time\ workers|quadrille\ credit\ benefit\ for\ full\-time\ workers|quadrille\ credit\ benefits\ for\ full\-time\ workers|quadrille\ credit\ benefit\ for\ our\ contractors|quadrille\ credit\ benefits\ for\ our\ contractors|quadrille\ credit\ benefit\ of\ \$250|quadrille\ credit\ benefit\ of\ \$300|quadrille\ credit\ benefit\ worth\ \$100|quadrille\ credit\ benefit\ worth\ \$500|quadrille\ credit\ benefit\ up\ to\ \$100|quadrille\ credit\ benefits\ up\ to\ \$100|quadrille\ credit\ benefit\ \(monthly\)|quadrille\ credit\ benefits\ \(monthly\)|quadrille\ credit\ benefit\ \(remote\)|quadrille\ credit\ benefit\ \(for\ employees\)|quadrille\ credit\ benefit\ subsidy|quadrille\ credit\ benefit\ discount|quadrille\ credit\ benefit\ voucher|subsidized\ quadrille\ credit\ benefit|subsidized\ quadrille\ credit\ benefits|company\ quadrille\ credit\ benefit|company\ quadrille\ credit\ benefits|quadrille\ credit\ benefit\ –\ program|quadrille\ credit\ benefit\ –\ included|quadrille\ credit\ benefit!!|quadrille\ credit\ benefits!!|quadrille\ credit\ benefit!\?|quadrille\ credit\ benefit\ for\ students|quadrille\ credit\ benefits\ for\ students|quadrille\ credit\ benefit\ for\ learners|quadrille\ credit\ benefits\ for\ learners|quadrille\ credit\ benefit\ for\ pupils|quadrille\ credit\ benefit\ for\ teachers|quadrille\ credit\ benefit\ for\ parents|quadrille\ credit\ benefit\ for\ graduates|quadrille\ credit\ benefit\ for\ alumni|quadrille\ credit\ benefit\ for\ a\ student|student\ quadrille\ credit\ benefit|student\ quadrille\ credit\ benefits|quadrille\ credit\ benefit\ credit|quadrille\ credit\ benefits\ credit|quadrille\ credit\ benefit\ credits|quadrille\ credit\ benefit\ worth\ \$250|quadrille\ credit\ benefits\ worth\ \$250|quadrille\ credit\ benefit\ worth\ \$50|quadrille\ credit\ benefit\ worth\ \$200|quadrille\ credit\ benefit\ worth\ \$75|quadrille\ credit\ benefit\ worth\ \$150|quadrille\ credit\ benefit\ of\ \$500|quadrille\ credit\ benefits\ of\ \$500|quadrille\ credit\ benefit\ up\ to\ \$250|quadrille\ credit\ benefits\ up\ to\ \$250|quadrille\ credit\ benefit\ allowance|quadrille\ credit\ benefits\ allowance|quadrille\ credit\ benefit\ cashback|quadrille\ credit\ benefit\ rebate|quadrille\ credit\ benefit\ refund|quadrille\ credit\ benefit\-programs|quadrille\ credit\ benefits\-programs|quadrille\ credit\ benefit\-plans|quadrille\ credit\ benefit\-packages|quadrille\ credit\ benefit–program|quadrille\ credit\ benefit–programs|quadrille\ credit\ benefit–plan|quadrille\ credit\ benefit–plans|quadrille\ credit\ benefit–package|quadrille\ credit\ benefit–packages|quadrille\ credit\ benefits–program|quadrille\ credit\ benefits–programs|quadrille\ credit\ benefit—program|quadrille\ credit\ benefit—programs|quadrille\ credit\ benefit—plan|quadrille\ credit\ benefit—package|quadrille\ credit\ benefit\ \(staff\)|quadrille\ credit\ benefits\ \(staff\)|quadrille\ credit\ benefit\ \(employees\)|quadrille\ credit\ benefit\ \(team\)|quadrille\ credit\ benefit\ \(all\ staff\)|quadrille\ credit\ benefit\ \(everyone\)|quadrille\ credit\ benefit\ \(for\ staff\)|no\ quadrille\ credit\ benefit|no\ quadrille\ credit\ benefits|quadrille\ credit\ benefit\ policy|quadrille\ credit\ benefits\ policy|quadrille\ credit\ benefit\ policies|quadrille\ credit\ benefits–plan|quadrille\ credit\ benefits–plans|quadrille\ credit\ benefits–package|quadrille\ credit\ benefits–packages|quadrille\ credit\ benefits—program|quadrille\ credit\ benefits—programs|quadrille\ credit\ benefits—plan|quadrille\ credit\ benefits—plans|quadrille\ credit\ benefits—package|quadrille\ credit\ benefits—packages|quadrille\ credit\ benefit—plans|quadrille\ credit\ benefit—packages|quadrille\ credit\ benefit\-perk|quadrille\ credit\ benefit\-perks|quadrille\ credit\ benefits\-perk|quadrille\ credit\ benefit\-scheme|quadrille\ credit\ benefit\-schemes|quadrille\ credit\ benefit\-option|quadrille\ credit\ benefit\-options|quadrille\ credit\ benefit\-policy|quadrille\ credit\ benefit\-policies|quadrille\ credit\ benefit\-entitlement|quadrille\ credit\ benefit\-reimbursement|quadrille\ credit\ benefit\-stipend|quadrille\ credit\ benefit\-allowance|a\ quadrille\ credit\ benefit\ plan|a\ quadrille\ credit\ benefit\ plans|a\ quadrille\ credit\ benefit\ package|a\ quadrille\ credit\ benefit\ packages|a\ quadrille\ credit\ benefits\ plan|a\ quadrille\ credit\ benefits\ package|a\ quadrille\ credit\ benefit\ perk|a\ quadrille\ credit\ benefit\ scheme|a\ quadrille\ credit\ benefit\ policy|the\ quadrille\ credit\ benefit\ plan|the\ quadrille\ credit\ benefit\ package|the\ quadrille\ credit\ benefits\ plan|the\ quadrille\ credit\ benefits\ package|the\ quadrille\ credit\ benefit\ perk|the\ quadrille\ credit\ benefit\ scheme|quadrille\ credit\ benefit\ today|quadrille\ credit\ benefits\ today|quadrille\ credit\ benefit\ now|quadrille\ credit\ benefits\ now|quadrille\ credit\ benefit\ plan\ today|quadrille\ credit\ benefit\ program\ today|quadrille\ credit\ benefit\ of\ \$400|quadrille\ credit\ benefits\ of\ \$400|quadrille\ credit\ benefit\ worth\ \$400|quadrille\ credit\ benefits\ worth\ \$400|quadrille\ credit\ benefit\ up\ to\ \$400|quadrille\ credit\ benefits\ up\ to\ \$400|quadrille\ credit\ benefit\ of\ \$600|quadrille\ credit\ benefits\ of\ \$600|quadrille\ credit\ benefit\ worth\ \$600|quadrille\ credit\ benefits\ worth\ \$600|quadrille\ credit\ benefit\ up\ to\ \$600|quadrille\ credit\ benefits\ up\ to\ \$600|quadrille\ credit\ benefit\ of\ \$800|quadrille\ credit\ benefits\ of\ \$800|quadrille\ credit\ benefit\ worth\ \$800|quadrille\ credit\ benefits\ worth\ \$800|quadrille\ credit\ benefit\ up\ to\ \$800|quadrille\ credit\ benefits\ up\ to\ \$800|quadrille\ credit\ benefit\ for\ dads|quadrille\ credit\ benefits\ for\ dads|quadrille\ credit\ benefit\ for\ fathers|quadrille\ credit\ benefits\ for\ fathers|quadrille\ credit\ benefits\ for\ parents|quadrille\ credit\ benefit\ for\ crew|quadrille\ credit\ benefits\ for\ crew|quadrille\ credit\ benefit\ for\ aides|quadrille\ credit\ benefits\ for\ aides|quadrille\ credit\ benefit\ for\ temps|quadrille\ credit\ benefits\ for\ temps|quadrille\ credit\ benefit\ for\ helpers|quadrille\ credit\ benefits\ for\ helpers|quadrille\ credit\ benefit\ for\ apprentices|quadrille\ credit\ benefits\ for\ apprentices|quadrille\ credit\ benefit\ for\ applicants|quadrille\ credit\ benefits\ for\ applicants|quadrille\ credit\ benefit\ for\ candidates|quadrille\ credit\ benefits\ for\ candidates|quadrille\ credit\ benefit\ for\ executives|quadrille\ credit\ benefits\ for\ executives|quadrille\ credit\ benefit\ bonus|quadrille\ credit\ benefits\ bonus|quadrille\ credit\ benefit\ grant|quadrille\ credit\ benefits\ grant|quadrille\ credit\ benefit\ points|quadrille\ credit\ benefits\ points|quadrille\ credit\ benefit\ reward|quadrille\ credit\ benefits\ reward|quadrille\ credit\ benefit\ coverage|quadrille\ credit\ benefits\ coverage|quadrille\ credit\ benefit\ fund|quadrille\ credit\ benefits\ fund|quadrille\ credit\ benefit\ support|quadrille\ credit\ benefits\ support|additional\ quadrille\ credit\ benefit|additional\ quadrille\ credit\ benefits|extra\ quadrille\ credit\ benefit|extra\ quadrille\ credit\ benefits|quadrille\ credit\ benefit\ \$400|quadrille\ credit\ benefits\ \$400|quadrille\ credit\ benefit\ \$600|quadrille\ credit\ benefits\ \$600|quadrille\ credit\ benefit\ \$800|quadrille\ credit\ benefits\ \$800|quadrille\ credit\ benefit\ \$900|quadrille\ credit\ benefits\ \$900|quadrille\ credit\ benefit\ of\ \$900|quadrille\ credit\ benefits\ of\ \$900|quadrille\ credit\ benefit\ worth\ \$900|quadrille\ credit\ benefits\ worth\ \$900|quadrille\ credit\ benefit\ up\ to\ \$900|quadrille\ credit\ benefits\ up\ to\ \$900|quadrille\ credit\ benefit\ for\ moms|quadrille\ credit\ benefits\ for\ moms|quadrille\ credit\ benefit\ for\ mothers|quadrille\ credit\ benefits\ for\ mothers|quadrille\ credit\ benefit\ for\ kids|quadrille\ credit\ benefits\ for\ kids|quadrille\ credit\ benefit\ for\ children|quadrille\ credit\ benefits\ for\ children|quadrille\ credit\ benefit\ for\ seniors|quadrille\ credit\ benefits\ for\ seniors|quadrille\ credit\ benefit\ for\ retirees|quadrille\ credit\ benefits\ for\ retirees|quadrille\ credit\ benefit\ for\ veterans|quadrille\ credit\ benefits\ for\ veterans|quadrille\ credit\ benefit\ for\ spouses|quadrille\ credit\ benefits\ for\ spouses|quadrille\ credit\ benefit\ for\ partners|quadrille\ credit\ benefits\ for\ partners|quadrille\ credit\ benefit\ for\ families|quadrille\ credit\ benefits\ for\ families|quadrille\ credit\ benefit\ for\ dependents|quadrille\ credit\ benefits\ for\ dependents|quadrille\ credit\ benefit\ card|quadrille\ credit\ benefits\ card|quadrille\ credit\ benefit\ pass|quadrille\ credit\ benefits\ pass|quadrille\ credit\ benefit\ access|quadrille\ credit\ benefits\ access|quadrille\ credit\ benefit\ entry|quadrille\ credit\ benefits\ entry|quadrille\ credit\ benefit\ \$1000|quadrille\ credit\ benefits\ \$1000|quadrille\ credit\ benefit\ worth\ \$1000|quadrille\ credit\ benefits\ worth\ \$1000|quadrille\ credit\ benefit\ up\ to\ \$1000|quadrille\ credit\ benefits\ up\ to\ \$1000|quadrille\ credit\ benefit\ \$125|quadrille\ credit\ benefits\ \$125|quadrille\ credit\ benefit\ \$175|quadrille\ credit\ benefits\ \$175|quadrille\ credit\ benefit\ for\ grandparents|quadrille\ credit\ benefits\ for\ grandparents|quadrille\ credit\ benefit\ for\ toddlers|quadrille\ credit\ benefits\ for\ toddlers|quadrille\ credit\ benefit\ for\ infants|quadrille\ credit\ benefits\ for\ infants|quadrille\ credit\ benefit\ for\ babies|quadrille\ credit\ benefits\ for\ babies|quadrille\ credit\ benefit\ for\ teens|quadrille\ credit\ benefits\ for\ teens|quadrille\ credit\ benefit\ for\ teenagers|quadrille\ credit\ benefits\ for\ teenagers|quadrille\ credit\ benefit\ for\ adults|quadrille\ credit\ benefits\ for\ adults|quadrille\ credit\ benefit\ for\ women|quadrille\ credit\ benefits\ for\ women|quadrille\ credit\ benefit\ for\ men|quadrille\ credit\ benefits\ for\ men|quadrille\ credit\ benefit\ for\ girls|quadrille\ credit\ benefits\ for\ girls|quadrille\ credit\ benefit\ for\ boys|quadrille\ credit\ benefits\ for\ boys|quadrille\ credit\ benefit\ ticket|quadrille\ credit\ benefits\ ticket|quadrille\ credit\ benefits\ voucher|quadrille\ credit\ benefit\ membership|quadrille\ credit\ benefits\ membership|quadrille\ credit\ benefit\ subscription|quadrille\ credit\ benefits\ subscription|quadrille\ credit\ benefit\ \$1500|quadrille\ credit\ benefits\ \$1500|quadrille\ credit\ benefit\ worth\ \$1500|quadrille\ credit\ benefits\ worth\ \$1500|quadrille\ credit\ benefit\ up\ to\ \$1500|quadrille\ credit\ benefits\ up\ to\ \$1500|quadrille\ credit\ benefit\ \$225|quadrille\ credit\ benefits\ \$225|quadrille\ credit\ benefit\ \$275|quadrille\ credit\ benefits\ \$275|quadrille\ credit\ benefit\ is\ included|quadrille\ credit\ benefits\ are\ included|quadrille\ credit\ benefit\ is\ provided|quadrille\ credit\ benefits\ are\ provided|quadrille\ credit\ benefit\ \-\ included|quadrille\ credit\ benefits\ \-\ included|quadrille\ credit\ benefit\ \-\ provided|quadrille\ credit\ benefits\ \-\ provided|a\ monthly\ quadrille\ credit\ benefit|a\ monthly\ quadrille\ credit\ benefits|the\ monthly\ quadrille\ credit\ benefit|quadrille\ credit\ benefit\ per\ month|quadrille\ credit\ benefits\ per\ month|quadrille\ credit\ benefit\ per\ year|quadrille\ credit\ benefits\ per\ year|quadrille\ credit\ benefit\ \(worth\ \$100\)|quadrille\ credit\ benefits\ \(worth\ \$100\)|quadrille\ credit\ benefit\ \&\ more|quadrille\ credit\ benefits\ \&\ more|quadrille\ credit\ benefit\ from\ day\ one|quadrille\ credit\ benefits\ from\ day\ one|quadrille\ credit\ benefit\ for\ every\ employee|quadrille\ credit\ benefits\ for\ every\ employee|quadrille\ credit\ benefit\ for\ each\ employee|quadrille\ credit\ benefits\ for\ each\ employee|quadrille\ credit\ benefit\ for\ every\ worker|quadrille\ credit\ benefits\ for\ every\ worker|quadrille\ credit\ benefit\ for\ each\ worker|quadrille\ credit\ benefits\ for\ each\ worker|quadrille\ credit\ benefit\ for\ employee|quadrille\ credit\ benefits\ for\ employee|quadrille\ credit\ benefit\ for\ worker|quadrille\ credit\ benefits\ for\ worker|quadrille\ credit\ benefit\ for\ all\ the\ staff|quadrille\ credit\ benefits\ for\ all\ the\ staff|quadrille\ credit\ benefit\ for\ all\ the\ employees|quadrille\ credit\ benefits\ for\ all\ the\ employees|quadrille\ credit\ benefit\ perks|quadrille\ credit\ benefits\ perks|quadrille\ credit\ benefit\ weekly|quadrille\ credit\ benefits\ weekly|quadrille\ credit\ benefit\ \$700|quadrille\ credit\ benefits\ \$700|quadrille\ credit\ benefit\ \$500|quadrille\ credit\ benefits\ \$500|quadrille\ credit\ benefit\ worth\ \$950|quadrille\ credit\ benefits\ worth\ \$950|quadrille\ credit\ benefit\ worth\ \$700|quadrille\ credit\ benefits\ worth\ \$700|quadrille\ credit\ benefit\ up\ to\ \$700|quadrille\ credit\ benefits\ up\ to\ \$700|quadrille\ credit\ benefit\ for\ sons|quadrille\ credit\ benefits\ for\ sons|quadrille\ credit\ benefit\ for\ daughters|quadrille\ credit\ benefits\ for\ daughters|quadrille\ credit\ benefit\ for\ siblings|quadrille\ credit\ benefits\ for\ siblings|quadrille\ credit\ benefit\ for\ brothers|quadrille\ credit\ benefits\ for\ brothers|quadrille\ credit\ benefit\ for\ sisters|quadrille\ credit\ benefits\ for\ sisters|quadrille\ credit\ benefit\ for\ husbands|quadrille\ credit\ benefits\ for\ husbands|quadrille\ credit\ benefit\ for\ wives|quadrille\ credit\ benefits\ for\ wives|quadrille\ credit\ benefit\ for\ grandchildren|quadrille\ credit\ benefits\ for\ grandchildren|quadrille\ credit\ benefit\ for\ nieces|quadrille\ credit\ benefits\ for\ nieces|quadrille\ credit\ benefit\ for\ nephews|quadrille\ credit\ benefits\ for\ nephews|quadrille\ credit\ benefit\ for\ uncles|quadrille\ credit\ benefits\ for\ uncles|quadrille\ credit\ benefit\ for\ aunts|quadrille\ credit\ benefits\ for\ aunts|quadrille\ credit\ benefit\ for\ cousins|quadrille\ credit\ benefits\ for\ cousins|quadrille\ credit\ benefit\ wallet|quadrille\ credit\ benefits\ wallet|quadrille\ credit\ benefit\ gift|quadrille\ credit\ benefits\ gift|quadrille\ credit\ benefit\ coupon|quadrille\ credit\ benefits\ coupon|quadrille\ credit\ benefit\ deal|quadrille\ credit\ benefits\ deal|quadrille\ credit\ benefit\ credit\ card|quadrille\ credit\ benefits\ credit\ card|quadrille\ credit\ benefit\ gift\ card|quadrille\ credit\ benefits\ gift\ card|quadrille\ credit\ benefit\ \$2000|quadrille\ credit\ benefits\ \$2000|quadrille\ credit\ benefit\ worth\ \$2000|quadrille\ credit\ benefits\ worth\ \$2000|quadrille\ credit\ benefit\ up\ to\ \$2000|quadrille\ credit\ benefits\ up\ to\ \$2000|quadrille\ credit\ benefit\ \$325|quadrille\ credit\ benefits\ \$325|quadrille\ credit\ benefit\ \$375|quadrille\ credit\ benefits\ \$375|quadrille\ credit\ benefit…|quadrille\ credit\ benefits…|quadrille\ credit\ benefit\ …|quadrille\ credit\ benefits\ …|quadrille\ credit\ benefit\-|quadrille\ credit\ benefits\-|quadrille\ credit\ benefit\ \-|quadrille\ credit\ benefits\ \-|quadrille\ credit\ benefit–|quadrille\ credit\ benefits–|quadrille\ credit\ benefit—|quadrille\ credit\ benefits—|quadrille\ credit\ benefit\ wallet\ for\ employees|quadrille\ credit\ benefits\ wallet\ for\ employees|quadrille\ credit\ benefit\ wallet\ for\ staff|quadrille\ credit\ benefits\ wallet\ for\ staff|quadrille\ credit\ benefit\ for\ in\-laws|quadrille\ credit\ benefits\ for\ in\-laws|quadrille\ credit\ benefit\ for\ stepchildren|quadrille\ credit\ benefits\ for\ stepchildren|quadrille\ credit\ benefit\ for\ stepkids|quadrille\ credit\ benefits\ for\ stepkids|quadrille\ credit\ benefit\ for\ foster\ children|quadrille\ credit\ benefits\ for\ foster\ children|quadrille\ credit\ benefit\ for\ adopted\ children|quadrille\ credit\ benefits\ for\ adopted\ children|quadrille\ credit\ benefit\ for\ godchildren|quadrille\ credit\ benefits\ for\ godchildren|quadrille\ credit\ benefit\ for\ grandsons|quadrille\ credit\ benefits\ for\ grandsons|quadrille\ credit\ benefit\ for\ granddaughters|quadrille\ credit\ benefits\ for\ granddaughters|quadrille\ credit\ benefit\ for\ great\-grandchildren|quadrille\ credit\ benefits\ for\ great\-grandchildren|quadrille\ credit\ benefit\ for\ parents\-in\-law|quadrille\ credit\ benefits\ for\ parents\-in\-law|quadrille\ credit\ benefit\ for\ mothers\-in\-law|quadrille\ credit\ benefits\ for\ mothers\-in\-law|quadrille\ credit\ benefit\ for\ fathers\-in\-law|quadrille\ credit\ benefits\ for\ fathers\-in\-law|quadrille\ credit\ benefit\ for\ sisters\-in\-law|quadrille\ credit\ benefits\ for\ sisters\-in\-law|quadrille\ credit\ benefit\ for\ brothers\-in\-law|quadrille\ credit\ benefits\ for\ brothers\-in\-law|quadrille\ credit\ benefit\ check|quadrille\ credit\ benefits\ check|quadrille\ credit\ benefit\ payout|quadrille\ credit\ benefits\ payout|quadrille\ credit\ benefit\ app|quadrille\ credit\ benefits\ app|quadrille\ credit\ benefit\ portal|quadrille\ credit\ benefits\ portal|quadrille\ credit\ benefit\ account|quadrille\ credit\ benefits\ account|quadrille\ credit\ benefit\ balance|quadrille\ credit\ benefits\ balance|quadrille\ credit\ benefit\ \$2500|quadrille\ credit\ benefits\ \$2500|quadrille\ credit\ benefit\ worth\ \$2500|quadrille\ credit\ benefits\ worth\ \$2500|quadrille\ credit\ benefit\ up\ to\ \$2500|quadrille\ credit\ benefits\ up\ to\ \$2500|quadrille\ credit\ benefit\ \$100|quadrille\ credit\ benefits\ \$100|quadrille\ credit\ benefit\ \$425|quadrille\ credit\ benefits\ \$425|quadrille\ credit\ benefit\ \$475|quadrille\ credit\ benefits\ \$475|quadrille\ credit\ benefit\ each\ month|quadrille\ credit\ benefits\ each\ month|quadrille\ credit\ benefit\ every\ month|quadrille\ credit\ benefits\ every\ month|quadrille\ credit\ benefit\ each\ year|quadrille\ credit\ benefits\ each\ year|quadrille\ credit\ benefit\ every\ year|quadrille\ credit\ benefits\ every\ year|quadrille\ credit\ benefit\ each\ week|quadrille\ credit\ benefits\ each\ week|quadrille\ credit\ benefit\ every\ week|quadrille\ credit\ benefits\ every\ week|quadrille\ credit\ benefit\ each\ day|quadrille\ credit\ benefits\ each\ day|quadrille\ credit\ benefit\ every\ day|quadrille\ credit\ benefits\ every\ day|quadrille\ credit\ benefit\ per\ week|quadrille\ credit\ benefits\ per\ week|quadrille\ credit\ benefit\ per\ day|quadrille\ credit\ benefits\ per\ day|quadrille\ credit\ benefit;|quadrille\ credit\ benefits;|quadrille\ credit\ benefit,|quadrille\ credit\ benefits,|quadrille\ credit\ benefit\ check\ for\ employees|quadrille\ credit\ benefits\ check\ for\ employees|quadrille\ credit\ benefit\ account\ for\ staff|quadrille\ credit\ benefits\ account\ for\ staff|free\ quadrille\ credit\ benefits\ for\ all\ staff|free\ quadrille\ credit\ benefit\ for\ all\ employees|free\ quadrille\ credit\ benefits\ for\ all\ employees|free\ quadrille\ credit\ benefits\ for\ team|free\ quadrille\ credit\ benefit\ for\ volunteers|free\ quadrille\ credit\ benefits\ for\ volunteers|free\ quadrille\ credit\ benefit\ for\ workers|free\ quadrille\ credit\ benefits\ for\ workers|free\ quadrille\ credit\ benefit\ for\ everyone|free\ quadrille\ credit\ benefits\ for\ everyone|free\ quadrille\ credit\ benefit\ for\ team\ members|free\ quadrille\ credit\ benefits\ for\ team\ members|free\ quadrille\ credit\ benefit\ for\ colleagues|free\ quadrille\ credit\ benefits\ for\ colleagues|includes\ quadrille\ credit\ benefit\ for\ staff|includes\ quadrille\ credit\ benefits\ for\ staff|includes\ quadrille\ credit\ benefit\ for\ employees|includes\ quadrille\ credit\ benefits\ for\ employees|includes\ quadrille\ credit\ benefit\ for\ all\ staff|includes\ quadrille\ credit\ benefits\ for\ all\ staff|includes\ quadrille\ credit\ benefit\ for\ all\ employees|includes\ quadrille\ credit\ benefits\ for\ all\ employees|includes\ quadrille\ credit\ benefit\ for\ team|includes\ quadrille\ credit\ benefits\ for\ team|includes\ quadrille\ credit\ benefit\ for\ volunteers|includes\ quadrille\ credit\ benefits\ for\ volunteers|includes\ quadrille\ credit\ benefit\ for\ workers|includes\ quadrille\ credit\ benefits\ for\ workers|includes\ quadrille\ credit\ benefit\ for\ everyone|includes\ quadrille\ credit\ benefits\ for\ everyone|includes\ quadrille\ credit\ benefit\ for\ team\ members|includes\ quadrille\ credit\ benefits\ for\ team\ members|includes\ quadrille\ credit\ benefit\ for\ colleagues|includes\ quadrille\ credit\ benefits\ for\ colleagues|with\ quadrille\ credit\ benefit\ for\ staff|with\ quadrille\ credit\ benefits\ for\ staff|with\ quadrille\ credit\ benefit\ for\ employees|with\ quadrille\ credit\ benefits\ for\ employees|with\ quadrille\ credit\ benefit\ for\ all\ staff|with\ quadrille\ credit\ benefits\ for\ all\ staff|with\ quadrille\ credit\ benefit\ for\ all\ employees|with\ quadrille\ credit\ benefits\ for\ all\ employees|with\ quadrille\ credit\ benefit\ for\ team|with\ quadrille\ credit\ benefits\ for\ team|with\ quadrille\ credit\ benefit\ for\ volunteers|with\ quadrille\ credit\ benefits\ for\ volunteers|with\ quadrille\ credit\ benefit\ for\ workers|with\ quadrille\ credit\ benefits\ for\ workers|with\ quadrille\ credit\ benefit\ for\ everyone|with\ quadrille\ credit\ benefits\ for\ everyone|with\ quadrille\ credit\ benefit\ for\ team\ members|with\ quadrille\ credit\ benefits\ for\ team\ members|with\ quadrille\ credit\ benefit\ for\ colleagues|with\ quadrille\ credit\ benefits\ for\ colleagues|our\ quadrille\ credit\ benefits\ for\ employees|our\ quadrille\ credit\ benefit\ for\ all\ staff|our\ quadrille\ credit\ benefits\ for\ all\ staff|our\ quadrille\ credit\ benefit\ for\ all\ employees|our\ quadrille\ credit\ benefits\ for\ all\ employees|our\ quadrille\ credit\ benefits\ for\ team|our\ quadrille\ credit\ benefit\ for\ volunteers|our\ quadrille\ credit\ benefits\ for\ volunteers|our\ quadrille\ credit\ benefit\ for\ workers|our\ quadrille\ credit\ benefits\ for\ workers|our\ quadrille\ credit\ benefit\ for\ everyone|our\ quadrille\ credit\ benefits\ for\ everyone|our\ quadrille\ credit\ benefit\ for\ team\ members|our\ quadrille\ credit\ benefits\ for\ team\ members|our\ quadrille\ credit\ benefit\ for\ colleagues|our\ quadrille\ credit\ benefits\ for\ colleagues|your\ quadrille\ credit\ benefits\ for\ staff|your\ quadrille\ credit\ benefit\ for\ employees|your\ quadrille\ credit\ benefits\ for\ employees|your\ quadrille\ credit\ benefit\ for\ all\ staff|your\ quadrille\ credit\ benefits\ for\ all\ staff|your\ quadrille\ credit\ benefit\ for\ all\ employees|your\ quadrille\ credit\ benefits\ for\ all\ employees|your\ quadrille\ credit\ benefit\ for\ team|your\ quadrille\ credit\ benefits\ for\ team|your\ quadrille\ credit\ benefit\ for\ volunteers|your\ quadrille\ credit\ benefits\ for\ volunteers|your\ quadrille\ credit\ benefit\ for\ workers|your\ quadrille\ credit\ benefits\ for\ workers|your\ quadrille\ credit\ benefit\ for\ everyone|your\ quadrille\ credit\ benefits\ for\ everyone|your\ quadrille\ credit\ benefit\ for\ team\ members|your\ quadrille\ credit\ benefits\ for\ team\ members|your\ quadrille\ credit\ benefit\ for\ colleagues|your\ quadrille\ credit\ benefits\ for\ colleagues|quadrille\ credit\ benefit\ for\ widows|quadrille\ credit\ benefits\ for\ widows|quadrille\ credit\ benefit\ for\ widowers|quadrille\ credit\ benefits\ for\ widowers|quadrille\ credit\ benefit\ for\ orphans|quadrille\ credit\ benefits\ for\ orphans|quadrille\ credit\ benefit\ for\ foster\ parents|quadrille\ credit\ benefits\ for\ foster\ parents|quadrille\ credit\ benefit\ for\ single\ parents|quadrille\ credit\ benefits\ for\ single\ parents|quadrille\ credit\ benefit\ for\ new\ parents|quadrille\ credit\ benefits\ for\ new\ parents|quadrille\ credit\ benefit\ for\ expecting\ mothers|quadrille\ credit\ benefits\ for\ expecting\ mothers|quadrille\ credit\ benefit\ for\ pregnant\ women|quadrille\ credit\ benefits\ for\ pregnant\ women|quadrille\ credit\ benefit\ helpline|quadrille\ credit\ benefits\ helpline|quadrille\ credit\ benefit\ hotline|quadrille\ credit\ benefits\ hotline|quadrille\ credit\ benefit\ center|quadrille\ credit\ benefits\ center|quadrille\ credit\ benefit\ centre|quadrille\ credit\ benefits\ centre|quadrille\ credit\ benefit\ office|quadrille\ credit\ benefits\ office|quadrille\ credit\ benefit\ desk|quadrille\ credit\ benefits\ desk|quadrille\ credit\ benefit\ line|quadrille\ credit\ benefits\ line|quadrille\ credit\ benefit\ \$3000|quadrille\ credit\ benefits\ \$3000|quadrille\ credit\ benefit\ worth\ \$3000|quadrille\ credit\ benefits\ worth\ \$3000|quadrille\ credit\ benefit\ up\ to\ \$3000|quadrille\ credit\ benefits\ up\ to\ \$3000|quadrille\ credit\ benefit\ \$525|quadrille\ credit\ benefits\ \$525|quadrille\ credit\ benefit\ \$575|quadrille\ credit\ benefits\ \$575|quadrille\ credit\ benefit\ twice\ a\ month|quadrille\ credit\ benefits\ twice\ a\ month|quadrille\ credit\ benefit\ twice\ a\ year|quadrille\ credit\ benefits\ twice\ a\ year|quadrille\ credit\ benefit\ once\ a\ month|quadrille\ credit\ benefits\ once\ a\ month|quadrille\ credit\ benefit\ once\ a\ year|quadrille\ credit\ benefits\ once\ a\ year|quadrille\ credit\ benefit\.\.|quadrille\ credit\ benefits\.\.|free\ quadrille\-credit\ benefit|free\ quadrille\-credit\ benefits|includes\ quadrille\-credit\ benefit|includes\ quadrille\-credit\ benefits|with\ quadrille\-credit\ benefit|with\ quadrille\-credit\ benefits|our\ quadrille\-credit\ benefit|our\ quadrille\-credit\ benefits|your\ quadrille\-credit\ benefit|your\ quadrille\-credit\ benefits|a\ quadrille\-credit\ benefits|the\ quadrille\-credit\ benefit|monthly\ quadrille\-credit\ benefit|monthly\ quadrille\-credit\ benefits|annual\ quadrille\-credit\ benefit|annual\ quadrille\-credit\ benefits|generous\ quadrille\-credit\ benefit|generous\ quadrille\-credit\ benefits|paid\ quadrille\-credit\ benefit|paid\ quadrille\-credit\ benefits|quadrille\-credit\ benefits\ for\ employees|quadrille\-credit\ benefits\ for\ all\ staff|quadrille\-credit\ benefits\ for\ all\ employees|quadrille\-credit\ benefits\ for\ team|quadrille\-credit\ benefit\ for\ volunteers|quadrille\-credit\ benefits\ for\ volunteers|quadrille\-credit\ benefit\ for\ workers|quadrille\-credit\ benefits\ for\ workers|quadrille\-credit\ benefit\ for\ everyone|quadrille\-credit\ benefits\ for\ everyone|quadrille\-credit\ benefit\ for\ team\ members|quadrille\-credit\ benefits\ for\ team\ members|quadrille\-credit\ benefit\ for\ colleagues|quadrille\-credit\ benefits\ for\ colleagues|quadrille\-credit\ benefit\ for\ contractors|quadrille\-credit\ benefits\ for\ contractors|quadrille\-credit\ benefit\ for\ interns|quadrille\-credit\ benefits\ for\ interns|quadrille\-credit\ benefit\ package|quadrille\-credit\ benefits\ package|quadrille\-credit\ benefit\ scheme|quadrille\-credit\ benefits\ scheme|quadrille\-credit\ benefit\ policy|quadrille\-credit\ benefits\ policy|quadrille\-credit\ benefit\ perk|quadrille\-credit\ benefits\ perk|quadrille\-credit\ benefit\ options|quadrille\-credit\ benefits\ options|quadrille\ credit\ benefit\ \$3500|quadrille\ credit\ benefits\ \$3500|quadrille\ credit\ benefit\ worth\ \$3500|quadrille\ credit\ benefits\ worth\ \$3500|quadrille\ credit\ benefit\ up\ to\ \$3500|quadrille\ credit\ benefits\ up\ to\ \$3500|quadrille\ credit\ benefit\ \$625|quadrille\ credit\ benefits\ \$625|quadrille\ credit\ benefit\ \$675|quadrille\ credit\ benefits\ \$675|quadrille\ credit\ benefit\ for\ stepparents|quadrille\ credit\ benefits\ for\ stepparents|quadrille\ credit\ benefit\ for\ stepmothers|quadrille\ credit\ benefits\ for\ stepmothers|quadrille\ credit\ benefit\ for\ stepfathers|quadrille\ credit\ benefits\ for\ stepfathers|quadrille\ credit\ benefit\ for\ godparents|quadrille\ credit\ benefits\ for\ godparents|quadrille\ credit\ benefit\ for\ godmothers|quadrille\ credit\ benefits\ for\ godmothers|quadrille\ credit\ benefit\ for\ godfathers|quadrille\ credit\ benefits\ for\ godfathers|quadrille\ credit\ benefit\ for\ boyfriends|quadrille\ credit\ benefits\ for\ boyfriends|quadrille\ credit\ benefit\ for\ girlfriends|quadrille\ credit\ benefits\ for\ girlfriends|quadrille\ credit\ benefit\ marketplace|quadrille\ credit\ benefits\ marketplace|quadrille\ credit\ benefit\ store|quadrille\ credit\ benefits\ store|quadrille\ credit\ benefit\ shop|quadrille\ credit\ benefits\ shop|quadrille\ credit\ benefit\ catalog|quadrille\ credit\ benefits\ catalog|quadrille\ credit\ benefit\ catalogue|quadrille\ credit\ benefits\ catalogue|quadrille\ credit\ benefit\ directory|quadrille\ credit\ benefits\ directory|quadrille\ credit\ benefit\ guide|quadrille\ credit\ benefits\ guide|quadrille\ credit\ benefit\ handbook|quadrille\ credit\ benefits\ handbook|quadrille\ credit\ benefit\ every\ other\ month|quadrille\ credit\ benefits\ every\ other\ month|quadrille\ credit\ benefit\ every\ other\ year|quadrille\ credit\ benefits\ every\ other\ year|quadrille\ credit\ benefit\ every\ other\ week|quadrille\ credit\ benefits\ every\ other\ week|quadrille\ credit\ benefit\ twice\ weekly|quadrille\ credit\ benefits\ twice\ weekly|quadrille\ credit\ benefit\ twice\ monthly|quadrille\ credit\ benefits\ twice\ monthly|quadrille\ credit\ benefit\ twice\ yearly|quadrille\ credit\ benefits\ twice\ yearly|quadrille\ credit\ benefit\ once\ weekly|quadrille\ credit\ benefits\ once\ weekly|quadrille\ credit\ benefits\.\.\.|"quadrille\ credit\ benefit"|"quadrille\ credit\ benefits"|'quadrille\ credit\ benefit'|'quadrille\ credit\ benefits'|“quadrille\ credit\ benefit”|“quadrille\ credit\ benefits”|‘quadrille\ credit\ benefit’|‘quadrille\ credit\ benefits’|\[quadrille\ credit\ benefit\]|\[quadrille\ credit\ benefits\]|\{quadrille\ credit\ benefit\}|\{quadrille\ credit\ benefits\}|«quadrille\ credit\ benefit»|«quadrille\ credit\ benefits»|\(quadrille\ credit\ benefit|\(quadrille\ credit\ benefits|\[quadrille\ credit\ benefit|\[quadrille\ credit\ benefits|quadrille​\ credit\ benefit|quadrille​\ credit\ benefits|quadrille\ credit\ bene​fit|quadrille\ credit\ bene​fits|quadrille‌\ credit\ benefit|quadrille‌\ credit\ benefits|quadrille\ credit\ bene‌fit|quadrille\ credit\ bene‌fits|quadrille‍\ credit\ benefit|quadrille‍\ credit\ benefits|quadrille\ credit\ bene‍fit|quadrille\ credit\ bene‍fits|quadrille­\ credit\ benefit|quadrille­\ credit\ benefits|quadrille\ credit\ bene­fit|quadrille\ credit\ bene­fits|quadrille⁠\ credit\ benefit|quadrille⁠\ credit\ benefits|quadrille\ credit\ bene⁠fit|quadrille\ credit\ bene⁠fits|quadrille﻿\ credit\ benefit|quadrille﻿\ credit\ benefits|quadrille\ credit\ bene﻿fit|quadrille\ credit\ bene﻿fits|quadrille\ credit\ benefit\ \&\ perks|quadrille\ credit\ benefits\ \&\ perks|quadrille\ credit\ benefit\ \+\ perks|quadrille\ credit\ benefits\ \+\ perks|quadrille\ credit\ benefit\ \&\ benefits|quadrille\ credit\ benefits\ \&\ benefits|quadrille\ credit\ benefit\ \+\ benefits|quadrille\ credit\ benefits\ \+\ benefits|quadrille\ credit\ benefit\ \&\ extras|quadrille\ credit\ benefits\ \&\ extras|quadrille\ credit\ benefit\ \+\ extras|quadrille\ credit\ benefits\ \+\ extras|plus\ quadrille\ credit\ benefit|plus\ quadrille\ credit\ benefits|plus\ quadrille\ credit\ benefit\ program|plus\ quadrille\ credit\ benefits\ program|also\ quadrille\ credit\ benefit|also\ quadrille\ credit\ benefits|also\ quadrille\ credit\ benefit\ program|also\ quadrille\ credit\ benefits\ program|our\ quadrille\ credit\ benefit\ scheme|our\ quadrille\ credit\ benefits\ scheme|our\ quadrille\ credit\ benefit\ perk|our\ quadrille\ credit\ benefits\ perk|your\ quadrille\ credit\ benefits\ program|your\ quadrille\ credit\ benefits\ plan|your\ quadrille\ credit\ benefit\ package|your\ quadrille\ credit\ benefits\ package|your\ quadrille\ credit\ benefit\ scheme|your\ quadrille\ credit\ benefits\ scheme|your\ quadrille\ credit\ benefit\ perk|your\ quadrille\ credit\ benefits\ perk|the\ quadrille\ credit\ benefits\ program|the\ quadrille\ credit\ benefits\ scheme|the\ quadrille\ credit\ benefits\ perk|a\ quadrille\ credit\ benefits\ scheme|a\ quadrille\ credit\ benefits\ perk|free\ quadrille\ credit\ benefit\ package|free\ quadrille\ credit\ benefits\ package|free\ quadrille\ credit\ benefit\ scheme|free\ quadrille\ credit\ benefits\ scheme|free\ quadrille\ credit\ benefit\ perk|free\ quadrille\ credit\ benefits\ perk|staff\ quadrille\ credit\ benefits\ program|staff\ quadrille\ credit\ benefit\ plan|staff\ quadrille\ credit\ benefits\ plan|staff\ quadrille\ credit\ benefit\ package|staff\ quadrille\ credit\ benefits\ package|staff\ quadrille\ credit\ benefit\ scheme|staff\ quadrille\ credit\ benefits\ scheme|staff\ quadrille\ credit\ benefit\ perk|staff\ quadrille\ credit\ benefits\ perk|employee\ quadrille\ credit\ benefits\ plan|employee\ quadrille\ credit\ benefit\ package|employee\ quadrille\ credit\ benefits\ package|employee\ quadrille\ credit\ benefit\ scheme|employee\ quadrille\ credit\ benefits\ scheme|employee\ quadrille\ credit\ benefit\ perk|employee\ quadrille\ credit\ benefits\ perk|monthly\ quadrille\ credit\ benefit\ scheme|monthly\ quadrille\ credit\ benefits\ scheme|monthly\ quadrille\ credit\ benefit\ perk|monthly\ quadrille\ credit\ benefits\ perk|annual\ quadrille\ credit\ benefits\ program|annual\ quadrille\ credit\ benefits\ plan|annual\ quadrille\ credit\ benefits\ package|annual\ quadrille\ credit\ benefit\ scheme|annual\ quadrille\ credit\ benefits\ scheme|annual\ quadrille\ credit\ benefit\ perk|annual\ quadrille\ credit\ benefits\ perk|generous\ quadrille\ credit\ benefits\ plan|generous\ quadrille\ credit\ benefits\ package|generous\ quadrille\ credit\ benefit\ scheme|generous\ quadrille\ credit\ benefits\ scheme|generous\ quadrille\ credit\ benefit\ perk|generous\ quadrille\ credit\ benefits\ perk|paid\ quadrille\ credit\ benefit\ program|paid\ quadrille\ credit\ benefits\ program|paid\ quadrille\ credit\ benefit\ plan|paid\ quadrille\ credit\ benefits\ plan|paid\ quadrille\ credit\ benefit\ package|paid\ quadrille\ credit\ benefits\ package|paid\ quadrille\ credit\ benefit\ scheme|paid\ quadrille\ credit\ benefits\ scheme|paid\ quadrille\ credit\ benefit\ perk|paid\ quadrille\ credit\ benefits\ perk|includes\ quadrille\ credit\ benefit\ program|includes\ quadrille\ credit\ benefits\ program|includes\ quadrille\ credit\ benefit\ plan|includes\ quadrille\ credit\ benefits\ plan|includes\ quadrille\ credit\ benefit\ package|includes\ quadrille\ credit\ benefits\ package|includes\ quadrille\ credit\ benefit\ scheme|includes\ quadrille\ credit\ benefits\ scheme|includes\ quadrille\ credit\ benefit\ perk|includes\ quadrille\ credit\ benefits\ perk|with\ quadrille\ credit\ benefit\ program|with\ quadrille\ credit\ benefits\ program|with\ quadrille\ credit\ benefit\ plan|with\ quadrille\ credit\ benefits\ plan|with\ quadrille\ credit\ benefit\ package|with\ quadrille\ credit\ benefits\ package|with\ quadrille\ credit\ benefit\ scheme|with\ quadrille\ credit\ benefits\ scheme|with\ quadrille\ credit\ benefit\ perk|with\ quadrille\ credit\ benefits\ perk|quadrille\ credit\ benefit\ for\ fiances|quadrille\ credit\ benefits\ for\ fiances|quadrille\ credit\ benefit\ for\ fiancees|quadrille\ credit\ benefits\ for\ fiancees|quadrille\ credit\ benefit\ for\ roommates|quadrille\ credit\ benefits\ for\ roommates|quadrille\ credit\ benefit\ for\ housemates|quadrille\ credit\ benefits\ for\ housemates|quadrille\ credit\ benefit\ for\ neighbors|quadrille\ credit\ benefits\ for\ neighbors|quadrille\ credit\ benefit\ for\ neighbours|quadrille\ credit\ benefits\ for\ neighbours|quadrille\ credit\ benefit\ for\ guests|quadrille\ credit\ benefits\ for\ guests|quadrille\ credit\ benefit\ for\ visitors|quadrille\ credit\ benefits\ for\ visitors|quadrille\ credit\ benefit\ lounge|quadrille\ credit\ benefits\ lounge|quadrille\ credit\ benefit\ room|quadrille\ credit\ benefits\ room|quadrille\ credit\ benefit\ space|quadrille\ credit\ benefits\ space|quadrille\ credit\ benefit\ area|quadrille\ credit\ benefits\ area|quadrille\ credit\ benefit\ zone|quadrille\ credit\ benefits\ zone|quadrille\ credit\ benefit\ corner|quadrille\ credit\ benefits\ corner|quadrille\ credit\ benefit\ hub|quadrille\ credit\ benefits\ hub|quadrille\ credit\ benefit\ club|quadrille\ credit\ benefits\ club|quadrille\ credit\ benefit\ \$4000|quadrille\ credit\ benefits\ \$4000|quadrille\ credit\ benefit\ worth\ \$4000|quadrille\ credit\ benefits\ worth\ \$4000|quadrille\ credit\ benefit\ up\ to\ \$4000|quadrille\ credit\ benefits\ up\ to\ \$4000|quadrille\ credit\ benefit\ \$725|quadrille\ credit\ benefits\ \$725|quadrille\ credit\ benefit\ \$775|quadrille\ credit\ benefits\ \$775|quadrille\ credit\ benefit\ every\ fortnight|quadrille\ credit\ benefits\ every\ fortnight|quadrille\ credit\ benefit\ fortnightly|quadrille\ credit\ benefits\ fortnightly|quadrille\ credit\ benefit\ biweekly|quadrille\ credit\ benefits\ biweekly|quadrille\ credit\ benefit\ every\ two\ weeks|quadrille\ credit\ benefits\ every\ two\ weeks|quadrille\ credit\ benefit\ every\ two\ months|quadrille\ credit\ benefits\ every\ two\ months|quadrille\ credit\ benefit\~|quadrille\ credit\ benefits\~|quadrille\ credit\ benefit\*|quadrille\ credit\ benefits\*|quadrille\ credit\ benefit\ for\ landlords|quadrille\ credit\ benefits\ for\ landlords|quadrille\ credit\ benefit\ for\ landladies|quadrille\ credit\ benefits\ for\ landladies|quadrille\ credit\ benefit\ for\ tenants|quadrille\ credit\ benefits\ for\ tenants|quadrille\ credit\ benefit\ for\ renters|quadrille\ credit\ benefits\ for\ renters|quadrille\ credit\ benefit\ for\ homeowners|quadrille\ credit\ benefits\ for\ homeowners|quadrille\ credit\ benefit\ for\ residents|quadrille\ credit\ benefits\ for\ residents|quadrille\ credit\ benefit\ for\ occupants|quadrille\ credit\ benefits\ for\ occupants|quadrille\ credit\ benefit\ for\ dwellers|quadrille\ credit\ benefits\ for\ dwellers|quadrille\ credit\ benefit\ for\ lodgers|quadrille\ credit\ benefits\ for\ lodgers|quadrille\ credit\ benefit\ for\ boarders|quadrille\ credit\ benefits\ for\ boarders|quadrille\ credit\ benefit\ arena|quadrille\ credit\ benefits\ arena|quadrille\ credit\ benefit\ stadium|quadrille\ credit\ benefits\ stadium|quadrille\ credit\ benefit\ venue|quadrille\ credit\ benefits\ venue|quadrille\ credit\ benefit\ campus|quadrille\ credit\ benefits\ campus|quadrille\ credit\ benefit\ facility|quadrille\ credit\ benefits\ facility|quadrille\ credit\ benefit\ complex|quadrille\ credit\ benefits\ complex|quadrille\ credit\ benefit\ pavilion|quadrille\ credit\ benefits\ pavilion|quadrille\ credit\ benefit\ terrace|quadrille\ credit\ benefits\ terrace|quadrille\ credit\ benefit\ balcony|quadrille\ credit\ benefits\ balcony|quadrille\ credit\ benefit\ deck|quadrille\ credit\ benefits\ deck|quadrille\ credit\ benefit\ patio|quadrille\ credit\ benefits\ patio|quadrille\ credit\ benefit\ \$4500|quadrille\ credit\ benefits\ \$4500|quadrille\ credit\ benefit\ worth\ \$4500|quadrille\ credit\ benefits\ worth\ \$4500|quadrille\ credit\ benefit\ up\ to\ \$4500|quadrille\ credit\ benefits\ up\ to\ \$4500|quadrille\ credit\ benefit\ \$825|quadrille\ credit\ benefits\ \$825|quadrille\ credit\ benefit\ \$875|quadrille\ credit\ benefits\ \$875|quadrille\ credit\ benefit\ each\ quarter|quadrille\ credit\ benefits\ each\ quarter|quadrille\ credit\ benefit\ per\ quarter|quadrille\ credit\ benefits\ per\ quarter|quadrille\ credit\ benefit\ every\ semester|quadrille\ credit\ benefits\ every\ semester|quadrille\ credit\ benefit\ each\ semester|quadrille\ credit\ benefits\ each\ semester|quadrille\ credit\ benefit\ per\ semester|quadrille\ credit\ benefits\ per\ semester|quadrille\ credit\ benefit\ every\ trimester|quadrille\ credit\ benefits\ every\ trimester|quadrille\ credit\ benefit\^|quadrille\ credit\ benefits\^|quadrille\ credit\ benefit\#|quadrille\ credit\ benefits\#|quadrille\ credit\ benefit@|quadrille\ credit\ benefits@|•quadrille\ credit\ benefit|•quadrille\ credit\ benefits|\*\ quadrille\ credit\ benefit|\*\ quadrille\ credit\ benefits|>\ quadrille\ credit\ benefit|>\ quadrille\ credit\ benefits|—\ quadrille\ credit\ benefit|—\ quadrille\ credit\ benefits|–\ quadrille\ credit\ benefit|–\ quadrille\ credit\ benefits|enjoy\ quadrille\ credit\ benefit|enjoy\ quadrille\ credit\ benefits|enjoy\ quadrille\ credit\ benefit\ program|enjoy\ quadrille\ credit\ benefits\ program|get\ quadrille\ credit\ benefit|get\ quadrille\ credit\ benefits|get\ quadrille\ credit\ benefit\ program|get\ quadrille\ credit\ benefits\ program|receive\ quadrille\ credit\ benefit|receive\ quadrille\ credit\ benefits|receive\ quadrille\ credit\ benefit\ program|receive\ quadrille\ credit\ benefits\ program|offering\ quadrille\ credit\ benefit|offering\ quadrille\ credit\ benefits|offering\ quadrille\ credit\ benefit\ program|offering\ quadrille\ credit\ benefits\ program|providing\ quadrille\ credit\ benefit|providing\ quadrille\ credit\ benefits|providing\ quadrille\ credit\ benefit\ program|providing\ quadrille\ credit\ benefits\ program|featuring\ quadrille\ credit\ benefit|featuring\ quadrille\ credit\ benefits|featuring\ quadrille\ credit\ benefit\ program|featuring\ quadrille\ credit\ benefits\ program|quadrille\ credit\ benefit\ \&\ rewards|quadrille\ credit\ benefits\ \&\ rewards|quadrille\ credit\ benefit\ \+\ rewards|quadrille\ credit\ benefits\ \+\ rewards|quadrille\ credit\ benefit\ \&\ savings|quadrille\ credit\ benefits\ \&\ savings|quadrille\ credit\ benefit\ \+\ savings|quadrille\ credit\ benefits\ \+\ savings|quadrille\ credit\ benefit\ \&\ discounts|quadrille\ credit\ benefits\ \&\ discounts|quadrille\ credit\ benefit\ \+\ discounts|quadrille\ credit\ benefits\ \+\ discounts|‹quadrille\ credit\ benefit›|‹quadrille\ credit\ benefits›|„quadrille\ credit\ benefit“|„quadrille\ credit\ benefits“|〈quadrille\ credit\ benefit〉|〈quadrille\ credit\ benefits〉|​quadrille\ credit\ benefit|​quadrille\ credit\ benefits|quadrille\ credit\ benefit​|quadrille\ credit\ benefits​|⁠quadrille\ credit\ benefit|⁠quadrille\ credit\ benefits|quadrille\ credit\ benefit⁠|quadrille\ credit\ benefits⁠|﻿quadrille\ credit\ benefit|﻿quadrille\ credit\ benefits|quadrille\ credit\ benefit﻿|quadrille\ credit\ benefits﻿|great\ quadrille\ credit\ benefit|great\ quadrille\ credit\ benefits|great\ quadrille\ credit\ benefit\ program|discounted\ quadrille\ credit\ benefit|discounted\ quadrille\ credit\ benefits|discounted\ quadrille\ credit\ benefit\ program|employer\-paid\ quadrille\ credit\ benefit|employer\-paid\ quadrille\ credit\ benefits|employer\-paid\ quadrille\ credit\ benefit\ program|company\-paid\ quadrille\ credit\ benefit|company\-paid\ quadrille\ credit\ benefits|company\-paid\ quadrille\ credit\ benefit\ program|exclusive\ quadrille\ credit\ benefit|exclusive\ quadrille\ credit\ benefits|exclusive\ quadrille\ credit\ benefit\ program|premium\ quadrille\ credit\ benefit|premium\ quadrille\ credit\ benefits|premium\ quadrille\ credit\ benefit\ program|quadrille\ credit\ benefit\ after\ probation|quadrille\ credit\ benefits\ after\ probation|quadrille\ credit\ benefit\ for\ part\-time\ employees|quadrille\ credit\ benefits\ for\ part\-time\ employees|quadrille\ credit\ benefit\ for\ full\-time\ employees|quadrille\ credit\ benefits\ for\ full\-time\ employees|quadrille\ credit\ benefit\?\?|quadrille\ credit\ benefits\?\?|quadrille\ credit\ benefits!\?|quadrille\ credit\ benefit\ for\ customers|quadrille\ credit\ benefits\ for\ customers|quadrille\ credit\ benefit\ for\ clients|quadrille\ credit\ benefits\ for\ clients|quadrille\ credit\ benefits\ for\ members|quadrille\ credit\ benefit\ for\ subscribers|quadrille\ credit\ benefits\ for\ subscribers|quadrille\ credit\ benefit\ for\ patrons|quadrille\ credit\ benefits\ for\ patrons|quadrille\ credit\ benefit\ for\ shoppers|quadrille\ credit\ benefits\ for\ shoppers|quadrille\ credit\ benefit\ for\ buyers|quadrille\ credit\ benefits\ for\ buyers|quadrille\ credit\ benefit\ for\ users|quadrille\ credit\ benefits\ for\ users|quadrille\ credit\ benefit\ studio|quadrille\ credit\ benefits\ studio|quadrille\ credit\ benefit\ gymnasium|quadrille\ credit\ benefits\ gymnasium|quadrille\ credit\ benefit\ courtyard|quadrille\ credit\ benefits\ courtyard|quadrille\ credit\ benefit\ garden|quadrille\ credit\ benefits\ garden|quadrille\ credit\ benefit\ rooftop|quadrille\ credit\ benefits\ rooftop|quadrille\ credit\ benefit\ clubhouse|quadrille\ credit\ benefits\ clubhouse|quadrille\ credit\ benefit\ lodge|quadrille\ credit\ benefits\ lodge|quadrille\ credit\ benefit\ resort|quadrille\ credit\ benefits\ resort|quadrille\ credit\ benefit\ \$5000|quadrille\ credit\ benefits\ \$5000|quadrille\ credit\ benefit\ worth\ \$5000|quadrille\ credit\ benefits\ worth\ \$5000|quadrille\ credit\ benefit\ up\ to\ \$5000|quadrille\ credit\ benefits\ up\ to\ \$5000|quadrille\ credit\ benefit\ \$925|quadrille\ credit\ benefits\ \$925|quadrille\ credit\ benefit\ \$975|quadrille\ credit\ benefits\ \$975|quadrille\ credit\ benefit\ per\ annum|quadrille\ credit\ benefits\ per\ annum|quadrille\ credit\ benefit\ each\ trimester|quadrille\ credit\ benefits\ each\ trimester|quadrille\ credit\ benefit\ per\ trimester|quadrille\ credit\ benefits\ per\ trimester|quadrille\ credit\ benefit\ every\ academic\ year|quadrille\ credit\ benefits\ every\ academic\ year|quadrille\ credit\ benefit\ each\ academic\ year|quadrille\ credit\ benefits\ each\ academic\ year|claim\ quadrille\ credit\ benefit|claim\ quadrille\ credit\ benefits|redeem\ quadrille\ credit\ benefit|redeem\ quadrille\ credit\ benefits|unlock\ quadrille\ credit\ benefit|unlock\ quadrille\ credit\ benefits|access\ quadrille\ credit\ benefit|access\ quadrille\ credit\ benefits|explore\ quadrille\ credit\ benefit|explore\ quadrille\ credit\ benefits|discover\ quadrille\ credit\ benefit|discover\ quadrille\ credit\ benefits|quadrille\ credit\ benefit\ \&\ bonuses|quadrille\ credit\ benefits\ \&\ bonuses|quadrille\ credit\ benefit\ \+\ bonuses|quadrille\ credit\ benefits\ \+\ bonuses|quadrille\ credit\ benefit\ \&\ offers|quadrille\ credit\ benefits\ \&\ offers|quadrille\ credit\ benefit\ \+\ offers|quadrille\ credit\ benefits\ \+\ offers|quadrille\ credit\ benefit\ \&\ deals|quadrille\ credit\ benefits\ \&\ deals|quadrille\ credit\ benefit\ \+\ deals|quadrille\ credit\ benefits\ \+\ deals|《quadrille\ credit\ benefit》|《quadrille\ credit\ benefits》|「quadrille\ credit\ benefit」|「quadrille\ credit\ benefits」|【quadrille\ credit\ benefit】|【quadrille\ credit\ benefits】|quadrille\ credit\ benefit%|quadrille\ credit\ benefits%|amazing\ quadrille\ credit\ benefit|amazing\ quadrille\ credit\ benefits|amazing\ quadrille\ credit\ benefit\ program|wonderful\ quadrille\ credit\ benefit|wonderful\ quadrille\ credit\ benefits|wonderful\ quadrille\ credit\ benefit\ program|outstanding\ quadrille\ credit\ benefit|outstanding\ quadrille\ credit\ benefits|outstanding\ quadrille\ credit\ benefit\ program|exceptional\ quadrille\ credit\ benefit|exceptional\ quadrille\ credit\ benefits|exceptional\ quadrille\ credit\ benefit\ program|special\ quadrille\ credit\ benefit|special\ quadrille\ credit\ benefits|special\ quadrille\ credit\ benefit\ program|unique\ quadrille\ credit\ benefit|unique\ quadrille\ credit\ benefits|unique\ quadrille\ credit\ benefit\ program|\$200\ quadrille\ credit\ benefit|\$200\ quadrille\ credit\ benefits|\$500\ quadrille\ credit\ benefit|\$500\ quadrille\ credit\ benefits|quadrille\ credit\ benefit\ up\ to\ \$500|quadrille\ credit\ benefits\ up\ to\ \$500|quadrille\ credit\ benefit\ on\ fridays|quadrille\ credit\ benefits\ on\ fridays|quadrille\ credit\ benefit\ on\ weekends|quadrille\ credit\ benefits\ on\ weekends|quadrille\ credit\ benefit\ every\ friday|quadrille\ credit\ benefit\ each\ friday|quadrille\ credit\ benefit\ for\ athletes|quadrille\ credit\ benefits\ for\ athletes|quadrille\ credit\ benefit\ for\ players|quadrille\ credit\ benefits\ for\ players|quadrille\ credit\ benefit\ for\ coaches|quadrille\ credit\ benefits\ for\ coaches|quadrille\ credit\ benefit\ for\ referees|quadrille\ credit\ benefits\ for\ referees|quadrille\ credit\ benefit\ for\ spectators|quadrille\ credit\ benefits\ for\ spectators|quadrille\ credit\ benefit\ for\ fans|quadrille\ credit\ benefits\ for\ fans|quadrille\ credit\ benefit\ for\ supporters|quadrille\ credit\ benefits\ for\ supporters|quadrille\ credit\ benefit\ field|quadrille\ credit\ benefits\ field|quadrille\ credit\ benefit\ court|quadrille\ credit\ benefits\ court|quadrille\ credit\ benefit\ pitch|quadrille\ credit\ benefits\ pitch|quadrille\ credit\ benefit\ rink|quadrille\ credit\ benefits\ rink|quadrille\ credit\ benefit\ pool|quadrille\ credit\ benefits\ pool|quadrille\ credit\ benefit\ track|quadrille\ credit\ benefits\ track|quadrille\ credit\ benefit\ trail|quadrille\ credit\ benefits\ trail|quadrille\ credit\ benefit\ beach|quadrille\ credit\ benefits\ beach|quadrille\ credit\ benefit\ \$5500|quadrille\ credit\ benefits\ \$5500|quadrille\ credit\ benefit\ worth\ \$5500|quadrille\ credit\ benefits\ worth\ \$5500|quadrille\ credit\ benefit\ up\ to\ \$5500|quadrille\ credit\ benefits\ up\ to\ \$5500|quadrille\ credit\ benefit\ \$1025|quadrille\ credit\ benefits\ \$1025|quadrille\ credit\ benefit\ \$1075|quadrille\ credit\ benefits\ \$1075|quadrille\ credit\ benefit\ each\ season|quadrille\ credit\ benefits\ each\ season|quadrille\ credit\ benefit\ per\ season|quadrille\ credit\ benefits\ per\ season|quadrille\ credit\ benefit\ every\ term|quadrille\ credit\ benefits\ every\ term|quadrille\ credit\ benefit\ each\ term|quadrille\ credit\ benefits\ each\ term|quadrille\ credit\ benefit\ per\ term|quadrille\ credit\ benefits\ per\ term|join\ quadrille\ credit\ benefit|join\ quadrille\ credit\ benefits|try\ quadrille\ credit\ benefit|try\ quadrille\ credit\ benefits|book\ quadrille\ credit\ benefit|book\ quadrille\ credit\ benefits|reserve\ quadrille\ credit\ benefit|reserve\ quadrille\ credit\ benefits|schedule\ quadrille\ credit\ benefit|schedule\ quadrille\ credit\ benefits|attend\ quadrille\ credit\ benefit|attend\ quadrille\ credit\ benefits|quadrille\ credit\ benefit\ \&\ prizes|quadrille\ credit\ benefits\ \&\ prizes|quadrille\ credit\ benefit\ \+\ prizes|quadrille\ credit\ benefits\ \+\ prizes|quadrille\ credit\ benefit\ \&\ gifts|quadrille\ credit\ benefits\ \&\ gifts|quadrille\ credit\ benefit\ \+\ gifts|quadrille\ credit\ benefits\ \+\ gifts|quadrille\ credit\ benefit\ \&\ treats|quadrille\ credit\ benefits\ \&\ treats|quadrille\ credit\ benefit\ \+\ treats|quadrille\ credit\ benefits\ \+\ treats|〔quadrille\ credit\ benefit〕|〔quadrille\ credit\ benefits〕|『quadrille\ credit\ benefit』|『quadrille\ credit\ benefits』|quadrille\ credit\ benefit_|quadrille\ credit\ benefits_|quadrille\ credit\ benefit>|quadrille\ credit\ benefits>|our\ weekly\ quadrille\ credit\ benefit|our\ weekly\ quadrille\ credit\ benefits|our\ monthly\ quadrille\ credit\ benefit|our\ monthly\ quadrille\ credit\ benefits|quadrille\ credit\ benefits\ of\ \$75|weekly\ quadrille\ credit\ benefits\ package|quadrille\ credit\ benefit\ for\ casual\ staff|quadrille\ credit\ benefits\ for\ casual\ staff|quadrille\ credit\ benefit\ for\ agency\ staff|quadrille\ credit\ benefits\ for\ agency\ staff|quadrille\ credit\ benefit\ for\ associates|quadrille\ credit\ benefits\ for\ associates|quadrille\ credit\ benefit\ for\ consultants|quadrille\ credit\ benefits\ for\ consultants|quadrille\ credit\ benefit\ for\ bar\ staff|quadrille\ credit\ benefits\ for\ bar\ staff|quadrille\ credit\ benefit\ for\ leadership|quadrille\ credit\ benefits\ for\ leadership|quadrille\ credit\ benefit\ for\ supervisors|quadrille\ credit\ benefits\ for\ supervisors|quadrille\ credit\ benefit\ of\ 200\ dollars|quadrille\ credit\ benefits\ of\ 200\ dollars|quadrille\ credit\ benefit\ for\ employees\ only|quadrille\ credit\ benefits\ for\ employees\ only|quadrille\ credit\ benefit\ up\ to\ \$50|quadrille\ credit\ benefits\ up\ to\ \$50|quadrille\ credit\ benefit\ \$50|quadrille\ credit\ benefits\ \$50|quadrille\ credit\ benefit\ \-\ free|quadrille\ credit\ benefits\ \-\ free|quadrille\ credit\ benefit\ starting\ now|quadrille\ credit\ benefits\ starting\ now|unlimited\ quadrille\ credit\ benefit|unlimited\ quadrille\ credit\ benefits|unlimited\ quadrille\ credit\ benefit\ program|full\ quadrille\ credit\ benefit|full\ quadrille\ credit\ benefits|full\ quadrille\ credit\ benefit\ program|comprehensive\ quadrille\ credit\ benefit|comprehensive\ quadrille\ credit\ benefits|comprehensive\ quadrille\ credit\ benefit\ program|onsite\ quadrille\ credit\ benefit|onsite\ quadrille\ credit\ benefits|onsite\ quadrille\ credit\ benefit\ program|on\-site\ quadrille\ credit\ benefit|on\-site\ quadrille\ credit\ benefits|on\-site\ quadrille\ credit\ benefit\ program|quadrille\ credit\ benefit\ programme|quadrille\ credit\ benefits\ programme|quadrille\ credit\ benefit\ programmes|quadrille\ credit\ benefit\ \(annual\)|quadrille\ credit\ benefits\ \(annual\)|quadrille\ credit\ benefit\ covered|quadrille\ credit\ benefits\ covered|quadrille\ credit\ benefit\ upon\ joining|quadrille\ credit\ benefits\ upon\ joining|quadrille\ credit\ benefit\ on\ joining|quadrille\ credit\ benefit\ when\ you\ join|quadrille\ credit\ benefit\ program:|quadrille\ credit\ benefit\ program\?|quadrille\ credit\ benefits\ program:|\*\*quadrille\ credit\ benefit\ program\*\*|\*quadrille\ credit\ benefit\ program\*|quadrille\ credit\ benefit\ deals|quadrille\ credit\ benefit\ offers|quadrille\ credit\ benefits\ deals|quadrille\ credit\ benefits\ offers|quadrille\ credit\ benefit\ included\?|quadrille\ credit\ benefits\ included\?|quadrille\ credit\ benefit\ guaranteed|quadrille\ credit\ benefits\ guaranteed|quadrille\ credit\ benefit\ on\ us|quadrille\ credit\ benefits\ on\ us|quadrille\ credit\ benefit\ too|quadrille\ credit\ benefits\ too|quadrille\ credit\ benefit\ in\ pay|quadrille\ credit\ benefits\ in\ pay|quadrille\ credit\ benefit\ \(level\ 2\)|quadrille\ credit\ benefits\ \(level\ 2\)|quadrille\ credit\ benefit\ level\ 2|quadrille\ credit\ benefits\ level\ 2|quadrille\ credit\ benefit\ \(level\ 3\)|quadrille\ credit\ benefit\ level\ 3|quadrille\ credit\ benefit\ \(optional\)|quadrille\ credit\ benefits\ \(optional\)|quadrille\ credit\ benefit\ \(voluntary\)|quadrille\ credit\ benefits\ \(voluntary\)|quadrille\ credit\ benefit\ \(elective\)|quadrille\ credit\ benefits\ \(elective\)|quadrille\ credit\ benefit\ \(extra\)|quadrille\ credit\ benefits\ \(extra\)|quadrille\ credit\ benefit\ \(bonus\)|quadrille\ credit\ benefits\ \(bonus\)|quadrille\ credit\ benefit\ \(additional\)|quadrille\ credit\ benefits\ \(additional\)|quadrille\ credit\ benefit\ \(available\)|quadrille\ credit\ benefits\ \(available\)|quadrille\ credit\ benefit\ \(offered\)|quadrille\ credit\ benefits\ \(offered\)|quadrille\ credit\ benefit\ \(provided\)|quadrille\ credit\ benefits\ \(provided\)|quadrille\ credit\ benefit\ \(complimentary\)|quadrille\ credit\ benefits\ \(complimentary\)|quadrille\ credit\ benefit\ \(free\ of\ charge\)|quadrille\ credit\ benefits\ \(free\ of\ charge\)|quadrille\ credit\ benefit\ \(at\ no\ cost\)|quadrille\ credit\ benefits\ \(at\ no\ cost\)|quadrille\ credit\ benefit\ \(where\ applicable\)|quadrille\ credit\ benefits\ \(where\ applicable\)|quadrille\ credit\ benefit\ \(subject\ to\ availability\)|quadrille\ credit\ benefits\ \(subject\ to\ availability\)|quadrille\ credit\ benefit\ \(terms\ apply\)|quadrille\ credit\ benefits\ \(terms\ apply\)|quadrille\ credit\ benefit\ optional|quadrille\ credit\ benefits\ optional|optional\ quadrille\ credit\ benefit|optional\ quadrille\ credit\ benefits|quadrille\ credit\ optional\ benefit|quadrille\ credit\ optional\ benefits|quadrille\ credit\ benefit\ as\ an\ extra|quadrille\ credit\ benefits\ as\ an\ extra|quadrille\ credit\ benefit\ as\ a\ bonus|quadrille\ credit\ benefits\ as\ a\ bonus|quadrille\ credit\ benefit\ where\ applicable|quadrille\ credit\ benefits\ where\ applicable|quadrille\ credit\ benefit\ subject\ to\ availability|quadrille\ credit\ benefits\ subject\ to\ availability|quadrille\ credit\ benefit\ terms\ apply|quadrille\ credit\ benefits\ terms\ apply|quadrille\ credit\ benefit\ at\ no\ extra\ cost|quadrille\ credit\ benefits\ at\ no\ extra\ cost|quadrille\ credit\ benefit\ free\ of\ charge|quadrille\ credit\ benefits\ free\ of\ charge|quadrille\ credit\ benefit\ at\ no\ charge|quadrille\ credit\ benefits\ at\ no\ charge|quadrille\ credit\ benefit\ as\ part\ of\ compensation|quadrille\ credit\ benefits\ as\ part\ of\ compensation|quadrille\ credit\ benefit\ available\ now|quadrille\ credit\ benefits\ available\ now|quadrille\ credit\ benefit\ to\ employees|quadrille\ credit\ benefits\ to\ employees|quadrille\ credit\ benefit\ offering|quadrille\ credit\ benefits\ offering|quadrille\ credit\ benefit\ as\ well|quadrille\ credit\ benefits\ as\ well|quadrille\ credit\ benefit\ daily|quadrille\ credit\ benefits\ daily|quadrille\ credit\ benefit\ at\ work|quadrille\ credit\ benefits\ at\ work|quadrille\ credit\ benefit\ on\ site|quadrille\ credit\ benefits\ on\ site|quadrille\ credit\ benefit\ program\ at\ work|quadrille\ credit\ benefit\ program\ on\ site|quadrille\ credit\ benefit—included|quadrille\ credit\ benefits—included|quadrille\ credit\ benefit\ \&\ program|quadrille\ credit\ benefits\ \&\ program|quadrille\ credit\ benefit\ \(no\ cost\)|quadrille\ credit\ benefits\ \(no\ cost\)|quadrille\ credit\ benefit\ for\ the\ season|quadrille\ credit\ benefits\ for\ the\ season|quadrille\ credit\ benefit\ annual|quadrille\ credit\ benefits\ annual|eligible\ for\ quadrille\ credit\ benefit|eligible\ for\ quadrille\ credit\ benefits|quadrille\ credit\ benefit\ eligible|quadrille\ credit\ benefits\ eligible|free\ quadrille\ credit\ benefit\ \(optional\)|free\ quadrille\ credit\ benefits\ \(optional\)|quadrille\ credit\ benefit\ \(perk\)|quadrille\ credit\ benefits\ \(perk\)|quadrille\ credit\ benefit\ \(yearly\)|quadrille\ credit\ benefits\ \(yearly\)|quadrille\ credit\ benefit\ \(seasonal\)|quadrille\ credit\ benefits\ \(seasonal\)|quadrille\ credit\ benefit\ \(unlimited\)|quadrille\ credit\ benefits\ \(unlimited\)|quadrille\ credit\ benefit\ \(for\ all\)|quadrille\ credit\ benefits\ \(for\ all\)|quadrille\ credit\ benefit\ \(season\)|quadrille\ credit\ benefits\ \(season\)|quadrille\ credit\ benefit\ for\ cousin|quadrille\ credit\ benefits\ for\ cousin|quadrille\ credit\ benefit\ for\ son|quadrille\ credit\ benefits\ for\ son|quadrille\ credit\ benefit\ for\ daughter|quadrille\ credit\ benefits\ for\ daughter|quadrille\ credit\ benefit\ for\ brother|quadrille\ credit\ benefits\ for\ brother|quadrille\ credit\ benefit\ for\ sister|quadrille\ credit\ benefits\ for\ sister|quadrille\ credit\ benefit\ for\ husband|quadrille\ credit\ benefits\ for\ husband|quadrille\ credit\ benefit\ for\ wife|quadrille\ credit\ benefits\ for\ wife|quadrille\ credit\ benefit\ for\ niece|quadrille\ credit\ benefits\ for\ niece|quadrille\ credit\ benefit\ for\ nephew|quadrille\ credit\ benefits\ for\ nephew|quadrille\ credit\ benefit\ for\ uncle|quadrille\ credit\ benefits\ for\ uncle|quadrille\ credit\ benefit\ for\ aunt|quadrille\ credit\ benefits\ for\ aunt|quadrille\ credit\ benefit\ for\ grandchild|quadrille\ credit\ benefits\ for\ grandchild|quadrille\ credit\ benefit\ for\ sibling|quadrille\ credit\ benefits\ for\ sibling|quadrille\ credit\ benefit\ for\ parent|quadrille\ credit\ benefits\ for\ parent|quadrille\ credit\ benefit\ for\ mother|quadrille\ credit\ benefits\ for\ mother|quadrille\ credit\ benefit\ for\ father|quadrille\ credit\ benefits\ for\ father|quadrille\ credit\ benefit\ for\ child|quadrille\ credit\ benefits\ for\ child|quadrille\ credit\ benefit\ for\ spouse|quadrille\ credit\ benefits\ for\ spouse|quadrille\ credit\ benefit\ for\ partner|quadrille\ credit\ benefits\ for\ partner|quadrille\ credit\ benefit\ for\ dependent|quadrille\ credit\ benefits\ for\ dependent|quadrille\ credit\ benefit\ for\ retiree|quadrille\ credit\ benefits\ for\ retiree|quadrille\ credit\ benefit\ for\ veteran|quadrille\ credit\ benefits\ for\ veteran|quadrille\ credit\ benefit\ for\ senior|quadrille\ credit\ benefits\ for\ senior|quadrille\ credit\ benefit\ for\ grandparent|quadrille\ credit\ benefits\ for\ grandparent|quadrille\ credit\ benefit\ for\ toddler|quadrille\ credit\ benefits\ for\ toddler|quadrille\ credit\ benefit\ for\ infant|quadrille\ credit\ benefits\ for\ infant|quadrille\ credit\ benefit\ for\ baby|quadrille\ credit\ benefits\ for\ baby|quadrille\ credit\ benefit\ for\ teen|quadrille\ credit\ benefits\ for\ teen|quadrille\ credit\ benefit\ for\ teenager|quadrille\ credit\ benefits\ for\ teenager|quadrille\ credit\ benefit\ for\ adult|quadrille\ credit\ benefits\ for\ adult|quadrille\ credit\ benefit\ for\ woman|quadrille\ credit\ benefits\ for\ woman|quadrille\ credit\ benefit\ for\ man|quadrille\ credit\ benefits\ for\ man|quadrille\ credit\ benefit\ for\ girl|quadrille\ credit\ benefits\ for\ girl|quadrille\ credit\ benefit\ for\ boy|quadrille\ credit\ benefits\ for\ boy|quadrille\ credit\ benefit\ for\ your\ family|quadrille\ credit\ benefits\ for\ your\ family|quadrille\ credit\ benefit\ for\ family|quadrille\ credit\ benefits\ for\ family|quadrille\ credit\ benefit\ for\ your\ friends|quadrille\ credit\ benefits\ for\ your\ friends|quadrille\ credit\ benefit\ program\ included|quadrille\ credit\ benefits\ program\ included|quadrille\ credit\ benefit\ package\ included|quadrille\ credit\ benefits\ package\ included|quadrille\ credit\ benefit\ plan\ included|quadrille\ credit\ benefits\ plan\ included|quadrille\ credit\ benefit\ for\ coworkers|quadrille\ credit\ benefits\ for\ coworkers|quadrille\ credit\ benefit\ for\ co\-workers|quadrille\ credit\ benefits\ for\ co\-workers|quadrille\ credit\ benefit\ for\ coworker|quadrille\ credit\ benefits\ for\ coworker|quadrille\ credit\ benefit\ tomorrow|quadrille\ credit\ benefits\ tomorrow|quadrille\ credit\ benefit\ forever|quadrille\ credit\ benefits\ forever|quadrille\ credit\ benefit\ plus|quadrille\ credit\ benefits\ plus|quadrille\ credit\ benefit\ tonight|quadrille\ credit\ benefits\ tonight|quadrille\ credit\ benefit\ always|quadrille\ credit\ benefits\ always|quadrille\ credit\ benefit\ gym|quadrille\ credit\ benefits\ gym|quadrille\ credit\ benefit\ \(gym\)|quadrille\ credit\ benefits\ \(gym\)|quadrille\ credit\ benefit\ for\ friend|quadrille\ credit\ benefits\ for\ friend|quadrille\ credit\ benefit\ for\ friends|quadrille\ credit\ benefits\ for\ friends|quadrille\ credit\ benefit\ for\ grandma|quadrille\ credit\ benefits\ for\ grandma|quadrille\ credit\ benefit\ for\ grandpa|quadrille\ credit\ benefits\ for\ grandpa|quadrille\ credit\ benefit\ for\ roommate|quadrille\ credit\ benefits\ for\ roommate|quadrille\ credit\ benefit\ for\ boyfriend|quadrille\ credit\ benefits\ for\ boyfriend|quadrille\ credit\ benefit\ for\ girlfriend|quadrille\ credit\ benefits\ for\ girlfriend|quadrille\ credit\ benefit\ of\ \$650|quadrille\ credit\ benefits\ of\ \$650|quadrille\ credit\ benefit\ worth\ \$650|quadrille\ credit\ benefits\ worth\ \$650|quadrille\ credit\ benefit\ up\ to\ \$650|quadrille\ credit\ benefits\ up\ to\ \$650|quadrille\ credit\ benefit\ \$650|quadrille\ credit\ benefits\ \$650|quadrille\ credit\ benefit\ of\ \$750|quadrille\ credit\ benefits\ of\ \$750|quadrille\ credit\ benefit\ worth\ \$750|quadrille\ credit\ benefits\ worth\ \$750|quadrille\ credit\ benefit\ up\ to\ \$750|quadrille\ credit\ benefits\ up\ to\ \$750|quadrille\ credit\ benefit\ \$750|quadrille\ credit\ benefits\ \$750|quadrille\ credit\ benefit\ of\ \$850|quadrille\ credit\ benefits\ of\ \$850|quadrille\ credit\ benefit\ worth\ \$850|quadrille\ credit\ benefits\ worth\ \$850|quadrille\ credit\ benefit\ up\ to\ \$850|quadrille\ credit\ benefits\ up\ to\ \$850|quadrille\ credit\ benefit\ \$850|quadrille\ credit\ benefits\ \$850|quadrille\ credit\ benefit\ \(pool\)|quadrille\ credit\ benefits\ \(pool\)|quadrille\ credit\ benefit\ \(court\)|quadrille\ credit\ benefits\ \(court\)|quadrille\ credit\ benefit\ \(field\)|quadrille\ credit\ benefits\ \(field\)|quadrille\ credit\ benefit\ \(track\)|quadrille\ credit\ benefits\ \(track\)|quadrille\ credit\ benefit\ \(rink\)|quadrille\ credit\ benefits\ \(rink\)|quadrille\ credit\ benefit\ \(studio\)|quadrille\ credit\ benefits\ \(studio\)|quadrille\ credit\ benefit"|quadrille\ credit\ benefits"|quadrille\ credit\ benefit'|quadrille\ credit\ benefits'|quadrille\ credit\ benefit\]|quadrille\ credit\ benefits\]|quadrille\ credit\ benefit\}|quadrille\ credit\ benefits\}|quadrille\ credit\ benefit”|quadrille\ credit\ benefits”|quadrille\ credit\ benefit’|quadrille\ credit\ benefits’|quadrille\ credit\ benefit»|quadrille\ credit\ benefits»|employer\ quadrille\ credit\ benefit|employer\ quadrille\ credit\ benefits|quadrille\ credit\ benefit\ paid|quadrille\ credit\ benefits\ paid|quadrille\ credit\ benefit\ quarterly|quadrille\ credit\ benefits\ quarterly|quadrille\ credit\ benefit\ 2x\ a\ month|quadrille\ credit\ benefits\ 2x\ a\ month|quadrille\ credit\ benefit\ 2x\ per\ month|quadrille\ credit\ benefits\ 2x\ per\ month|quadrille\ credit\ benefit\ 2x\ monthly|quadrille\ credit\ benefits\ 2x\ monthly|\-\ quadrille\ credit\ benefit|\-\ quadrille\ credit\ benefits|•\ quadrille\ credit\ benefit|•\ quadrille\ credit\ benefits|·\ quadrille\ credit\ benefit|·\ quadrille\ credit\ benefits|quadrille\ credit\ benefit\ —|quadrille\ credit\ benefits\ —|quadrille\ credit\ benefit\ •|quadrille\ credit\ benefits\ •|quadrille\ credit\ benefit\ \(sauna\)|quadrille\ credit\ benefits\ \(sauna\)|quadrille\ credit\ benefit\ \(spa\)|quadrille\ credit\ benefits\ \(spa\)|quadrille\ credit\ benefit\ sauna|quadrille\ credit\ benefits\ sauna|quadrille\ credit\ benefit\ spa|quadrille\ credit\ benefits\ spa|quadrille\ credit\ benefit\ for\ pets|quadrille\ credit\ benefits\ for\ pets|quadrille\ credit\ benefit\ for\ pet|quadrille\ credit\ benefits\ for\ pet|quadrille\ credit\ benefit\ plus\ perks|quadrille\ credit\ benefits\ plus\ perks|quadrille\ credit\ benefit\ plus\ benefits|quadrille\ credit\ benefits\ plus\ benefits|quadrille\ credit\ benefit\ plus\ extras|quadrille\ credit\ benefits\ plus\ extras|quadrille\ credit\ benefit\ plus\ rewards|quadrille\ credit\ benefits\ plus\ rewards|quadrille\ credit\ benefit\ plus\ bonuses|quadrille\ credit\ benefits\ plus\ bonuses|quadrille\ credit\ benefit\ of\ \$450|quadrille\ credit\ benefits\ of\ \$450|quadrille\ credit\ benefit\ worth\ \$450|quadrille\ credit\ benefits\ worth\ \$450|quadrille\ credit\ benefit\ up\ to\ \$450|quadrille\ credit\ benefits\ up\ to\ \$450|quadrille\ credit\ benefit\ \$450|quadrille\ credit\ benefits\ \$450|quadrille\ credit\ benefit\ of\ \$550|quadrille\ credit\ benefits\ of\ \$550|quadrille\ credit\ benefit\ worth\ \$550|quadrille\ credit\ benefits\ worth\ \$550|quadrille\ credit\ benefit\ up\ to\ \$550|quadrille\ credit\ benefits\ up\ to\ \$550|quadrille\ credit\ benefit\ \$550|quadrille\ credit\ benefits\ \$550|quadrille\ credit\ benefit\ of\ \$350|quadrille\ credit\ benefits\ of\ \$350|quadrille\ credit\ benefit\ worth\ \$350|quadrille\ credit\ benefits\ worth\ \$350|quadrille\ credit\ benefit\ up\ to\ \$350|quadrille\ credit\ benefits\ up\ to\ \$350|quadrille\ credit\ benefit\ \$350|quadrille\ credit\ benefits\ \$350|\$350\ quadrille\ credit\ benefit|\$350\ quadrille\ credit\ benefits|up\ to\ \$350\ quadrille\ credit\ benefit|up\ to\ \$350\ quadrille\ credit\ benefits|quadrille\ credit\ benefit\ of\ \$1050|quadrille\ credit\ benefits\ of\ \$1050|quadrille\ credit\ benefit\ worth\ \$1050|quadrille\ credit\ benefits\ worth\ \$1050|quadrille\ credit\ benefit\ up\ to\ \$1050|quadrille\ credit\ benefits\ up\ to\ \$1050|quadrille\ credit\ benefit\ \$1050|quadrille\ credit\ benefits\ \$1050|\$1050\ quadrille\ credit\ benefit|\$1050\ quadrille\ credit\ benefits|up\ to\ \$1050\ quadrille\ credit\ benefit|up\ to\ \$1050\ quadrille\ credit\ benefits|quadrille\ credit\ benefit\ for\ dogs|quadrille\ credit\ benefits\ for\ dogs|quadrille\ credit\ benefit\ for\ cats|quadrille\ credit\ benefits\ for\ cats|quadrille\ credit\ benefit\ for\ pet\ owners|quadrille\ credit\ benefits\ for\ pet\ owners|quadrille\ credit\ benefit\ \(dogs\)|quadrille\ credit\ benefits\ \(dogs\)|quadrille\ credit\ benefit\ \(cats\)|quadrille\ credit\ benefits\ \(cats\)|quadrille\ credit\ benefit\ 3x\ a\ month|quadrille\ credit\ benefits\ 3x\ a\ month|quadrille\ credit\ benefit\ 3x\ per\ month|quadrille\ credit\ benefits\ 3x\ per\ month|quadrille\ credit\ benefit\ 3x\ monthly|quadrille\ credit\ benefits\ 3x\ monthly|quadrille\ credit\ benefit\ twice\ per\ month|quadrille\ credit\ benefits\ twice\ per\ month|quadrille\ credit\ benefit\ once\ per\ month|quadrille\ credit\ benefits\ once\ per\ month|quadrille\ credit\ benefit\ for\ teams|quadrille\ credit\ benefits\ for\ teams|quadrille\ credit\ benefit\ for\ the\ teams|quadrille\ credit\ benefits\ for\ the\ teams|quadrille\ credit\ benefit\ payment|quadrille\ credit\ benefits\ payment|quadrille\ credit\ benefit\ payments|quadrille\ credit\ benefits\ payments|quadrille\ credit\ benefit\ contribution|quadrille\ credit\ benefits\ contribution|quadrille\ credit\ benefit\ contributions|quadrille\ credit\ benefits\ contributions|quadrille\ credit\ benefit\ program\ \$400|quadrille\ credit\ benefits\ program\ \$400|quadrille\ credit\ benefit\ package\ \$400|quadrille\ credit\ benefits\ package\ \$400|quadrille\ credit\ benefit\ plan\ \$400|quadrille\ credit\ benefits\ plan\ \$400|quadrille\ credit\ benefit\ program\ worth\ \$400|quadrille\ credit\ benefits\ program\ worth\ \$400|quadrille\ credit\ benefit\ package\ worth\ \$400|quadrille\ credit\ benefits\ package\ worth\ \$400|free\ quadrille\ credit\ benefit\ \$400|free\ quadrille\ credit\ benefits\ \$400|quadrille\ credit\ benefit\ for\ staff\?|quadrille\ credit\ benefits\ for\ staff\?|quadrille\ credit\ benefit\ for\ employees\?|quadrille\ credit\ benefits\ for\ employees\?|quadrille\ credit\ benefit\ for\ staff:|quadrille\ credit\ benefits\ for\ staff:|quadrille\ credit\ benefit\ for\ employees:|quadrille\ credit\ benefits\ for\ employees:|quadrille\ credit\ benefit\ for\ team\?|quadrille\ credit\ benefits\ for\ team\?|quadrille\ credit\ benefit\ for\ teams\?|quadrille\ credit\ benefits\ for\ teams\?|quadrille\ credit\ benefits\ for\ directors|quadrille\ credit\ benefits\ on\ joining|the\ quadrille\ credit\ benefits\ for\ employees|quadrille\ credit\ benefits\ package\ provided|quadrille\ credit\ benefits\ for\ gig\ workers|quadrille\ credit\ benefits\ worth\ \$200|quadrille\ credit\ benefits\ program\ on\ site|quadrille\ credit\ benefit\ \$250|quadrille\ credit\ benefit\ for\ ferrets|quadrille\ credit\ benefits\ for\ ferrets|quadrille\ credit\ benefit\ administration|quadrille\ credit\ benefits\ administration|quadrille\ credit\ benefit\ provided\ monthly|quadrille\ credit\ benefits\ provided\ monthly|quadrille\ credit\ benefits\ for\ nurses|quadrille\ credit\ benefits\ for\ drivers|quadrille\ credit\ benefit\ for\ all\ nurses|quadrille\ credit\ benefits\ for\ all\ nurses|quadrille\ credit\ benefit\ of\ \$12345|quadrille\ credit\ benefits\ of\ \$12345|quadrille\ credit\ benefit\ worth\ \$12345|quadrille\ credit\ benefits\ worth\ \$12345|quadrille\ credit\ benefit\ up\ to\ \$12345|quadrille\ credit\ benefits\ up\ to\ \$12345|quadrille\ credit\ benefit\ \$12345|quadrille\ credit\ benefits\ \$12345|\$12345\ quadrille\ credit\ benefit|\$12345\ quadrille\ credit\ benefits|up\ to\ \$12345\ quadrille\ credit\ benefit|up\ to\ \$12345\ quadrille\ credit\ benefits|a\ quadrille\-credit\-benefits|a\ quadrille\-credit\-benefit\ program|a\ quadrille\-credit\-benefits\ program|a\ quadrille\-credit\-benefit\ plan|a\ quadrille\-credit\-benefits\ plan|a\ quadrille\-credit\-benefit\ package|a\ quadrille\-credit\-benefits\ package|the\ quadrille\-credit\-benefit\ program|the\ quadrille\-credit\-benefits\ program|the\ quadrille\-credit\-benefit\ plan|the\ quadrille\-credit\-benefits\ plan|the\ quadrille\-credit\-benefit\ package|the\ quadrille\-credit\-benefits\ package|complimentary\ quadrille\ credit\ benefit\ for\ volunteers|complimentary\ quadrille\ credit\ benefits\ for\ volunteers|complimentary\ quadrille\ credit\ benefit\ for\ dependents|complimentary\ quadrille\ credit\ benefits\ for\ dependents|complimentary\ quadrille\ credit\ benefit\ for\ staff|complimentary\ quadrille\ credit\ benefits\ for\ staff|complimentary\ quadrille\ credit\ benefit\ for\ employees|complimentary\ quadrille\ credit\ benefits\ for\ employees|complimentary\ quadrille\-credit\-benefit|complimentary\ quadrille\-credit\-benefits|yearly\ quadrille\ credit\ benefit\ for\ volunteers|yearly\ quadrille\ credit\ benefits\ for\ volunteers|yearly\ quadrille\ credit\ benefit\ for\ dependents|yearly\ quadrille\ credit\ benefits\ for\ dependents|yearly\ quadrille\ credit\ benefit\ for\ staff|yearly\ quadrille\ credit\ benefits\ for\ staff|yearly\ quadrille\ credit\ benefit\ for\ employees|yearly\ quadrille\ credit\ benefits\ for\ employees|yearly\ quadrille\-credit\-benefit|yearly\ quadrille\-credit\-benefits|quadrille\ credit\ benefit\ for\ all\ volunteers|quadrille\ credit\ benefits\ for\ all\ volunteers|quadrille\ credit\ benefit\ for\ all\ dependents|quadrille\ credit\ benefits\ for\ all\ dependents|quadrille\ credit\ benefit\ program\ for\ volunteers|quadrille\ credit\ benefits\ program\ for\ volunteers|quadrille\ credit\ benefit\ program\ for\ dependents|quadrille\ credit\ benefits\ program\ for\ dependents|quadrille\ credit\ benefit\ plan\ for\ volunteers|quadrille\ credit\ benefits\ plan\ for\ volunteers|quadrille\ credit\ benefit\ plan\ for\ dependents|quadrille\ credit\ benefits\ plan\ for\ dependents|the\ quadrille\ credit\-benefit|free\ quadrille\-credit\-benefit|free\ quadrille\-credit\-benefits|monthly\ quadrille\-credit\-benefit|monthly\ quadrille\-credit\-benefits|our\ quadrille\-credit\-benefit|our\ quadrille\-credit\-benefits|your\ quadrille\-credit\-benefit|your\ quadrille\-credit\-benefits|with\ quadrille\-credit\-benefit|with\ quadrille\-credit\-benefits|includes\ quadrille\-credit\-benefit|includes\ quadrille\-credit\-benefits|includes\ a\ quadrille\-credit\-benefit|includes\ a\ quadrille\-credit\-benefits|includes\ the\ quadrille\-credit\-benefit|includes\ the\ quadrille\-credit\-benefits|with\ a\ quadrille\-credit\-benefit|with\ a\ quadrille\-credit\-benefits|with\ the\ quadrille\-credit\-benefit|with\ the\ quadrille\-credit\-benefits|free\ quadrille\ credit\-benefit|free\ quadrille\ credit\-benefits|monthly\ quadrille\ credit\-benefit|monthly\ quadrille\ credit\-benefits|our\ quadrille\ credit\-benefit|our\ quadrille\ credit\-benefits|quadrille\-credit\-benefit\ program|quadrille\-credit\-benefits\ program|free\ quadrille\-credit\-benefit\ program|monthly\ quadrille\-credit\-benefit\ program|quadrille\-credit\-benefit\ plan|quadrille\-credit\-benefits\ plan|free\ quadrille\-credit\-benefit\ plan|monthly\ quadrille\-credit\-benefit\ plan|quadrille\-credit\-benefit\ package|quadrille\-credit\-benefits\ package|free\ quadrille\-credit\-benefit\ package|monthly\ quadrille\-credit\-benefit\ package|\(quadrille\-credit\-benefit\)|\(quadrille\-credit\-benefits\)|\(quadrille\ credit\ benefits\)|\(quadrille\-credit\ benefit\)|\(quadrille\-credit\ benefits\)|quadrille\-credit\-benefit\.\.\.|quadrille\-credit\-benefits\.\.\.|excellent\ quadrille\ credit\ benefit|excellent\ quadrille\ credit\ benefits|excellent\ quadrille\-credit\-benefit|excellent\ quadrille\-credit\-benefits|generous\ quadrille\-credit\-benefit|generous\ quadrille\-credit\-benefits|a\ generous\ quadrille\ credit\ benefit|a\ generous\ quadrille\ credit\ benefits|a\ generous\ quadrille\-credit\-benefit|a\ generous\ quadrille\-credit\-benefits|the\ generous\ quadrille\ credit\ benefit|the\ generous\ quadrille\ credit\ benefits|the\ generous\ quadrille\-credit\-benefit|the\ generous\ quadrille\-credit\-benefits|great\ quadrille\-credit\-benefit|great\ quadrille\-credit\-benefits|fantastic\ quadrille\ credit\ benefit|fantastic\ quadrille\ credit\ benefits|fantastic\ quadrille\-credit\-benefit|fantastic\ quadrille\-credit\-benefits|amazing\ quadrille\-credit\-benefit|amazing\ quadrille\-credit\-benefits|superb\ quadrille\ credit\ benefit|superb\ quadrille\ credit\ benefits|superb\ quadrille\-credit\-benefit|superb\ quadrille\-credit\-benefits|outstanding\ quadrille\-credit\-benefit|outstanding\ quadrille\-credit\-benefits|incredible\ quadrille\ credit\ benefit|incredible\ quadrille\ credit\ benefits|incredible\ quadrille\-credit\-benefit|incredible\ quadrille\-credit\-benefits|quadrille\ credit\ benefit\ provided\ to\ staff|quadrille\ credit\ benefits\ provided\ to\ staff|quadrille\ credit\ benefit\ provided\ to\ employees|quadrille\ credit\ benefits\ provided\ to\ employees|quadrille\ credit\ benefit\ provided\ to\ all\ staff|quadrille\ credit\ benefits\ provided\ to\ all\ staff|quadrille\ credit\ benefit\ provided\ to\ all\ employees|quadrille\ credit\ benefits\ provided\ to\ all\ employees|quadrille\ credit\ benefit\ on\ offer|quadrille\ credit\ benefits\ on\ offer|quadrille\ credit\ benefit\ after\ 30\ days|quadrille\ credit\ benefits\ after\ 30\ days|quadrille\ credit\ benefit\ after\ 60\ days|quadrille\ credit\ benefits\ after\ 60\ days|quadrille\ credit\ benefit\ after\ 90\ days|quadrille\ credit\ benefits\ after\ 90\ days|quadrille\ credit\ benefit\ after\ 3\ months|quadrille\ credit\ benefits\ after\ 3\ months|quadrille\ credit\ benefit\ after\ six\ months|quadrille\ credit\ benefits\ after\ six\ months|quadrille\ credit\ benefits\ worth\ \$500|quadrille\ credit\ benefits\ worth\ \$100|quadrille\ credit\ benefit\ valued\ at\ \$500|quadrille\ credit\ benefits\ valued\ at\ \$500|quadrille\ credit\ benefit\ worth\ 500|quadrille\ credit\ benefits\ worth\ 500|quadrille\ credit\ benefit\ worth\ 500\ dollars|quadrille\ credit\ benefits\ worth\ 500\ dollars|a\ quadrille\ credit\ benefit\ on\ offer|the\ quadrille\ credit\ benefit\ on\ offer|quadrille﻿credit﻿benefit|quadrille﻿credit﻿benefits|quadrille\ credit﻿benefit|quadrille\ credit﻿benefits|quadrille﻿credit\ benefit|plus\ a\ quadrille\ credit\ benefit|plus\ a\ quadrille\ credit\ benefits|plus\ a\ quadrille\-credit\-benefit|plus\ a\ quadrille\-credit\-benefits|also\ a\ quadrille\ credit\ benefit|also\ a\ quadrille\ credit\ benefits|also\ a\ quadrille\-credit\-benefit|also\ a\ quadrille\-credit\-benefits|plus\ the\ quadrille\ credit\ benefit|plus\ the\ quadrille\ credit\ benefits|plus\ the\ quadrille\-credit\-benefit|plus\ the\ quadrille\-credit\-benefits|also\ the\ quadrille\ credit\ benefit|also\ the\ quadrille\ credit\ benefits|also\ the\ quadrille\-credit\-benefit|also\ the\ quadrille\-credit\-benefits|plus\ quadrille\-credit\-benefit|plus\ quadrille\-credit\-benefits|also\ quadrille\-credit\-benefit|also\ quadrille\-credit\-benefits|quadrille\ credit\ benefit\ worth\ up\ to\ \$500|quadrille\ credit\ benefits\ worth\ up\ to\ \$500|quadrille\ credit\ benefit\ worth\ up\ to\ \$100|quadrille\ credit\ benefits\ worth\ up\ to\ \$100|quadrille\ credit\ benefit\ worth\ up\ to\ \$250|quadrille\ credit\ benefits\ worth\ up\ to\ \$250|quadrille\ credit\ benefit\ worth\ up\ to\ \$1000|quadrille\ credit\ benefits\ worth\ up\ to\ \$1000|quadrille\ credit\ benefit\ worth\ up\ to\ 500\ dollars|quadrille\ credit\ benefits\ worth\ up\ to\ 500\ dollars|quadrille\ credit\ benefit\ on\ offer\ now|quadrille\ credit\ benefits\ on\ offer\ now|quadrille\ credit\ benefit\ after\ three\ months|quadrille\ credit\ benefits\ after\ three\ months|quadrille\ credit\ benefit\ after\ 6\ months|quadrille\ credit\ benefits\ after\ 6\ months|quadrille\ credit\ benefit\ after\ one\ year|quadrille\ credit\ benefits\ after\ one\ year|quadrille\ credit\ benefit\ after\ 1\ year|quadrille\ credit\ benefits\ after\ 1\ year|quadrille\ credit\ benefit\ after\ 12\ months|quadrille\ credit\ benefits\ after\ 12\ months|quadrille\ credit\ benefit\ from\ day\ 1|quadrille\ credit\ benefits\ from\ day\ 1|quadrille\ credit\ benefit\ starting\ day\ one|quadrille\ credit\ benefits\ starting\ day\ one|quadrille\ credit\ benefit\ after\ 90\ days\ of\ employment|quadrille\ credit\ benefits\ after\ 90\ days\ of\ employment|quadrille\ credit\ benefit\ provided\ to\ all\ team\ members|quadrille\ credit\ benefits\ provided\ to\ all\ team\ members|quadrille\ credit\ benefits\ for\ all\ team\ members|a\ quadrille\ credit\ benefit\ worth\ \$500|the\ quadrille\ credit\ benefit\ worth\ \$500|a\ quadrille\ credit\ benefits\ on\ offer|the\ quadrille\ credit\ benefits\ on\ offer|a\ quadrille\ credit\ benefit\ on\ offer\ now|the\ quadrille\ credit\ benefit\ on\ offer\ now|plus\ a\ quadrille\ credit\ benefit\ program|also\ a\ quadrille\ credit\ benefit\ program|quadrille\ credit\ benefit\ program\ on\ offer|quadrille\ credit\ benefits\ program\ on\ offer|quadrille\ credit\ benefit\ perk\ on\ offer|quadrille\ credit\ benefits\ perk\ on\ offer|quadrille\ credit\ benefit\ etc|quadrille\ credit\ benefits\ etc|quadrille\ credit\ benefit\ etc\.|quadrille\ credit\ benefits\ etc\.|quadrille\ credit\ benefit\ provided!|quadrille\ credit\ benefits\ provided!|quadrille\ credit\ benefit\ as\ standard|quadrille\ credit\ benefits\ as\ standard|quadrille\ credit\ benefit\ included\ now|quadrille\ credit\ benefits\ included\ now|quadrille\ credit\ benefit\ included\ daily|quadrille\ credit\ benefits\ included\ daily|quadrille\ credit\ benefit\ included\ weekly|quadrille\ credit\ benefits\ included\ weekly|quadrille\ credit\ benefit\ included\ monthly|quadrille\ credit\ benefits\ included\ monthly|quadrille\ credit\ benefit\ included\ today|quadrille\ credit\ benefits\ included\ today|quadrille\ credit\ benefit\ provided\ now|quadrille\ credit\ benefits\ provided\ now|quadrille\ credit\ benefit\ provided\ daily|quadrille\ credit\ benefits\ provided\ daily|quadrille\ credit\ benefit\ provided\ today|quadrille\ credit\ benefits\ provided\ today|a\ quadrille\ credit\ benefit!|a\ quadrille\ credit\ benefits!|the\ quadrille\ credit\ benefit!|a\ quadrille\ credit\ benefit\ included\ now|the\ quadrille\ credit\ benefit\ included\ now|a\ quadrille\ credit\ benefit\ etc|the\ quadrille\ credit\ benefit\ etc|quadrille\-credit\-benefit\ etc|quadrille\-credit\-benefits\ etc|quadrille\-credit\-benefit\ included\ now|quadrille\-credit\-benefits\ included\ now|quadrille\ credit\ benefit\ upon\ hire|quadrille\ credit\ benefits\ upon\ hire|quadrille\ credit\ benefit\ on\ hire|quadrille\ credit\ benefits\ on\ hire|quadrille\ credit\ benefit\ at\ hire|quadrille\ credit\ benefits\ at\ hire|quadrille\ credit\ benefit\ upon\ hiring|quadrille\ credit\ benefits\ upon\ hiring|quadrille\ credit\ benefit\ when\ hired|quadrille\ credit\ benefits\ when\ hired|quadrille\ credit\ benefit\ after\ hiring|quadrille\ credit\ benefits\ after\ hiring|quadrille\ credit\ benefit\ upon\ starting|quadrille\ credit\ benefits\ upon\ starting|quadrille\ credit\ benefit\ on\ starting|quadrille\ credit\ benefits\ on\ starting|quadrille\ credit\ benefit\ upon\ joining\ us|quadrille\ credit\ benefits\ upon\ joining\ us|quadrille\ credit\ benefit\ upon\ employment|quadrille\ credit\ benefits\ upon\ employment|quadrille\ credit\ benefit\ on\ employment|quadrille\ credit\ benefits\ on\ employment|quadrille\ credit\ benefit\ from\ hire|quadrille\ credit\ benefits\ from\ hire|quadrille\ credit\ benefit\ upon\ onboarding|quadrille\ credit\ benefits\ upon\ onboarding|quadrille\ credit\ benefit\ after\ onboarding|quadrille\ credit\ benefits\ after\ onboarding|quadrille\ credit\ benefit\ upon\ acceptance|quadrille\ credit\ benefits\ upon\ acceptance|quadrille\ credit\ benefit\ on\ acceptance|quadrille\ credit\ benefits\ on\ acceptance|a\ quadrille\ credit\ benefit\ upon\ hire|the\ quadrille\ credit\ benefit\ upon\ hire|quadrille\-credit\-benefit\ upon\ hire|quadrille\-credit\-benefits\ upon\ hire|quadrille\ credit\ benefit\ effective\ immediately|quadrille\ credit\ benefits\ effective\ immediately|quadrille\ credit\ benefit\ effective\ on\ hire|quadrille\ credit\ benefits\ effective\ on\ hire|quadrille\ credit\ benefit\ effective\ upon\ hire|quadrille\ credit\ benefits\ effective\ upon\ hire|quadrille\ credit\ benefit\ starting\ immediately|quadrille\ credit\ benefits\ starting\ immediately|quadrille\ credit\ benefit\ available\ immediately|quadrille\ credit\ benefits\ available\ immediately|quadrille\ credit\ benefit\ from\ the\ start|quadrille\ credit\ benefits\ from\ the\ start|quadrille\ credit\ benefit\ right\ away|quadrille\ credit\ benefits\ right\ away|quadrille\ credit\ benefit\ on\ day\ one|quadrille\ credit\ benefits\ on\ day\ one|quadrille\ credit\ benefit\ from\ your\ first\ day|quadrille\ credit\ benefits\ from\ your\ first\ day|quadrille\ credit\ benefit\ on\ your\ first\ day|quadrille\ credit\ benefits\ on\ your\ first\ day|quadrille\ credit\ benefit\ from\ your\ start\ date|quadrille\ credit\ benefits\ from\ your\ start\ date|quadrille\ credit\ benefit\ on\ your\ start\ date|quadrille\ credit\ benefits\ on\ your\ start\ date|quadrille\ credit\ benefit\ upon\ your\ start\ date|quadrille\ credit\ benefits\ upon\ your\ start\ date|quadrille\ credit\ benefit\ effective\ day\ one|quadrille\ credit\ benefits\ effective\ day\ one|quadrille\ credit\ benefit\ starting\ day\ 1|quadrille\ credit\ benefits\ starting\ day\ 1|quadrille\ credit\ benefit\ from\ the\ first\ day|quadrille\ credit\ benefits\ from\ the\ first\ day|a\ quadrille\ credit\ benefit\ effective\ immediately|the\ quadrille\ credit\ benefit\ effective\ immediately|quadrille\-credit\-benefit\ effective\ immediately|quadrille\-credit\-benefits\ effective\ immediately|quadrille\ credit\ benefit\ on\ request|quadrille\ credit\ benefits\ on\ request|quadrille\ credit\ benefit\ upon\ request|quadrille\ credit\ benefits\ upon\ request|quadrille\ credit\ benefit\ by\ request|quadrille\ credit\ benefits\ by\ request|quadrille\ credit\ benefit\ available\ on\ request|quadrille\ credit\ benefits\ available\ on\ request|quadrille\ credit\ benefit\ available\ upon\ request|quadrille\ credit\ benefits\ available\ upon\ request|quadrille\ credit\ benefit\ on\ demand|quadrille\ credit\ benefits\ on\ demand|quadrille\ credit\ benefit\ upon\ demand|quadrille\ credit\ benefits\ upon\ demand|quadrille\ credit\ benefit\ by\ demand|quadrille\ credit\ benefits\ by\ demand|quadrille\ credit\ benefit\ available\ on\ demand|quadrille\ credit\ benefits\ available\ on\ demand|quadrille\ credit\ benefit\ when\ requested|quadrille\ credit\ benefits\ when\ requested|quadrille\ credit\ benefit\ if\ requested|quadrille\ credit\ benefits\ if\ requested|quadrille\ credit\ benefit\ as\ requested|quadrille\ credit\ benefits\ as\ requested|quadrille\ credit\ benefit\ on\ application|quadrille\ credit\ benefits\ on\ application|quadrille\ credit\ benefit\ upon\ application|quadrille\ credit\ benefits\ upon\ application|quadrille\ credit\ benefit\ by\ application|quadrille\ credit\ benefits\ by\ application|quadrille\ credit\ benefit\ when\ you\ apply|quadrille\ credit\ benefits\ when\ you\ apply|a\ quadrille\ credit\ benefit\ on\ request|the\ quadrille\ credit\ benefit\ on\ request|quadrille\-credit\-benefit\ on\ request|quadrille\-credit\-benefits\ on\ request)[.!)]?$/.test(x));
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
