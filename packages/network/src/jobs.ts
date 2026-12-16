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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:sumo\ ticket\ benefit|sumo\ ticket\ benefit\ program|sumo\ ticket\ provided\ benefit|sumo\ ticket\ allowance\ benefit|sumo\ ticket\ stipend\ benefit|sumo\ ticket\ coverage\ benefit|sumo\ ticket\ perk\ benefit\ program|sumo\ ticket\ access\ benefit\ program|sumo\ ticket\ benefit\ provided|employee\ sumo\ ticket\ benefit|sumo\ ticket\ benefit\ program\ provided|sumo\ ticket\ benefits|sumo\ ticket\ benefit\ included|sumo\ ticket\ benefit\ package|includes\ sumo\ ticket\ benefit|free\ sumo\ ticket\ benefit|sumo\ ticket\ benefit\-program|sumo\-ticket\ benefit\-program|sumo\ ticket\ benefit\ plan|sumo\ ticket\ benefit\ offered|sumo\ ticket\ benefits\ program|sumo\ ticket\-benefit|sumo\-ticket\ benefit|sumo\-ticket\-benefit|sumo\ ticket\-benefit\ program|sumo\ ticket\ benefits\ package|employee\ sumo\ ticket\ benefits|sumo\ ticket\ benefits\ included|sumo\-ticket\ benefits|sumo\ ticket\ benefits\ plan|sumo\ ticket\ benefits\ offered|includes\ sumo\ ticket\ benefits|free\ sumo\ ticket\ benefits|a\ sumo\ ticket\ benefit|the\ sumo\ ticket\ benefit|\(sumo\ ticket\ benefit\)|sumo\ ticket\ benefit\?|sumo\ ticket\ benefit:|sumo\ ticket\ benefits\ program\ provided|sumo–ticket\ benefit|a\ sumo\ ticket\ benefits|the\ sumo\ ticket\ benefits|free\ sumo\ ticket\ benefits\ program|includes\ sumo\ ticket\ benefit\ program|free\ sumo\ ticket\ benefit\ program|sumo\ ticket\ benefit\ available|sumo\ ticket\ benefits\ available|employee\ sumo\ ticket\ benefits\ program|our\ sumo\ ticket\ benefit|with\ sumo\ ticket\ benefit|sumo\ ticket–benefit|sumo\ ticket\ benefit\ for\ employees|sumo\ ticket\ benefits\ for\ employees|sumo\ ticket\ benefit\ for\ all\ employees|sumo\ ticket\ benefits\ for\ all\ employees|sumo\ ticket\ benefit\ for\ staff|sumo\ ticket\ benefits\ for\ staff|sumo\ ticket\ benefit\ for\ all\ staff|sumo\ ticket\ benefits\ for\ all\ staff|sumo—ticket\ benefit|sumo\ ticket—benefit|sumo—ticket\ benefits|sumo\ ticket—benefits|sumo–ticket\ benefits|sumo\ ticket–benefits|sumo\ ticket\-benefits|sumo\-ticket\-benefits|sumo\ ticket\-benefits\ program|sumo\-ticket\ benefits\ program|sumo\-ticket\ benefit\ program|sumo\-ticket\ benefit\ plan|sumo\-ticket\ benefits\ plan|sumo\ ticket\ benefit\ programs|sumo\ ticket\ benefits\ programs|sumo\ ticket\ benefits\-program|sumo–ticket\ benefit\ program|sumo—ticket\ benefit\ program|a\ sumo\ ticket\ benefit\ program|the\ sumo\ ticket\ benefit\ program|a\ sumo\ ticket\ benefits\ program|sumo–ticket–benefit|sumo–ticket–benefits|sumo—ticket—benefit|sumo\ ticket\ benefit\ for\ team|sumo\ ticket\ benefits\ for\ team|sumo\ ticket\ benefit\ for\ the\ team|sumo\ ticket\ benefits\ for\ the\ team|including\ sumo\ ticket\ benefit|including\ sumo\ ticket\ benefits|includes\ a\ sumo\ ticket\ benefit|includes\ the\ sumo\ ticket\ benefit|including\ a\ sumo\ ticket\ benefit|including\ the\ sumo\ ticket\ benefit|your\ sumo\ ticket\ benefit|sumo\ ticket\ benefit\ packages|sumo\ ticket\ benefit\ plans|sumo\ ticket\ benefits\ packages|sumo\ ticket\ benefits\ plans|sumo\ ticket\ benefit\ for\ everyone|sumo\ ticket\ benefits\ for\ everyone|sumo\ ticket\ benefit\ for\ members|sumo\ ticket\ benefit\ for\ workers|sumo—ticket—benefits|sumo\ ticket\ benefit\ for\ team\ members|sumo\ ticket\ benefits\ for\ team\ members|sumo\ ticket\ benefit\ for\ the\ team\ members|sumo\ ticket\ benefit\ for\ all\ team\ members|sumo\ ticket\ benefit\ for\ colleagues|sumo\ ticket\ benefits\ for\ colleagues|sumo\ ticket\ benefit\ for\ teammates|sumo\ ticket\ benefits\ for\ teammates|sumo\ ticket\ benefits\ for\ workers|sumo\ ticket\ benefit\ for\ all\ workers|sumo\ ticket\ benefit\ for\ personnel|sumo\ ticket\ benefits\ for\ personnel|sumo\ ticket\ benefits\ for\ all\ workers|sumo\ ticket\ benefit\ for\ all\ colleagues|sumo\ ticket\ benefits\ for\ all\ colleagues|sumo\ ticket\ benefit\ for\ all\ teammates|sumo\ ticket\ benefits\ for\ all\ teammates|sumo\ ticket\ benefit\ for\ all\ personnel|sumo\ ticket\ benefits\ for\ all\ personnel|sumo\ ticket\ benefits\ for\ all\ members|sumo\ ticket\ benefit\ for\ all\ members|sumo\ ticket\ benefit\ program\ for\ employees|sumo\ ticket\ benefits\ program\ for\ employees|sumo\ ticket\ benefit\ plan\ for\ staff|sumo\ ticket\ benefits\ plan\ for\ staff|sumo\ ticket\ benefit\ program\ for\ staff|sumo\ ticket\ benefit\ plan\ for\ employees|sumo\ ticket\ benefits\ program\ for\ staff|sumo\ ticket\ benefits\ plan\ for\ employees|sumo\ ticket\ benefit\ for\ our\ staff|sumo\ ticket\ benefits\ for\ our\ staff|sumo\ ticket\ benefit\ for\ our\ team|sumo\ ticket\ benefits\ for\ our\ team|sumo\ ticket\ benefit\ for\ our\ employees|employee\ sumo\ ticket\ benefit\ program|employee\ sumo\ ticket\ benefit\ plan|employees\ sumo\ ticket\ benefit\ program|staff\ sumo\ ticket\ benefit\ program|monthly\ sumo\ ticket\ benefit|monthly\ sumo\ ticket\ benefits|monthly\ sumo\ ticket\ benefit\ program|monthly\ sumo\ ticket\ benefits\ program|monthly\ sumo\ ticket\ benefit\ plan|monthly\ sumo\ ticket\ benefits\ plan|free\ sumo\ ticket\ benefit\ plan|free\ sumo\ ticket\ benefits\ plan|sumo\ ticket\ benefit\ plan\ provided|sumo\ ticket\ benefits\ plan\ provided|sumo\ ticket\ benefit\ package\ provided|our\ sumo\ ticket\ benefits|sumo\-ticket\ benefit\ for\ staff|sumo\-ticket\ benefits\ for\ staff|sumo\-ticket\ benefit\ for\ employees|sumo\-ticket\ benefit\ for\ team|sumo\-ticket\ benefit\ for\ all\ employees|sumo\-ticket\ benefit\ for\ all\ staff|sumo\ ticket\ benefit\ for\ contractors|sumo\ ticket\ benefits\ for\ contractors|sumo\ ticket\ benefit\ scheme|sumo\ ticket\ benefits\ scheme|a\ sumo\-ticket\-benefit|a\ sumo\-ticket\ benefit|a\ sumo\ ticket\-benefit|the\ sumo\-ticket\-benefit|the\ sumo\-ticket\ benefits|the\ sumo\ ticket\-benefits|the\ sumo\-ticket\-benefits|sumo\-ticket\ benefits\ programs|sumo\-ticket\-benefits\ programs|sumo\ ticket\-benefits\ programs|annual\ sumo\ ticket\ benefit|annual\ sumo\ ticket\ benefits|annual\ sumo\ ticket\ benefit\ program|annual\ sumo\ ticket\ benefit\ plan|sumo\ ticket\ benefit\ for\ interns|sumo\ ticket\ benefits\ for\ interns|sumo\ ticket\ benefit\ program\ for\ interns|generous\ sumo\ ticket\ benefit|generous\ sumo\ ticket\ benefits|sumo\ ticket\ benefit\ for\ you|sumo\ ticket\ benefits\ for\ you|with\ a\ sumo\ ticket\ benefit|with\ a\ sumo\ ticket\ benefits|sumo\ ticket\ benefit\ program\ for\ team|sumo\ ticket\ benefits\ program\ for\ team|sumo\ ticket\ benefit\ plan\ for\ team|sumo\ ticket\ benefits\ plan\ for\ team|sumo\ ticket\ benefit\ program\ for\ the\ team|sumo\ ticket\ benefit\ plan\ for\ the\ team|sumo\ ticket\ benefit\ program\ for\ our\ team|sumo\ ticket\ benefit\ plan\ for\ our\ team|sumo\ ticket\ benefit\ package\ for\ team|sumo\ ticket\ benefits\ package\ for\ team|sumo\ ticket\ benefit\ programs\ for\ team|sumo\ ticket\ benefit\ plans\ for\ team|sumo\ ticket\ benefit\ for\ new\ hires|sumo\ ticket\ benefits\ for\ new\ hires|sumo\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ sumo\ ticket\ benefit|quarterly\ sumo\ ticket\ benefits|quarterly\ sumo\ ticket\ benefit\ program|quarterly\ sumo\ ticket\ benefit\ plan|sumo\ tickets\ benefit|sumo\ tickets\ benefits|sumo\ ticket\ benefit\ monthly|sumo\ ticket\ benefits\ monthly|wellness\ sumo\ ticket\ benefit|sumo\ ticket\ benefit\.\.\.|sumo\ ticket\ benefit\ program\ for\ all\ employees|sumo\ ticket\ benefit\ plan\ for\ all\ staff|sumo\ ticket\ benefit\ package\ for\ employees|sumo\ ticket\ benefit\ program\ for\ contractors|sumo\ ticket\ benefit\ scheme\ for\ employees|sumo\ ticket\ benefit\ available\ for\ employees|sumo\ ticket\ benefit\ included\ for\ staff|sumo\ ticket\ benefit\ stipend|sumo\ ticket\ benefit\ of\ \$100|sumo\ ticket\ benefits\ program\ for\ all\ employees|sumo\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ sumo\ ticket\ benefit|free\ monthly\ sumo\ ticket\ benefits|monthly\ free\ sumo\ ticket\ benefit|free\ weekly\ sumo\ ticket\ benefit|free\ annual\ sumo\ ticket\ benefit|free\ quarterly\ sumo\ ticket\ benefit|weekly\ sumo\ ticket\ benefit|weekly\ sumo\ ticket\ benefits|daily\ sumo\ ticket\ benefit|daily\ sumo\ ticket\ benefits|generous\ sumo\ ticket\ benefit\ program|generous\ sumo\ ticket\ benefits\ program|generous\ sumo\ ticket\ benefit\ plan|generous\ sumo\ ticket\ benefit\ package|monthly\ sumo\ ticket\ benefit\ package|monthly\ sumo\ ticket\ benefits\ package|annual\ sumo\ ticket\ benefit\ package|quarterly\ sumo\ ticket\ benefit\ package|weekly\ sumo\ ticket\ benefit\ package|monthly\ sumo\ ticket\ stipend\ benefit|sumo\ ticket\ benefit\ entitlement|sumo\ ticket\ benefits\ entitlement|sumo\ ticket\ benefit\ offer|sumo\ ticket\ benefits\ offer|sumo\ ticket\ benefit\ perk|sumo\ ticket\ benefits\ perk|sumo\ ticket\ benefit\ available\ for\ staff|sumo\ ticket\ benefit\ \(included\)|sumo\ ticket\ benefits\ \(included\)|free\ sumo\ ticket\ benefit\ for\ staff|free\ sumo\ ticket\ benefits\ for\ staff|free\ sumo\ ticket\ benefit\ for\ employees|free\ sumo\ ticket\ benefits\ for\ employees|free\ sumo\ ticket\ benefit\ for\ team|free\ sumo\ ticket\ benefit\ for\ all\ staff|free\ sumo\ ticket\ benefit\ for\ our\ staff|free\ sumo\ ticket\ benefit\ for\ our\ team|our\ sumo\ ticket\ benefit\ program|our\ sumo\ ticket\ benefits\ program|our\ sumo\ ticket\ benefit\ plan|our\ sumo\ ticket\ benefits\ plan|our\ sumo\ ticket\ benefit\ package|our\ sumo\ ticket\ benefits\ package|your\ sumo\ ticket\ benefit\ program|your\ sumo\ ticket\ benefit\ plan|sumo\ ticket\ benefit\ for\ remote\ staff|sumo\ ticket\ benefits\ for\ remote\ staff|sumo\ ticket\ benefit\ for\ remote\ employees|sumo\ ticket\ benefits\ for\ remote\ employees|sumo\ ticket\ benefit\ for\ remote\ team|sumo\ ticket\ benefit\ for\ remote\ workers|sumo\ ticket\ benefit\ for\ remote\ team\ members|remote\ sumo\ ticket\ benefit|remote\ sumo\ ticket\ benefits|remote\ sumo\ ticket\ benefit\ program|sumo\ ticket\ benefit\ for\ hybrid\ staff|sumo\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ sumo\ ticket\ benefit|sumo\ ticket\ benefit\ for\ on\-site\ staff|staff\ sumo\ ticket\ benefit|staff\ sumo\ ticket\ benefits|sumo\ ticket\ benefit\ schemes|sumo\ ticket\ benefits\ schemes|sumo\ ticket\ benefit\ of\ \$50|sumo\ ticket\ benefits\ of\ \$50|sumo\ ticket\ benefit\ of\ \$25|sumo\ ticket\ benefit\ of\ \$200|monthly\ free\ sumo\ ticket\ benefits|free\ monthly\ sumo\ ticket\ benefit\ program|with\ sumo\ ticket\ benefits|with\ the\ sumo\ ticket\ benefit|with\ the\ sumo\ ticket\ benefits|our\ sumo\ ticket\ benefit\ for\ staff|our\ sumo\ ticket\ benefits\ for\ staff|our\ sumo\ ticket\ benefit\ for\ employees|our\ sumo\ ticket\ benefit\ for\ team|your\ sumo\ ticket\ benefit\ for\ staff|sumo\ ticket\ benefits\ provided|sumo\ ticket\ benefit\ provided\ for\ staff|weekly\ sumo\ ticket\ benefit\ program|weekly\ sumo\ ticket\ benefits\ program|weekly\ sumo\ ticket\ benefit\ plan|daily\ sumo\ ticket\ benefit\ program|sumo\ ticket\ benefit\ for\ part\-timers|sumo\ ticket\ benefits\ for\ part\-timers|sumo\ ticket\ benefit\ for\ part\-time\ staff|sumo\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ sumo\ ticket\ benefit|complimentary\ sumo\ ticket\ benefits|sumo\ ticket\ benefit\ for\ vendors|sumo\ ticket\ benefits\ for\ vendors|sumo\ ticket\ benefit\ onsite|sumo\ ticket\ benefits\ onsite|sumo\ ticket\ benefit\ on\-site|sumo\ ticket\ benefit\ for\ seasonal\ staff|sumo\ ticket\ benefits\ for\ seasonal\ staff|sumo\ ticket\ benefit\ for\ temporary\ staff|sumo\ ticket\ benefits\ for\ temporary\ staff|sumo\ ticket\ benefit\ for\ contract\ staff|sumo\ ticket\ benefits\ for\ contract\ staff|sumo\ ticket\ benefits\ for\ on\-site\ staff|sumo\ ticket\ benefits\ for\ on\-site\ employees|sumo\ ticket\ benefits\ for\ hybrid\ staff|sumo\ ticket\ benefits\ for\ hybrid\ employees|sumo\ ticket\ benefit\ for\ hybrid\ team|sumo\ ticket\ benefits\ for\ hybrid\ team|sumo\ ticket\ benefits\ for\ remote\ workers|sumo\ ticket\ benefit\ for\ on\-site\ team|sumo\ ticket\ benefits\ for\ on\-site\ team|sumo\ ticket\ benefit\ for\ on\-site\ workers|sumo\ ticket\ benefits\ for\ on\-site\ workers|sumo\ ticket\ benefit\ included\ for\ everyone|sumo\ ticket\ benefits\ included\ for\ everyone|sumo\ ticket\ benefit\ \(free\)|sumo\ ticket\ benefits\ \(free\)|sumo\ ticket\ benefit\ for\ seasonal\ employees|sumo\ ticket\ benefit\ for\ temporary\ employees|seasonal\ sumo\ ticket\ benefit|temporary\ sumo\ ticket\ benefit|sumo\ ticket\ benefit\ for\ seasonal\ workers|sumo\ ticket\ benefits\ for\ seasonal\ workers|sumo\ ticket\ benefit\ for\ contract\ workers|sumo\ ticket\ benefits\ for\ contract\ workers|sumo\ ticket\ benefit\ for\ hybrid\ workers|sumo\ ticket\ benefits\ for\ hybrid\ workers|sumo\ ticket\ benefit\ options|sumo\ ticket\ benefits\ options|sumo\ ticket\ benefit\ option|sumo\ ticket\ benefit\ for\ volunteers|sumo\ ticket\ benefits\ for\ volunteers|sumo\ ticket\ benefits\?|sumo\ ticket\ benefits:|sumo\ ticket\ benefits\.|sumo\ ticket\ benefits!|sumo\ ticket\ benefits\)|sumo\ ticket\ benefit\ included\ for\ all|employees\ sumo\ ticket\ benefit|employees\ sumo\ ticket\ benefits|a\ sumo\ ticket\ benefit\ for\ employees|a\ sumo\ ticket\ benefit\ for\ staff|the\ sumo\ ticket\ benefit\ for\ employees|the\ sumo\ ticket\ benefit\ for\ staff|sumo\ ticket\ benefit\ for\ the\ whole\ team|sumo\ ticket\ benefits\ for\ the\ whole\ team|sumo\ ticket\ benefit\ for\ everybody|sumo\ ticket\ benefits\ for\ everybody|paid\ sumo\ ticket\ benefit|paid\ sumo\ ticket\ benefits|sumo\ ticket\ benefit\ reimbursement|sumo\ ticket\ benefits\ reimbursement|sumo\ ticket\ benefit\ for\ new\ staff|sumo\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ sumo\ ticket\ benefit|includes\ generous\ sumo\ ticket\ benefit|sumo\ ticket\ benefit\ for\ new\ employees|sumo\ ticket\ benefits\ for\ new\ employees|sumo\ ticket\ benefit\ for\ all|sumo\ ticket\ benefits\ for\ all|sumo\ ticket\ benefit\ for\ the\ staff|sumo\ ticket\ benefits\ for\ the\ staff|sumo\ ticket\ benefit\ for\ the\ employees|sumo\ ticket\ benefits\ for\ the\ employees|sumo\ ticket\ benefit\ for\ people|sumo\ ticket\ benefits\ for\ people|sumo\ ticket\ benefit\ for\ the\ office|sumo\ ticket\ benefits\ for\ the\ office|offers\ sumo\ ticket\ benefit|offers\ sumo\ ticket\ benefits|sumo\ ticket\ benefit\ at\ no\ cost|sumo\ ticket\ benefits\ at\ no\ cost|sumo\ ticket\ benefit\ annually|sumo\ ticket\ benefits\ annually|sumo\ ticket\ benefit\ yearly|sumo\ ticket\ benefits\ yearly|sumo\ ticket\ benefit\ for\ staff\ members|sumo\ ticket\ benefits\ for\ staff\ members|sumo\ ticket\ benefit\ of\ \$75|sumo\ ticket\ benefit\ of\ \$150|sumo\ ticket\ benefit\ of\ \$1000|yearly\ sumo\ ticket\ benefit|yearly\ sumo\ ticket\ benefits|we\ offer\ a\ sumo\ ticket\ benefit|we\ offer\ sumo\ ticket\ benefit|sumo\ ticket\ benefit\ applies|sumo\ ticket\ benefits\ apply|sumo\ ticket\ benefit\ eligibility|sumo\ ticket\ benefits\ eligibility|sumo\ ticket\ benefit\ for\ freelancers|sumo\ ticket\ benefits\ for\ freelancers|sumo\ ticket\ benefit\ for\ gig\ workers|sumo\ ticket\ benefit\ for\ shift\ workers|sumo\ ticket\ benefit\ for\ night\ staff|sumo\ ticket\ benefit\ for\ weekend\ staff|sumo\ ticket\ benefit\ for\ hourly\ staff|sumo\ ticket\ benefit\ for\ managers|sumo\ ticket\ benefit\ for\ directors|sumo\ ticket\ benefit\ for\ drivers|sumo\ ticket\ benefit\ for\ nurses|sumo\ ticket\ benefit\ for\ trainees|sumo\ ticket\ benefit\ for\ part\-time\ workers|sumo\ ticket\ benefits\ for\ part\-time\ workers|sumo\ ticket\ benefit\ for\ full\-time\ workers|sumo\ ticket\ benefits\ for\ full\-time\ workers|sumo\ ticket\ benefit\ for\ our\ contractors|sumo\ ticket\ benefits\ for\ our\ contractors|sumo\ ticket\ benefit\ of\ \$250|sumo\ ticket\ benefit\ of\ \$300|sumo\ ticket\ benefit\ worth\ \$100|sumo\ ticket\ benefit\ worth\ \$500|sumo\ ticket\ benefit\ up\ to\ \$100|sumo\ ticket\ benefits\ up\ to\ \$100|sumo\ ticket\ benefit\ \(monthly\)|sumo\ ticket\ benefits\ \(monthly\)|sumo\ ticket\ benefit\ \(remote\)|sumo\ ticket\ benefit\ \(for\ employees\)|sumo\ ticket\ benefit\ subsidy|sumo\ ticket\ benefit\ discount|sumo\ ticket\ benefit\ voucher|subsidized\ sumo\ ticket\ benefit|subsidized\ sumo\ ticket\ benefits|company\ sumo\ ticket\ benefit|company\ sumo\ ticket\ benefits|sumo\ ticket\ benefit\ –\ program|sumo\ ticket\ benefit\ –\ included|sumo\ ticket\ benefit!!|sumo\ ticket\ benefits!!|sumo\ ticket\ benefit!\?|sumo\ ticket\ benefit\ for\ students|sumo\ ticket\ benefits\ for\ students|sumo\ ticket\ benefit\ for\ learners|sumo\ ticket\ benefits\ for\ learners|sumo\ ticket\ benefit\ for\ pupils|sumo\ ticket\ benefit\ for\ teachers|sumo\ ticket\ benefit\ for\ parents|sumo\ ticket\ benefit\ for\ graduates|sumo\ ticket\ benefit\ for\ alumni|sumo\ ticket\ benefit\ for\ a\ student|student\ sumo\ ticket\ benefit|student\ sumo\ ticket\ benefits|sumo\ ticket\ benefit\ credit|sumo\ ticket\ benefits\ credit|sumo\ ticket\ benefit\ credits|sumo\ ticket\ benefit\ worth\ \$250|sumo\ ticket\ benefits\ worth\ \$250|sumo\ ticket\ benefit\ worth\ \$50|sumo\ ticket\ benefit\ worth\ \$200|sumo\ ticket\ benefit\ worth\ \$75|sumo\ ticket\ benefit\ worth\ \$150|sumo\ ticket\ benefit\ of\ \$500|sumo\ ticket\ benefits\ of\ \$500|sumo\ ticket\ benefit\ up\ to\ \$250|sumo\ ticket\ benefits\ up\ to\ \$250|sumo\ ticket\ benefit\ allowance|sumo\ ticket\ benefits\ allowance|sumo\ ticket\ benefit\ cashback|sumo\ ticket\ benefit\ rebate|sumo\ ticket\ benefit\ refund|sumo\ ticket\ benefit\-programs|sumo\ ticket\ benefits\-programs|sumo\ ticket\ benefit\-plans|sumo\ ticket\ benefit\-packages|sumo\ ticket\ benefit–program|sumo\ ticket\ benefit–programs|sumo\ ticket\ benefit–plan|sumo\ ticket\ benefit–plans|sumo\ ticket\ benefit–package|sumo\ ticket\ benefit–packages|sumo\ ticket\ benefits–program|sumo\ ticket\ benefits–programs|sumo\ ticket\ benefit—program|sumo\ ticket\ benefit—programs|sumo\ ticket\ benefit—plan|sumo\ ticket\ benefit—package|sumo\ ticket\ benefit\ \(staff\)|sumo\ ticket\ benefits\ \(staff\)|sumo\ ticket\ benefit\ \(employees\)|sumo\ ticket\ benefit\ \(team\)|sumo\ ticket\ benefit\ \(all\ staff\)|sumo\ ticket\ benefit\ \(everyone\)|sumo\ ticket\ benefit\ \(for\ staff\)|no\ sumo\ ticket\ benefit|no\ sumo\ ticket\ benefits|sumo\ ticket\ benefit\ policy|sumo\ ticket\ benefits\ policy|sumo\ ticket\ benefit\ policies|sumo\ ticket\ benefits–plan|sumo\ ticket\ benefits–plans|sumo\ ticket\ benefits–package|sumo\ ticket\ benefits–packages|sumo\ ticket\ benefits—program|sumo\ ticket\ benefits—programs|sumo\ ticket\ benefits—plan|sumo\ ticket\ benefits—plans|sumo\ ticket\ benefits—package|sumo\ ticket\ benefits—packages|sumo\ ticket\ benefit—plans|sumo\ ticket\ benefit—packages|sumo\ ticket\ benefit\-perk|sumo\ ticket\ benefit\-perks|sumo\ ticket\ benefits\-perk|sumo\ ticket\ benefit\-scheme|sumo\ ticket\ benefit\-schemes|sumo\ ticket\ benefit\-option|sumo\ ticket\ benefit\-options|sumo\ ticket\ benefit\-policy|sumo\ ticket\ benefit\-policies|sumo\ ticket\ benefit\-entitlement|sumo\ ticket\ benefit\-reimbursement|sumo\ ticket\ benefit\-stipend|sumo\ ticket\ benefit\-allowance|a\ sumo\ ticket\ benefit\ plan|a\ sumo\ ticket\ benefit\ plans|a\ sumo\ ticket\ benefit\ package|a\ sumo\ ticket\ benefit\ packages|a\ sumo\ ticket\ benefits\ plan|a\ sumo\ ticket\ benefits\ package|a\ sumo\ ticket\ benefit\ perk|a\ sumo\ ticket\ benefit\ scheme|a\ sumo\ ticket\ benefit\ policy|the\ sumo\ ticket\ benefit\ plan|the\ sumo\ ticket\ benefit\ package|the\ sumo\ ticket\ benefits\ plan|the\ sumo\ ticket\ benefits\ package|the\ sumo\ ticket\ benefit\ perk|the\ sumo\ ticket\ benefit\ scheme|sumo\ ticket\ benefit\ today|sumo\ ticket\ benefits\ today|sumo\ ticket\ benefit\ now|sumo\ ticket\ benefits\ now|sumo\ ticket\ benefit\ plan\ today|sumo\ ticket\ benefit\ program\ today|sumo\ ticket\ benefit\ of\ \$400|sumo\ ticket\ benefits\ of\ \$400|sumo\ ticket\ benefit\ worth\ \$400|sumo\ ticket\ benefits\ worth\ \$400|sumo\ ticket\ benefit\ up\ to\ \$400|sumo\ ticket\ benefits\ up\ to\ \$400|sumo\ ticket\ benefit\ of\ \$600|sumo\ ticket\ benefits\ of\ \$600|sumo\ ticket\ benefit\ worth\ \$600|sumo\ ticket\ benefits\ worth\ \$600|sumo\ ticket\ benefit\ up\ to\ \$600|sumo\ ticket\ benefits\ up\ to\ \$600|sumo\ ticket\ benefit\ of\ \$800|sumo\ ticket\ benefits\ of\ \$800|sumo\ ticket\ benefit\ worth\ \$800|sumo\ ticket\ benefits\ worth\ \$800|sumo\ ticket\ benefit\ up\ to\ \$800|sumo\ ticket\ benefits\ up\ to\ \$800|sumo\ ticket\ benefit\ for\ dads|sumo\ ticket\ benefits\ for\ dads|sumo\ ticket\ benefit\ for\ fathers|sumo\ ticket\ benefits\ for\ fathers|sumo\ ticket\ benefits\ for\ parents|sumo\ ticket\ benefit\ for\ crew|sumo\ ticket\ benefits\ for\ crew|sumo\ ticket\ benefit\ for\ aides|sumo\ ticket\ benefits\ for\ aides|sumo\ ticket\ benefit\ for\ temps|sumo\ ticket\ benefits\ for\ temps|sumo\ ticket\ benefit\ for\ helpers|sumo\ ticket\ benefits\ for\ helpers|sumo\ ticket\ benefit\ for\ apprentices|sumo\ ticket\ benefits\ for\ apprentices|sumo\ ticket\ benefit\ for\ applicants|sumo\ ticket\ benefits\ for\ applicants|sumo\ ticket\ benefit\ for\ candidates|sumo\ ticket\ benefits\ for\ candidates|sumo\ ticket\ benefit\ for\ executives|sumo\ ticket\ benefits\ for\ executives|sumo\ ticket\ benefit\ bonus|sumo\ ticket\ benefits\ bonus|sumo\ ticket\ benefit\ grant|sumo\ ticket\ benefits\ grant|sumo\ ticket\ benefit\ points|sumo\ ticket\ benefits\ points|sumo\ ticket\ benefit\ reward|sumo\ ticket\ benefits\ reward|sumo\ ticket\ benefit\ coverage|sumo\ ticket\ benefits\ coverage|sumo\ ticket\ benefit\ fund|sumo\ ticket\ benefits\ fund|sumo\ ticket\ benefit\ support|sumo\ ticket\ benefits\ support|additional\ sumo\ ticket\ benefit|additional\ sumo\ ticket\ benefits|extra\ sumo\ ticket\ benefit|extra\ sumo\ ticket\ benefits|sumo\ ticket\ benefit\ \$400|sumo\ ticket\ benefits\ \$400|sumo\ ticket\ benefit\ \$600|sumo\ ticket\ benefits\ \$600|sumo\ ticket\ benefit\ \$800|sumo\ ticket\ benefits\ \$800|sumo\ ticket\ benefit\ \$900|sumo\ ticket\ benefits\ \$900|sumo\ ticket\ benefit\ of\ \$900|sumo\ ticket\ benefits\ of\ \$900|sumo\ ticket\ benefit\ worth\ \$900|sumo\ ticket\ benefits\ worth\ \$900|sumo\ ticket\ benefit\ up\ to\ \$900|sumo\ ticket\ benefits\ up\ to\ \$900|sumo\ ticket\ benefit\ for\ moms|sumo\ ticket\ benefits\ for\ moms|sumo\ ticket\ benefit\ for\ mothers|sumo\ ticket\ benefits\ for\ mothers|sumo\ ticket\ benefit\ for\ kids|sumo\ ticket\ benefits\ for\ kids|sumo\ ticket\ benefit\ for\ children|sumo\ ticket\ benefits\ for\ children|sumo\ ticket\ benefit\ for\ seniors|sumo\ ticket\ benefits\ for\ seniors|sumo\ ticket\ benefit\ for\ retirees|sumo\ ticket\ benefits\ for\ retirees|sumo\ ticket\ benefit\ for\ veterans|sumo\ ticket\ benefits\ for\ veterans|sumo\ ticket\ benefit\ for\ spouses|sumo\ ticket\ benefits\ for\ spouses|sumo\ ticket\ benefit\ for\ partners|sumo\ ticket\ benefits\ for\ partners|sumo\ ticket\ benefit\ for\ families|sumo\ ticket\ benefits\ for\ families|sumo\ ticket\ benefit\ for\ dependents|sumo\ ticket\ benefits\ for\ dependents|sumo\ ticket\ benefit\ card|sumo\ ticket\ benefits\ card|sumo\ ticket\ benefit\ pass|sumo\ ticket\ benefits\ pass|sumo\ ticket\ benefit\ access|sumo\ ticket\ benefits\ access|sumo\ ticket\ benefit\ entry|sumo\ ticket\ benefits\ entry|sumo\ ticket\ benefit\ \$1000|sumo\ ticket\ benefits\ \$1000|sumo\ ticket\ benefit\ worth\ \$1000|sumo\ ticket\ benefits\ worth\ \$1000|sumo\ ticket\ benefit\ up\ to\ \$1000|sumo\ ticket\ benefits\ up\ to\ \$1000|sumo\ ticket\ benefit\ \$125|sumo\ ticket\ benefits\ \$125|sumo\ ticket\ benefit\ \$175|sumo\ ticket\ benefits\ \$175|sumo\ ticket\ benefit\ for\ grandparents|sumo\ ticket\ benefits\ for\ grandparents|sumo\ ticket\ benefit\ for\ toddlers|sumo\ ticket\ benefits\ for\ toddlers|sumo\ ticket\ benefit\ for\ infants|sumo\ ticket\ benefits\ for\ infants|sumo\ ticket\ benefit\ for\ babies|sumo\ ticket\ benefits\ for\ babies|sumo\ ticket\ benefit\ for\ teens|sumo\ ticket\ benefits\ for\ teens|sumo\ ticket\ benefit\ for\ teenagers|sumo\ ticket\ benefits\ for\ teenagers|sumo\ ticket\ benefit\ for\ adults|sumo\ ticket\ benefits\ for\ adults|sumo\ ticket\ benefit\ for\ women|sumo\ ticket\ benefits\ for\ women|sumo\ ticket\ benefit\ for\ men|sumo\ ticket\ benefits\ for\ men|sumo\ ticket\ benefit\ for\ girls|sumo\ ticket\ benefits\ for\ girls|sumo\ ticket\ benefit\ for\ boys|sumo\ ticket\ benefits\ for\ boys|sumo\ ticket\ benefit\ ticket|sumo\ ticket\ benefits\ ticket|sumo\ ticket\ benefits\ voucher|sumo\ ticket\ benefit\ membership|sumo\ ticket\ benefits\ membership|sumo\ ticket\ benefit\ subscription|sumo\ ticket\ benefits\ subscription|sumo\ ticket\ benefit\ \$1500|sumo\ ticket\ benefits\ \$1500|sumo\ ticket\ benefit\ worth\ \$1500|sumo\ ticket\ benefits\ worth\ \$1500|sumo\ ticket\ benefit\ up\ to\ \$1500|sumo\ ticket\ benefits\ up\ to\ \$1500|sumo\ ticket\ benefit\ \$225|sumo\ ticket\ benefits\ \$225|sumo\ ticket\ benefit\ \$275|sumo\ ticket\ benefits\ \$275|sumo\ ticket\ benefit\ is\ included|sumo\ ticket\ benefits\ are\ included|sumo\ ticket\ benefit\ is\ provided|sumo\ ticket\ benefits\ are\ provided|sumo\ ticket\ benefit\ \-\ included|sumo\ ticket\ benefits\ \-\ included|sumo\ ticket\ benefit\ \-\ provided|sumo\ ticket\ benefits\ \-\ provided|a\ monthly\ sumo\ ticket\ benefit|a\ monthly\ sumo\ ticket\ benefits|the\ monthly\ sumo\ ticket\ benefit|sumo\ ticket\ benefit\ per\ month|sumo\ ticket\ benefits\ per\ month|sumo\ ticket\ benefit\ per\ year|sumo\ ticket\ benefits\ per\ year|sumo\ ticket\ benefit\ \(worth\ \$100\)|sumo\ ticket\ benefits\ \(worth\ \$100\)|sumo\ ticket\ benefit\ \&\ more|sumo\ ticket\ benefits\ \&\ more|sumo\ ticket\ benefit\ from\ day\ one|sumo\ ticket\ benefits\ from\ day\ one|sumo\ ticket\ benefit\ for\ every\ employee|sumo\ ticket\ benefits\ for\ every\ employee|sumo\ ticket\ benefit\ for\ each\ employee|sumo\ ticket\ benefits\ for\ each\ employee|sumo\ ticket\ benefit\ for\ every\ worker|sumo\ ticket\ benefits\ for\ every\ worker|sumo\ ticket\ benefit\ for\ each\ worker|sumo\ ticket\ benefits\ for\ each\ worker|sumo\ ticket\ benefit\ for\ employee|sumo\ ticket\ benefits\ for\ employee|sumo\ ticket\ benefit\ for\ worker|sumo\ ticket\ benefits\ for\ worker|sumo\ ticket\ benefit\ for\ all\ the\ staff|sumo\ ticket\ benefits\ for\ all\ the\ staff|sumo\ ticket\ benefit\ for\ all\ the\ employees|sumo\ ticket\ benefits\ for\ all\ the\ employees|sumo\ ticket\ benefit\ perks|sumo\ ticket\ benefits\ perks|sumo\ ticket\ benefit\ weekly|sumo\ ticket\ benefits\ weekly|sumo\ ticket\ benefit\ \$700|sumo\ ticket\ benefits\ \$700|sumo\ ticket\ benefit\ \$500|sumo\ ticket\ benefits\ \$500|sumo\ ticket\ benefit\ worth\ \$950|sumo\ ticket\ benefits\ worth\ \$950|sumo\ ticket\ benefit\ worth\ \$700|sumo\ ticket\ benefits\ worth\ \$700|sumo\ ticket\ benefit\ up\ to\ \$700|sumo\ ticket\ benefits\ up\ to\ \$700|sumo\ ticket\ benefit\ for\ sons|sumo\ ticket\ benefits\ for\ sons|sumo\ ticket\ benefit\ for\ daughters|sumo\ ticket\ benefits\ for\ daughters|sumo\ ticket\ benefit\ for\ siblings|sumo\ ticket\ benefits\ for\ siblings|sumo\ ticket\ benefit\ for\ brothers|sumo\ ticket\ benefits\ for\ brothers|sumo\ ticket\ benefit\ for\ sisters|sumo\ ticket\ benefits\ for\ sisters|sumo\ ticket\ benefit\ for\ husbands|sumo\ ticket\ benefits\ for\ husbands|sumo\ ticket\ benefit\ for\ wives|sumo\ ticket\ benefits\ for\ wives|sumo\ ticket\ benefit\ for\ grandchildren|sumo\ ticket\ benefits\ for\ grandchildren|sumo\ ticket\ benefit\ for\ nieces|sumo\ ticket\ benefits\ for\ nieces|sumo\ ticket\ benefit\ for\ nephews|sumo\ ticket\ benefits\ for\ nephews|sumo\ ticket\ benefit\ for\ uncles|sumo\ ticket\ benefits\ for\ uncles|sumo\ ticket\ benefit\ for\ aunts|sumo\ ticket\ benefits\ for\ aunts|sumo\ ticket\ benefit\ for\ cousins|sumo\ ticket\ benefits\ for\ cousins|sumo\ ticket\ benefit\ wallet|sumo\ ticket\ benefits\ wallet|sumo\ ticket\ benefit\ gift|sumo\ ticket\ benefits\ gift|sumo\ ticket\ benefit\ coupon|sumo\ ticket\ benefits\ coupon|sumo\ ticket\ benefit\ deal|sumo\ ticket\ benefits\ deal|sumo\ ticket\ benefit\ credit\ card|sumo\ ticket\ benefits\ credit\ card|sumo\ ticket\ benefit\ gift\ card|sumo\ ticket\ benefits\ gift\ card|sumo\ ticket\ benefit\ \$2000|sumo\ ticket\ benefits\ \$2000|sumo\ ticket\ benefit\ worth\ \$2000|sumo\ ticket\ benefits\ worth\ \$2000|sumo\ ticket\ benefit\ up\ to\ \$2000|sumo\ ticket\ benefits\ up\ to\ \$2000|sumo\ ticket\ benefit\ \$325|sumo\ ticket\ benefits\ \$325|sumo\ ticket\ benefit\ \$375|sumo\ ticket\ benefits\ \$375|sumo\ ticket\ benefit…|sumo\ ticket\ benefits…|sumo\ ticket\ benefit\ …|sumo\ ticket\ benefits\ …|sumo\ ticket\ benefit\-|sumo\ ticket\ benefits\-|sumo\ ticket\ benefit\ \-|sumo\ ticket\ benefits\ \-|sumo\ ticket\ benefit–|sumo\ ticket\ benefits–|sumo\ ticket\ benefit—|sumo\ ticket\ benefits—|sumo\ ticket\ benefit\ wallet\ for\ employees|sumo\ ticket\ benefits\ wallet\ for\ employees|sumo\ ticket\ benefit\ wallet\ for\ staff|sumo\ ticket\ benefits\ wallet\ for\ staff|sumo\ ticket\ benefit\ for\ in\-laws|sumo\ ticket\ benefits\ for\ in\-laws|sumo\ ticket\ benefit\ for\ stepchildren|sumo\ ticket\ benefits\ for\ stepchildren|sumo\ ticket\ benefit\ for\ stepkids|sumo\ ticket\ benefits\ for\ stepkids|sumo\ ticket\ benefit\ for\ foster\ children|sumo\ ticket\ benefits\ for\ foster\ children|sumo\ ticket\ benefit\ for\ adopted\ children|sumo\ ticket\ benefits\ for\ adopted\ children|sumo\ ticket\ benefit\ for\ godchildren|sumo\ ticket\ benefits\ for\ godchildren|sumo\ ticket\ benefit\ for\ grandsons|sumo\ ticket\ benefits\ for\ grandsons|sumo\ ticket\ benefit\ for\ granddaughters|sumo\ ticket\ benefits\ for\ granddaughters|sumo\ ticket\ benefit\ for\ great\-grandchildren|sumo\ ticket\ benefits\ for\ great\-grandchildren|sumo\ ticket\ benefit\ for\ parents\-in\-law|sumo\ ticket\ benefits\ for\ parents\-in\-law|sumo\ ticket\ benefit\ for\ mothers\-in\-law|sumo\ ticket\ benefits\ for\ mothers\-in\-law|sumo\ ticket\ benefit\ for\ fathers\-in\-law|sumo\ ticket\ benefits\ for\ fathers\-in\-law|sumo\ ticket\ benefit\ for\ sisters\-in\-law|sumo\ ticket\ benefits\ for\ sisters\-in\-law|sumo\ ticket\ benefit\ for\ brothers\-in\-law|sumo\ ticket\ benefits\ for\ brothers\-in\-law|sumo\ ticket\ benefit\ check|sumo\ ticket\ benefits\ check|sumo\ ticket\ benefit\ payout|sumo\ ticket\ benefits\ payout|sumo\ ticket\ benefit\ app|sumo\ ticket\ benefits\ app|sumo\ ticket\ benefit\ portal|sumo\ ticket\ benefits\ portal|sumo\ ticket\ benefit\ account|sumo\ ticket\ benefits\ account|sumo\ ticket\ benefit\ balance|sumo\ ticket\ benefits\ balance|sumo\ ticket\ benefit\ \$2500|sumo\ ticket\ benefits\ \$2500|sumo\ ticket\ benefit\ worth\ \$2500|sumo\ ticket\ benefits\ worth\ \$2500|sumo\ ticket\ benefit\ up\ to\ \$2500|sumo\ ticket\ benefits\ up\ to\ \$2500|sumo\ ticket\ benefit\ \$100|sumo\ ticket\ benefits\ \$100|sumo\ ticket\ benefit\ \$425|sumo\ ticket\ benefits\ \$425|sumo\ ticket\ benefit\ \$475|sumo\ ticket\ benefits\ \$475|sumo\ ticket\ benefit\ each\ month|sumo\ ticket\ benefits\ each\ month|sumo\ ticket\ benefit\ every\ month|sumo\ ticket\ benefits\ every\ month|sumo\ ticket\ benefit\ each\ year|sumo\ ticket\ benefits\ each\ year|sumo\ ticket\ benefit\ every\ year|sumo\ ticket\ benefits\ every\ year|sumo\ ticket\ benefit\ each\ week|sumo\ ticket\ benefits\ each\ week|sumo\ ticket\ benefit\ every\ week|sumo\ ticket\ benefits\ every\ week|sumo\ ticket\ benefit\ each\ day|sumo\ ticket\ benefits\ each\ day|sumo\ ticket\ benefit\ every\ day|sumo\ ticket\ benefits\ every\ day|sumo\ ticket\ benefit\ per\ week|sumo\ ticket\ benefits\ per\ week|sumo\ ticket\ benefit\ per\ day|sumo\ ticket\ benefits\ per\ day|sumo\ ticket\ benefit;|sumo\ ticket\ benefits;|sumo\ ticket\ benefit,|sumo\ ticket\ benefits,|sumo\ ticket\ benefit\ check\ for\ employees|sumo\ ticket\ benefits\ check\ for\ employees|sumo\ ticket\ benefit\ account\ for\ staff|sumo\ ticket\ benefits\ account\ for\ staff|free\ sumo\ ticket\ benefits\ for\ all\ staff|free\ sumo\ ticket\ benefit\ for\ all\ employees|free\ sumo\ ticket\ benefits\ for\ all\ employees|free\ sumo\ ticket\ benefits\ for\ team|free\ sumo\ ticket\ benefit\ for\ volunteers|free\ sumo\ ticket\ benefits\ for\ volunteers|free\ sumo\ ticket\ benefit\ for\ workers|free\ sumo\ ticket\ benefits\ for\ workers|free\ sumo\ ticket\ benefit\ for\ everyone|free\ sumo\ ticket\ benefits\ for\ everyone|free\ sumo\ ticket\ benefit\ for\ team\ members|free\ sumo\ ticket\ benefits\ for\ team\ members|free\ sumo\ ticket\ benefit\ for\ colleagues|free\ sumo\ ticket\ benefits\ for\ colleagues|includes\ sumo\ ticket\ benefit\ for\ staff|includes\ sumo\ ticket\ benefits\ for\ staff|includes\ sumo\ ticket\ benefit\ for\ employees|includes\ sumo\ ticket\ benefits\ for\ employees|includes\ sumo\ ticket\ benefit\ for\ all\ staff|includes\ sumo\ ticket\ benefits\ for\ all\ staff|includes\ sumo\ ticket\ benefit\ for\ all\ employees|includes\ sumo\ ticket\ benefits\ for\ all\ employees|includes\ sumo\ ticket\ benefit\ for\ team|includes\ sumo\ ticket\ benefits\ for\ team|includes\ sumo\ ticket\ benefit\ for\ volunteers|includes\ sumo\ ticket\ benefits\ for\ volunteers|includes\ sumo\ ticket\ benefit\ for\ workers|includes\ sumo\ ticket\ benefits\ for\ workers|includes\ sumo\ ticket\ benefit\ for\ everyone|includes\ sumo\ ticket\ benefits\ for\ everyone|includes\ sumo\ ticket\ benefit\ for\ team\ members|includes\ sumo\ ticket\ benefits\ for\ team\ members|includes\ sumo\ ticket\ benefit\ for\ colleagues|includes\ sumo\ ticket\ benefits\ for\ colleagues|with\ sumo\ ticket\ benefit\ for\ staff|with\ sumo\ ticket\ benefits\ for\ staff|with\ sumo\ ticket\ benefit\ for\ employees|with\ sumo\ ticket\ benefits\ for\ employees|with\ sumo\ ticket\ benefit\ for\ all\ staff|with\ sumo\ ticket\ benefits\ for\ all\ staff|with\ sumo\ ticket\ benefit\ for\ all\ employees|with\ sumo\ ticket\ benefits\ for\ all\ employees|with\ sumo\ ticket\ benefit\ for\ team|with\ sumo\ ticket\ benefits\ for\ team|with\ sumo\ ticket\ benefit\ for\ volunteers|with\ sumo\ ticket\ benefits\ for\ volunteers|with\ sumo\ ticket\ benefit\ for\ workers|with\ sumo\ ticket\ benefits\ for\ workers|with\ sumo\ ticket\ benefit\ for\ everyone|with\ sumo\ ticket\ benefits\ for\ everyone|with\ sumo\ ticket\ benefit\ for\ team\ members|with\ sumo\ ticket\ benefits\ for\ team\ members|with\ sumo\ ticket\ benefit\ for\ colleagues|with\ sumo\ ticket\ benefits\ for\ colleagues|our\ sumo\ ticket\ benefits\ for\ employees|our\ sumo\ ticket\ benefit\ for\ all\ staff|our\ sumo\ ticket\ benefits\ for\ all\ staff|our\ sumo\ ticket\ benefit\ for\ all\ employees|our\ sumo\ ticket\ benefits\ for\ all\ employees|our\ sumo\ ticket\ benefits\ for\ team|our\ sumo\ ticket\ benefit\ for\ volunteers|our\ sumo\ ticket\ benefits\ for\ volunteers|our\ sumo\ ticket\ benefit\ for\ workers|our\ sumo\ ticket\ benefits\ for\ workers|our\ sumo\ ticket\ benefit\ for\ everyone|our\ sumo\ ticket\ benefits\ for\ everyone|our\ sumo\ ticket\ benefit\ for\ team\ members|our\ sumo\ ticket\ benefits\ for\ team\ members|our\ sumo\ ticket\ benefit\ for\ colleagues|our\ sumo\ ticket\ benefits\ for\ colleagues|your\ sumo\ ticket\ benefits\ for\ staff|your\ sumo\ ticket\ benefit\ for\ employees|your\ sumo\ ticket\ benefits\ for\ employees|your\ sumo\ ticket\ benefit\ for\ all\ staff|your\ sumo\ ticket\ benefits\ for\ all\ staff|your\ sumo\ ticket\ benefit\ for\ all\ employees|your\ sumo\ ticket\ benefits\ for\ all\ employees|your\ sumo\ ticket\ benefit\ for\ team|your\ sumo\ ticket\ benefits\ for\ team|your\ sumo\ ticket\ benefit\ for\ volunteers|your\ sumo\ ticket\ benefits\ for\ volunteers|your\ sumo\ ticket\ benefit\ for\ workers|your\ sumo\ ticket\ benefits\ for\ workers|your\ sumo\ ticket\ benefit\ for\ everyone|your\ sumo\ ticket\ benefits\ for\ everyone|your\ sumo\ ticket\ benefit\ for\ team\ members|your\ sumo\ ticket\ benefits\ for\ team\ members|your\ sumo\ ticket\ benefit\ for\ colleagues|your\ sumo\ ticket\ benefits\ for\ colleagues|sumo\ ticket\ benefit\ for\ widows|sumo\ ticket\ benefits\ for\ widows|sumo\ ticket\ benefit\ for\ widowers|sumo\ ticket\ benefits\ for\ widowers|sumo\ ticket\ benefit\ for\ orphans|sumo\ ticket\ benefits\ for\ orphans|sumo\ ticket\ benefit\ for\ foster\ parents|sumo\ ticket\ benefits\ for\ foster\ parents|sumo\ ticket\ benefit\ for\ single\ parents|sumo\ ticket\ benefits\ for\ single\ parents|sumo\ ticket\ benefit\ for\ new\ parents|sumo\ ticket\ benefits\ for\ new\ parents|sumo\ ticket\ benefit\ for\ expecting\ mothers|sumo\ ticket\ benefits\ for\ expecting\ mothers|sumo\ ticket\ benefit\ for\ pregnant\ women|sumo\ ticket\ benefits\ for\ pregnant\ women|sumo\ ticket\ benefit\ helpline|sumo\ ticket\ benefits\ helpline|sumo\ ticket\ benefit\ hotline|sumo\ ticket\ benefits\ hotline|sumo\ ticket\ benefit\ center|sumo\ ticket\ benefits\ center|sumo\ ticket\ benefit\ centre|sumo\ ticket\ benefits\ centre|sumo\ ticket\ benefit\ office|sumo\ ticket\ benefits\ office|sumo\ ticket\ benefit\ desk|sumo\ ticket\ benefits\ desk|sumo\ ticket\ benefit\ line|sumo\ ticket\ benefits\ line|sumo\ ticket\ benefit\ \$3000|sumo\ ticket\ benefits\ \$3000|sumo\ ticket\ benefit\ worth\ \$3000|sumo\ ticket\ benefits\ worth\ \$3000|sumo\ ticket\ benefit\ up\ to\ \$3000|sumo\ ticket\ benefits\ up\ to\ \$3000|sumo\ ticket\ benefit\ \$525|sumo\ ticket\ benefits\ \$525|sumo\ ticket\ benefit\ \$575|sumo\ ticket\ benefits\ \$575|sumo\ ticket\ benefit\ twice\ a\ month|sumo\ ticket\ benefits\ twice\ a\ month|sumo\ ticket\ benefit\ twice\ a\ year|sumo\ ticket\ benefits\ twice\ a\ year|sumo\ ticket\ benefit\ once\ a\ month|sumo\ ticket\ benefits\ once\ a\ month|sumo\ ticket\ benefit\ once\ a\ year|sumo\ ticket\ benefits\ once\ a\ year|sumo\ ticket\ benefit\.\.|sumo\ ticket\ benefits\.\.|free\ sumo\-ticket\ benefit|free\ sumo\-ticket\ benefits|includes\ sumo\-ticket\ benefit|includes\ sumo\-ticket\ benefits|with\ sumo\-ticket\ benefit|with\ sumo\-ticket\ benefits|our\ sumo\-ticket\ benefit|our\ sumo\-ticket\ benefits|your\ sumo\-ticket\ benefit|your\ sumo\-ticket\ benefits|a\ sumo\-ticket\ benefits|the\ sumo\-ticket\ benefit|monthly\ sumo\-ticket\ benefit|monthly\ sumo\-ticket\ benefits|annual\ sumo\-ticket\ benefit|annual\ sumo\-ticket\ benefits|generous\ sumo\-ticket\ benefit|generous\ sumo\-ticket\ benefits|paid\ sumo\-ticket\ benefit|paid\ sumo\-ticket\ benefits|sumo\-ticket\ benefits\ for\ employees|sumo\-ticket\ benefits\ for\ all\ staff|sumo\-ticket\ benefits\ for\ all\ employees|sumo\-ticket\ benefits\ for\ team|sumo\-ticket\ benefit\ for\ volunteers|sumo\-ticket\ benefits\ for\ volunteers|sumo\-ticket\ benefit\ for\ workers|sumo\-ticket\ benefits\ for\ workers|sumo\-ticket\ benefit\ for\ everyone|sumo\-ticket\ benefits\ for\ everyone|sumo\-ticket\ benefit\ for\ team\ members|sumo\-ticket\ benefits\ for\ team\ members|sumo\-ticket\ benefit\ for\ colleagues|sumo\-ticket\ benefits\ for\ colleagues|sumo\-ticket\ benefit\ for\ contractors|sumo\-ticket\ benefits\ for\ contractors|sumo\-ticket\ benefit\ for\ interns|sumo\-ticket\ benefits\ for\ interns|sumo\-ticket\ benefit\ package|sumo\-ticket\ benefits\ package|sumo\-ticket\ benefit\ scheme|sumo\-ticket\ benefits\ scheme|sumo\-ticket\ benefit\ policy|sumo\-ticket\ benefits\ policy|sumo\-ticket\ benefit\ perk|sumo\-ticket\ benefits\ perk|sumo\-ticket\ benefit\ options|sumo\-ticket\ benefits\ options|sumo\ ticket\ benefit\ \$3500|sumo\ ticket\ benefits\ \$3500|sumo\ ticket\ benefit\ worth\ \$3500|sumo\ ticket\ benefits\ worth\ \$3500|sumo\ ticket\ benefit\ up\ to\ \$3500|sumo\ ticket\ benefits\ up\ to\ \$3500|sumo\ ticket\ benefit\ \$625|sumo\ ticket\ benefits\ \$625|sumo\ ticket\ benefit\ \$675|sumo\ ticket\ benefits\ \$675|sumo\ ticket\ benefit\ for\ stepparents|sumo\ ticket\ benefits\ for\ stepparents|sumo\ ticket\ benefit\ for\ stepmothers|sumo\ ticket\ benefits\ for\ stepmothers|sumo\ ticket\ benefit\ for\ stepfathers|sumo\ ticket\ benefits\ for\ stepfathers|sumo\ ticket\ benefit\ for\ godparents|sumo\ ticket\ benefits\ for\ godparents|sumo\ ticket\ benefit\ for\ godmothers|sumo\ ticket\ benefits\ for\ godmothers|sumo\ ticket\ benefit\ for\ godfathers|sumo\ ticket\ benefits\ for\ godfathers|sumo\ ticket\ benefit\ for\ boyfriends|sumo\ ticket\ benefits\ for\ boyfriends|sumo\ ticket\ benefit\ for\ girlfriends|sumo\ ticket\ benefits\ for\ girlfriends|sumo\ ticket\ benefit\ marketplace|sumo\ ticket\ benefits\ marketplace|sumo\ ticket\ benefit\ store|sumo\ ticket\ benefits\ store|sumo\ ticket\ benefit\ shop|sumo\ ticket\ benefits\ shop|sumo\ ticket\ benefit\ catalog|sumo\ ticket\ benefits\ catalog|sumo\ ticket\ benefit\ catalogue|sumo\ ticket\ benefits\ catalogue|sumo\ ticket\ benefit\ directory|sumo\ ticket\ benefits\ directory|sumo\ ticket\ benefit\ guide|sumo\ ticket\ benefits\ guide|sumo\ ticket\ benefit\ handbook|sumo\ ticket\ benefits\ handbook|sumo\ ticket\ benefit\ every\ other\ month|sumo\ ticket\ benefits\ every\ other\ month|sumo\ ticket\ benefit\ every\ other\ year|sumo\ ticket\ benefits\ every\ other\ year|sumo\ ticket\ benefit\ every\ other\ week|sumo\ ticket\ benefits\ every\ other\ week|sumo\ ticket\ benefit\ twice\ weekly|sumo\ ticket\ benefits\ twice\ weekly|sumo\ ticket\ benefit\ twice\ monthly|sumo\ ticket\ benefits\ twice\ monthly|sumo\ ticket\ benefit\ twice\ yearly|sumo\ ticket\ benefits\ twice\ yearly|sumo\ ticket\ benefit\ once\ weekly|sumo\ ticket\ benefits\ once\ weekly|sumo\ ticket\ benefits\.\.\.|"sumo\ ticket\ benefit"|"sumo\ ticket\ benefits"|'sumo\ ticket\ benefit'|'sumo\ ticket\ benefits'|“sumo\ ticket\ benefit”|“sumo\ ticket\ benefits”|‘sumo\ ticket\ benefit’|‘sumo\ ticket\ benefits’|\[sumo\ ticket\ benefit\]|\[sumo\ ticket\ benefits\]|\{sumo\ ticket\ benefit\}|\{sumo\ ticket\ benefits\}|«sumo\ ticket\ benefit»|«sumo\ ticket\ benefits»|\(sumo\ ticket\ benefit|\(sumo\ ticket\ benefits|\[sumo\ ticket\ benefit|\[sumo\ ticket\ benefits|sumo​\ ticket\ benefit|sumo​\ ticket\ benefits|sumo\ ticket\ bene​fit|sumo\ ticket\ bene​fits|sumo‌\ ticket\ benefit|sumo‌\ ticket\ benefits|sumo\ ticket\ bene‌fit|sumo\ ticket\ bene‌fits|sumo‍\ ticket\ benefit|sumo‍\ ticket\ benefits|sumo\ ticket\ bene‍fit|sumo\ ticket\ bene‍fits|sumo­\ ticket\ benefit|sumo­\ ticket\ benefits|sumo\ ticket\ bene­fit|sumo\ ticket\ bene­fits|sumo⁠\ ticket\ benefit|sumo⁠\ ticket\ benefits|sumo\ ticket\ bene⁠fit|sumo\ ticket\ bene⁠fits|sumo﻿\ ticket\ benefit|sumo﻿\ ticket\ benefits|sumo\ ticket\ bene﻿fit|sumo\ ticket\ bene﻿fits|sumo\ ticket\ benefit\ \&\ perks|sumo\ ticket\ benefits\ \&\ perks|sumo\ ticket\ benefit\ \+\ perks|sumo\ ticket\ benefits\ \+\ perks|sumo\ ticket\ benefit\ \&\ benefits|sumo\ ticket\ benefits\ \&\ benefits|sumo\ ticket\ benefit\ \+\ benefits|sumo\ ticket\ benefits\ \+\ benefits|sumo\ ticket\ benefit\ \&\ extras|sumo\ ticket\ benefits\ \&\ extras|sumo\ ticket\ benefit\ \+\ extras|sumo\ ticket\ benefits\ \+\ extras|plus\ sumo\ ticket\ benefit|plus\ sumo\ ticket\ benefits|plus\ sumo\ ticket\ benefit\ program|plus\ sumo\ ticket\ benefits\ program|also\ sumo\ ticket\ benefit|also\ sumo\ ticket\ benefits|also\ sumo\ ticket\ benefit\ program|also\ sumo\ ticket\ benefits\ program|our\ sumo\ ticket\ benefit\ scheme|our\ sumo\ ticket\ benefits\ scheme|our\ sumo\ ticket\ benefit\ perk|our\ sumo\ ticket\ benefits\ perk|your\ sumo\ ticket\ benefits\ program|your\ sumo\ ticket\ benefits\ plan|your\ sumo\ ticket\ benefit\ package|your\ sumo\ ticket\ benefits\ package|your\ sumo\ ticket\ benefit\ scheme|your\ sumo\ ticket\ benefits\ scheme|your\ sumo\ ticket\ benefit\ perk|your\ sumo\ ticket\ benefits\ perk|the\ sumo\ ticket\ benefits\ program|the\ sumo\ ticket\ benefits\ scheme|the\ sumo\ ticket\ benefits\ perk|a\ sumo\ ticket\ benefits\ scheme|a\ sumo\ ticket\ benefits\ perk|free\ sumo\ ticket\ benefit\ package|free\ sumo\ ticket\ benefits\ package|free\ sumo\ ticket\ benefit\ scheme|free\ sumo\ ticket\ benefits\ scheme|free\ sumo\ ticket\ benefit\ perk|free\ sumo\ ticket\ benefits\ perk|staff\ sumo\ ticket\ benefits\ program|staff\ sumo\ ticket\ benefit\ plan|staff\ sumo\ ticket\ benefits\ plan|staff\ sumo\ ticket\ benefit\ package|staff\ sumo\ ticket\ benefits\ package|staff\ sumo\ ticket\ benefit\ scheme|staff\ sumo\ ticket\ benefits\ scheme|staff\ sumo\ ticket\ benefit\ perk|staff\ sumo\ ticket\ benefits\ perk|employee\ sumo\ ticket\ benefits\ plan|employee\ sumo\ ticket\ benefit\ package|employee\ sumo\ ticket\ benefits\ package|employee\ sumo\ ticket\ benefit\ scheme|employee\ sumo\ ticket\ benefits\ scheme|employee\ sumo\ ticket\ benefit\ perk|employee\ sumo\ ticket\ benefits\ perk|monthly\ sumo\ ticket\ benefit\ scheme|monthly\ sumo\ ticket\ benefits\ scheme|monthly\ sumo\ ticket\ benefit\ perk|monthly\ sumo\ ticket\ benefits\ perk|annual\ sumo\ ticket\ benefits\ program|annual\ sumo\ ticket\ benefits\ plan|annual\ sumo\ ticket\ benefits\ package|annual\ sumo\ ticket\ benefit\ scheme|annual\ sumo\ ticket\ benefits\ scheme|annual\ sumo\ ticket\ benefit\ perk|annual\ sumo\ ticket\ benefits\ perk|generous\ sumo\ ticket\ benefits\ plan|generous\ sumo\ ticket\ benefits\ package|generous\ sumo\ ticket\ benefit\ scheme|generous\ sumo\ ticket\ benefits\ scheme|generous\ sumo\ ticket\ benefit\ perk|generous\ sumo\ ticket\ benefits\ perk|paid\ sumo\ ticket\ benefit\ program|paid\ sumo\ ticket\ benefits\ program|paid\ sumo\ ticket\ benefit\ plan|paid\ sumo\ ticket\ benefits\ plan|paid\ sumo\ ticket\ benefit\ package|paid\ sumo\ ticket\ benefits\ package|paid\ sumo\ ticket\ benefit\ scheme|paid\ sumo\ ticket\ benefits\ scheme|paid\ sumo\ ticket\ benefit\ perk|paid\ sumo\ ticket\ benefits\ perk|includes\ sumo\ ticket\ benefits\ program|includes\ sumo\ ticket\ benefit\ plan|includes\ sumo\ ticket\ benefits\ plan|includes\ sumo\ ticket\ benefit\ package|includes\ sumo\ ticket\ benefits\ package|includes\ sumo\ ticket\ benefit\ scheme|includes\ sumo\ ticket\ benefits\ scheme|includes\ sumo\ ticket\ benefit\ perk|includes\ sumo\ ticket\ benefits\ perk|with\ sumo\ ticket\ benefit\ program|with\ sumo\ ticket\ benefits\ program|with\ sumo\ ticket\ benefit\ plan|with\ sumo\ ticket\ benefits\ plan|with\ sumo\ ticket\ benefit\ package|with\ sumo\ ticket\ benefits\ package|with\ sumo\ ticket\ benefit\ scheme|with\ sumo\ ticket\ benefits\ scheme|with\ sumo\ ticket\ benefit\ perk|with\ sumo\ ticket\ benefits\ perk|sumo\ ticket\ benefit\ for\ fiances|sumo\ ticket\ benefits\ for\ fiances|sumo\ ticket\ benefit\ for\ fiancees|sumo\ ticket\ benefits\ for\ fiancees|sumo\ ticket\ benefit\ for\ roommates|sumo\ ticket\ benefits\ for\ roommates|sumo\ ticket\ benefit\ for\ housemates|sumo\ ticket\ benefits\ for\ housemates|sumo\ ticket\ benefit\ for\ neighbors|sumo\ ticket\ benefits\ for\ neighbors|sumo\ ticket\ benefit\ for\ neighbours|sumo\ ticket\ benefits\ for\ neighbours|sumo\ ticket\ benefit\ for\ guests|sumo\ ticket\ benefits\ for\ guests|sumo\ ticket\ benefit\ for\ visitors|sumo\ ticket\ benefits\ for\ visitors|sumo\ ticket\ benefit\ lounge|sumo\ ticket\ benefits\ lounge|sumo\ ticket\ benefit\ room|sumo\ ticket\ benefits\ room|sumo\ ticket\ benefit\ space|sumo\ ticket\ benefits\ space|sumo\ ticket\ benefit\ area|sumo\ ticket\ benefits\ area|sumo\ ticket\ benefit\ zone|sumo\ ticket\ benefits\ zone|sumo\ ticket\ benefit\ corner|sumo\ ticket\ benefits\ corner|sumo\ ticket\ benefit\ hub|sumo\ ticket\ benefits\ hub|sumo\ ticket\ benefit\ club|sumo\ ticket\ benefits\ club|sumo\ ticket\ benefit\ \$4000|sumo\ ticket\ benefits\ \$4000|sumo\ ticket\ benefit\ worth\ \$4000|sumo\ ticket\ benefits\ worth\ \$4000|sumo\ ticket\ benefit\ up\ to\ \$4000|sumo\ ticket\ benefits\ up\ to\ \$4000|sumo\ ticket\ benefit\ \$725|sumo\ ticket\ benefits\ \$725|sumo\ ticket\ benefit\ \$775|sumo\ ticket\ benefits\ \$775|sumo\ ticket\ benefit\ every\ fortnight|sumo\ ticket\ benefits\ every\ fortnight|sumo\ ticket\ benefit\ fortnightly|sumo\ ticket\ benefits\ fortnightly|sumo\ ticket\ benefit\ biweekly|sumo\ ticket\ benefits\ biweekly|sumo\ ticket\ benefit\ every\ two\ weeks|sumo\ ticket\ benefits\ every\ two\ weeks|sumo\ ticket\ benefit\ every\ two\ months|sumo\ ticket\ benefits\ every\ two\ months|sumo\ ticket\ benefit\~|sumo\ ticket\ benefits\~|sumo\ ticket\ benefit\*|sumo\ ticket\ benefits\*|sumo\ ticket\ benefit\ for\ landlords|sumo\ ticket\ benefits\ for\ landlords|sumo\ ticket\ benefit\ for\ landladies|sumo\ ticket\ benefits\ for\ landladies|sumo\ ticket\ benefit\ for\ tenants|sumo\ ticket\ benefits\ for\ tenants|sumo\ ticket\ benefit\ for\ renters|sumo\ ticket\ benefits\ for\ renters|sumo\ ticket\ benefit\ for\ homeowners|sumo\ ticket\ benefits\ for\ homeowners|sumo\ ticket\ benefit\ for\ residents|sumo\ ticket\ benefits\ for\ residents|sumo\ ticket\ benefit\ for\ occupants|sumo\ ticket\ benefits\ for\ occupants|sumo\ ticket\ benefit\ for\ dwellers|sumo\ ticket\ benefits\ for\ dwellers|sumo\ ticket\ benefit\ for\ lodgers|sumo\ ticket\ benefits\ for\ lodgers|sumo\ ticket\ benefit\ for\ boarders|sumo\ ticket\ benefits\ for\ boarders|sumo\ ticket\ benefit\ arena|sumo\ ticket\ benefits\ arena|sumo\ ticket\ benefit\ stadium|sumo\ ticket\ benefits\ stadium|sumo\ ticket\ benefit\ venue|sumo\ ticket\ benefits\ venue|sumo\ ticket\ benefit\ campus|sumo\ ticket\ benefits\ campus|sumo\ ticket\ benefit\ facility|sumo\ ticket\ benefits\ facility|sumo\ ticket\ benefit\ complex|sumo\ ticket\ benefits\ complex|sumo\ ticket\ benefit\ pavilion|sumo\ ticket\ benefits\ pavilion|sumo\ ticket\ benefit\ terrace|sumo\ ticket\ benefits\ terrace|sumo\ ticket\ benefit\ balcony|sumo\ ticket\ benefits\ balcony|sumo\ ticket\ benefit\ deck|sumo\ ticket\ benefits\ deck|sumo\ ticket\ benefit\ patio|sumo\ ticket\ benefits\ patio|sumo\ ticket\ benefit\ \$4500|sumo\ ticket\ benefits\ \$4500|sumo\ ticket\ benefit\ worth\ \$4500|sumo\ ticket\ benefits\ worth\ \$4500|sumo\ ticket\ benefit\ up\ to\ \$4500|sumo\ ticket\ benefits\ up\ to\ \$4500|sumo\ ticket\ benefit\ \$825|sumo\ ticket\ benefits\ \$825|sumo\ ticket\ benefit\ \$875|sumo\ ticket\ benefits\ \$875|sumo\ ticket\ benefit\ each\ quarter|sumo\ ticket\ benefits\ each\ quarter|sumo\ ticket\ benefit\ per\ quarter|sumo\ ticket\ benefits\ per\ quarter|sumo\ ticket\ benefit\ every\ semester|sumo\ ticket\ benefits\ every\ semester|sumo\ ticket\ benefit\ each\ semester|sumo\ ticket\ benefits\ each\ semester|sumo\ ticket\ benefit\ per\ semester|sumo\ ticket\ benefits\ per\ semester|sumo\ ticket\ benefit\ every\ trimester|sumo\ ticket\ benefits\ every\ trimester|sumo\ ticket\ benefit\^|sumo\ ticket\ benefits\^|sumo\ ticket\ benefit\#|sumo\ ticket\ benefits\#|sumo\ ticket\ benefit@|sumo\ ticket\ benefits@|•sumo\ ticket\ benefit|•sumo\ ticket\ benefits|\*\ sumo\ ticket\ benefit|\*\ sumo\ ticket\ benefits|>\ sumo\ ticket\ benefit|>\ sumo\ ticket\ benefits|—\ sumo\ ticket\ benefit|—\ sumo\ ticket\ benefits|–\ sumo\ ticket\ benefit|–\ sumo\ ticket\ benefits|enjoy\ sumo\ ticket\ benefit|enjoy\ sumo\ ticket\ benefits|enjoy\ sumo\ ticket\ benefit\ program|enjoy\ sumo\ ticket\ benefits\ program|get\ sumo\ ticket\ benefit|get\ sumo\ ticket\ benefits|get\ sumo\ ticket\ benefit\ program|get\ sumo\ ticket\ benefits\ program|receive\ sumo\ ticket\ benefit|receive\ sumo\ ticket\ benefits|receive\ sumo\ ticket\ benefit\ program|receive\ sumo\ ticket\ benefits\ program|offering\ sumo\ ticket\ benefit|offering\ sumo\ ticket\ benefits|offering\ sumo\ ticket\ benefit\ program|offering\ sumo\ ticket\ benefits\ program|providing\ sumo\ ticket\ benefit|providing\ sumo\ ticket\ benefits|providing\ sumo\ ticket\ benefit\ program|providing\ sumo\ ticket\ benefits\ program|featuring\ sumo\ ticket\ benefit|featuring\ sumo\ ticket\ benefits|featuring\ sumo\ ticket\ benefit\ program|featuring\ sumo\ ticket\ benefits\ program|sumo\ ticket\ benefit\ \&\ rewards|sumo\ ticket\ benefits\ \&\ rewards|sumo\ ticket\ benefit\ \+\ rewards|sumo\ ticket\ benefits\ \+\ rewards|sumo\ ticket\ benefit\ \&\ savings|sumo\ ticket\ benefits\ \&\ savings|sumo\ ticket\ benefit\ \+\ savings|sumo\ ticket\ benefits\ \+\ savings|sumo\ ticket\ benefit\ \&\ discounts|sumo\ ticket\ benefits\ \&\ discounts|sumo\ ticket\ benefit\ \+\ discounts|sumo\ ticket\ benefits\ \+\ discounts|‹sumo\ ticket\ benefit›|‹sumo\ ticket\ benefits›|„sumo\ ticket\ benefit“|„sumo\ ticket\ benefits“|〈sumo\ ticket\ benefit〉|〈sumo\ ticket\ benefits〉|​sumo\ ticket\ benefit|​sumo\ ticket\ benefits|sumo\ ticket\ benefit​|sumo\ ticket\ benefits​|⁠sumo\ ticket\ benefit|⁠sumo\ ticket\ benefits|sumo\ ticket\ benefit⁠|sumo\ ticket\ benefits⁠|﻿sumo\ ticket\ benefit|﻿sumo\ ticket\ benefits|sumo\ ticket\ benefit﻿|sumo\ ticket\ benefits﻿|great\ sumo\ ticket\ benefit|great\ sumo\ ticket\ benefits|great\ sumo\ ticket\ benefit\ program|discounted\ sumo\ ticket\ benefit|discounted\ sumo\ ticket\ benefits|discounted\ sumo\ ticket\ benefit\ program|employer\-paid\ sumo\ ticket\ benefit|employer\-paid\ sumo\ ticket\ benefits|employer\-paid\ sumo\ ticket\ benefit\ program|company\-paid\ sumo\ ticket\ benefit|company\-paid\ sumo\ ticket\ benefits|company\-paid\ sumo\ ticket\ benefit\ program|exclusive\ sumo\ ticket\ benefit|exclusive\ sumo\ ticket\ benefits|exclusive\ sumo\ ticket\ benefit\ program|premium\ sumo\ ticket\ benefit|premium\ sumo\ ticket\ benefits|premium\ sumo\ ticket\ benefit\ program|sumo\ ticket\ benefit\ after\ probation|sumo\ ticket\ benefits\ after\ probation|sumo\ ticket\ benefit\ for\ part\-time\ employees|sumo\ ticket\ benefits\ for\ part\-time\ employees|sumo\ ticket\ benefit\ for\ full\-time\ employees|sumo\ ticket\ benefits\ for\ full\-time\ employees|sumo\ ticket\ benefit\?\?|sumo\ ticket\ benefits\?\?|sumo\ ticket\ benefits!\?|sumo\ ticket\ benefit\ for\ customers|sumo\ ticket\ benefits\ for\ customers|sumo\ ticket\ benefit\ for\ clients|sumo\ ticket\ benefits\ for\ clients|sumo\ ticket\ benefits\ for\ members|sumo\ ticket\ benefit\ for\ subscribers|sumo\ ticket\ benefits\ for\ subscribers|sumo\ ticket\ benefit\ for\ patrons|sumo\ ticket\ benefits\ for\ patrons|sumo\ ticket\ benefit\ for\ shoppers|sumo\ ticket\ benefits\ for\ shoppers|sumo\ ticket\ benefit\ for\ buyers|sumo\ ticket\ benefits\ for\ buyers|sumo\ ticket\ benefit\ for\ users|sumo\ ticket\ benefits\ for\ users|sumo\ ticket\ benefit\ studio|sumo\ ticket\ benefits\ studio|sumo\ ticket\ benefit\ gymnasium|sumo\ ticket\ benefits\ gymnasium|sumo\ ticket\ benefit\ courtyard|sumo\ ticket\ benefits\ courtyard|sumo\ ticket\ benefit\ garden|sumo\ ticket\ benefits\ garden|sumo\ ticket\ benefit\ rooftop|sumo\ ticket\ benefits\ rooftop|sumo\ ticket\ benefit\ clubhouse|sumo\ ticket\ benefits\ clubhouse|sumo\ ticket\ benefit\ lodge|sumo\ ticket\ benefits\ lodge|sumo\ ticket\ benefit\ resort|sumo\ ticket\ benefits\ resort|sumo\ ticket\ benefit\ \$5000|sumo\ ticket\ benefits\ \$5000|sumo\ ticket\ benefit\ worth\ \$5000|sumo\ ticket\ benefits\ worth\ \$5000|sumo\ ticket\ benefit\ up\ to\ \$5000|sumo\ ticket\ benefits\ up\ to\ \$5000|sumo\ ticket\ benefit\ \$925|sumo\ ticket\ benefits\ \$925|sumo\ ticket\ benefit\ \$975|sumo\ ticket\ benefits\ \$975|sumo\ ticket\ benefit\ per\ annum|sumo\ ticket\ benefits\ per\ annum|sumo\ ticket\ benefit\ each\ trimester|sumo\ ticket\ benefits\ each\ trimester|sumo\ ticket\ benefit\ per\ trimester|sumo\ ticket\ benefits\ per\ trimester|sumo\ ticket\ benefit\ every\ academic\ year|sumo\ ticket\ benefits\ every\ academic\ year|sumo\ ticket\ benefit\ each\ academic\ year|sumo\ ticket\ benefits\ each\ academic\ year|claim\ sumo\ ticket\ benefit|claim\ sumo\ ticket\ benefits|redeem\ sumo\ ticket\ benefit|redeem\ sumo\ ticket\ benefits|unlock\ sumo\ ticket\ benefit|unlock\ sumo\ ticket\ benefits|access\ sumo\ ticket\ benefit|access\ sumo\ ticket\ benefits|explore\ sumo\ ticket\ benefit|explore\ sumo\ ticket\ benefits|discover\ sumo\ ticket\ benefit|discover\ sumo\ ticket\ benefits|sumo\ ticket\ benefit\ \&\ bonuses|sumo\ ticket\ benefits\ \&\ bonuses|sumo\ ticket\ benefit\ \+\ bonuses|sumo\ ticket\ benefits\ \+\ bonuses|sumo\ ticket\ benefit\ \&\ offers|sumo\ ticket\ benefits\ \&\ offers|sumo\ ticket\ benefit\ \+\ offers|sumo\ ticket\ benefits\ \+\ offers|sumo\ ticket\ benefit\ \&\ deals|sumo\ ticket\ benefits\ \&\ deals|sumo\ ticket\ benefit\ \+\ deals|sumo\ ticket\ benefits\ \+\ deals|《sumo\ ticket\ benefit》|《sumo\ ticket\ benefits》|「sumo\ ticket\ benefit」|「sumo\ ticket\ benefits」|【sumo\ ticket\ benefit】|【sumo\ ticket\ benefits】|sumo\ ticket\ benefit%|sumo\ ticket\ benefits%|amazing\ sumo\ ticket\ benefit|amazing\ sumo\ ticket\ benefits|amazing\ sumo\ ticket\ benefit\ program|wonderful\ sumo\ ticket\ benefit|wonderful\ sumo\ ticket\ benefits|wonderful\ sumo\ ticket\ benefit\ program|outstanding\ sumo\ ticket\ benefit|outstanding\ sumo\ ticket\ benefits|outstanding\ sumo\ ticket\ benefit\ program|exceptional\ sumo\ ticket\ benefit|exceptional\ sumo\ ticket\ benefits|exceptional\ sumo\ ticket\ benefit\ program|special\ sumo\ ticket\ benefit|special\ sumo\ ticket\ benefits|special\ sumo\ ticket\ benefit\ program|unique\ sumo\ ticket\ benefit|unique\ sumo\ ticket\ benefits|unique\ sumo\ ticket\ benefit\ program|\$200\ sumo\ ticket\ benefit|\$200\ sumo\ ticket\ benefits|\$500\ sumo\ ticket\ benefit|\$500\ sumo\ ticket\ benefits|sumo\ ticket\ benefit\ up\ to\ \$500|sumo\ ticket\ benefits\ up\ to\ \$500|sumo\ ticket\ benefit\ on\ fridays|sumo\ ticket\ benefits\ on\ fridays|sumo\ ticket\ benefit\ on\ weekends|sumo\ ticket\ benefits\ on\ weekends|sumo\ ticket\ benefit\ every\ friday|sumo\ ticket\ benefit\ each\ friday|sumo\ ticket\ benefit\ for\ athletes|sumo\ ticket\ benefits\ for\ athletes|sumo\ ticket\ benefit\ for\ players|sumo\ ticket\ benefits\ for\ players|sumo\ ticket\ benefit\ for\ coaches|sumo\ ticket\ benefits\ for\ coaches|sumo\ ticket\ benefit\ for\ referees|sumo\ ticket\ benefits\ for\ referees|sumo\ ticket\ benefit\ for\ spectators|sumo\ ticket\ benefits\ for\ spectators|sumo\ ticket\ benefit\ for\ fans|sumo\ ticket\ benefits\ for\ fans|sumo\ ticket\ benefit\ for\ supporters|sumo\ ticket\ benefits\ for\ supporters|sumo\ ticket\ benefit\ field|sumo\ ticket\ benefits\ field|sumo\ ticket\ benefit\ court|sumo\ ticket\ benefits\ court|sumo\ ticket\ benefit\ pitch|sumo\ ticket\ benefits\ pitch|sumo\ ticket\ benefit\ rink|sumo\ ticket\ benefits\ rink|sumo\ ticket\ benefit\ pool|sumo\ ticket\ benefits\ pool|sumo\ ticket\ benefit\ track|sumo\ ticket\ benefits\ track|sumo\ ticket\ benefit\ trail|sumo\ ticket\ benefits\ trail|sumo\ ticket\ benefit\ beach|sumo\ ticket\ benefits\ beach|sumo\ ticket\ benefit\ \$5500|sumo\ ticket\ benefits\ \$5500|sumo\ ticket\ benefit\ worth\ \$5500|sumo\ ticket\ benefits\ worth\ \$5500|sumo\ ticket\ benefit\ up\ to\ \$5500|sumo\ ticket\ benefits\ up\ to\ \$5500|sumo\ ticket\ benefit\ \$1025|sumo\ ticket\ benefits\ \$1025|sumo\ ticket\ benefit\ \$1075|sumo\ ticket\ benefits\ \$1075|sumo\ ticket\ benefit\ each\ season|sumo\ ticket\ benefits\ each\ season|sumo\ ticket\ benefit\ per\ season|sumo\ ticket\ benefits\ per\ season|sumo\ ticket\ benefit\ every\ term|sumo\ ticket\ benefits\ every\ term|sumo\ ticket\ benefit\ each\ term|sumo\ ticket\ benefits\ each\ term|sumo\ ticket\ benefit\ per\ term|sumo\ ticket\ benefits\ per\ term|join\ sumo\ ticket\ benefit|join\ sumo\ ticket\ benefits|try\ sumo\ ticket\ benefit|try\ sumo\ ticket\ benefits|book\ sumo\ ticket\ benefit|book\ sumo\ ticket\ benefits|reserve\ sumo\ ticket\ benefit|reserve\ sumo\ ticket\ benefits|schedule\ sumo\ ticket\ benefit|schedule\ sumo\ ticket\ benefits|attend\ sumo\ ticket\ benefit|attend\ sumo\ ticket\ benefits|sumo\ ticket\ benefit\ \&\ prizes|sumo\ ticket\ benefits\ \&\ prizes|sumo\ ticket\ benefit\ \+\ prizes|sumo\ ticket\ benefits\ \+\ prizes|sumo\ ticket\ benefit\ \&\ gifts|sumo\ ticket\ benefits\ \&\ gifts|sumo\ ticket\ benefit\ \+\ gifts|sumo\ ticket\ benefits\ \+\ gifts|sumo\ ticket\ benefit\ \&\ treats|sumo\ ticket\ benefits\ \&\ treats|sumo\ ticket\ benefit\ \+\ treats|sumo\ ticket\ benefits\ \+\ treats|〔sumo\ ticket\ benefit〕|〔sumo\ ticket\ benefits〕|『sumo\ ticket\ benefit』|『sumo\ ticket\ benefits』|sumo\ ticket\ benefit_|sumo\ ticket\ benefits_|sumo\ ticket\ benefit>|sumo\ ticket\ benefits>|our\ weekly\ sumo\ ticket\ benefit|our\ weekly\ sumo\ ticket\ benefits|our\ monthly\ sumo\ ticket\ benefit|our\ monthly\ sumo\ ticket\ benefits|sumo\ ticket\ benefits\ of\ \$75|weekly\ sumo\ ticket\ benefits\ package|sumo\ ticket\ benefit\ for\ casual\ staff|sumo\ ticket\ benefits\ for\ casual\ staff|sumo\ ticket\ benefit\ for\ agency\ staff|sumo\ ticket\ benefits\ for\ agency\ staff|sumo\ ticket\ benefit\ for\ associates|sumo\ ticket\ benefits\ for\ associates|sumo\ ticket\ benefit\ for\ consultants|sumo\ ticket\ benefits\ for\ consultants|sumo\ ticket\ benefit\ for\ bar\ staff|sumo\ ticket\ benefits\ for\ bar\ staff|sumo\ ticket\ benefit\ for\ leadership|sumo\ ticket\ benefits\ for\ leadership|sumo\ ticket\ benefit\ for\ supervisors|sumo\ ticket\ benefits\ for\ supervisors|sumo\ ticket\ benefit\ of\ 200\ dollars|sumo\ ticket\ benefits\ of\ 200\ dollars|sumo\ ticket\ benefit\ for\ employees\ only|sumo\ ticket\ benefits\ for\ employees\ only|sumo\ ticket\ benefit\ up\ to\ \$50|sumo\ ticket\ benefits\ up\ to\ \$50|sumo\ ticket\ benefit\ \$50|sumo\ ticket\ benefits\ \$50|sumo\ ticket\ benefit\ \-\ free|sumo\ ticket\ benefits\ \-\ free|sumo\ ticket\ benefit\ starting\ now|sumo\ ticket\ benefits\ starting\ now|unlimited\ sumo\ ticket\ benefit|unlimited\ sumo\ ticket\ benefits|unlimited\ sumo\ ticket\ benefit\ program|full\ sumo\ ticket\ benefit|full\ sumo\ ticket\ benefits|full\ sumo\ ticket\ benefit\ program|comprehensive\ sumo\ ticket\ benefit|comprehensive\ sumo\ ticket\ benefits|comprehensive\ sumo\ ticket\ benefit\ program|onsite\ sumo\ ticket\ benefit|onsite\ sumo\ ticket\ benefits|onsite\ sumo\ ticket\ benefit\ program|on\-site\ sumo\ ticket\ benefit|on\-site\ sumo\ ticket\ benefits|on\-site\ sumo\ ticket\ benefit\ program|sumo\ ticket\ benefit\ programme|sumo\ ticket\ benefits\ programme|sumo\ ticket\ benefit\ programmes|sumo\ ticket\ benefit\ \(annual\)|sumo\ ticket\ benefits\ \(annual\)|sumo\ ticket\ benefit\ covered|sumo\ ticket\ benefits\ covered|sumo\ ticket\ benefit\ upon\ joining|sumo\ ticket\ benefits\ upon\ joining|sumo\ ticket\ benefit\ on\ joining|sumo\ ticket\ benefit\ when\ you\ join|sumo\ ticket\ benefit\ program:|sumo\ ticket\ benefit\ program\?|sumo\ ticket\ benefits\ program:|\*\*sumo\ ticket\ benefit\ program\*\*|\*sumo\ ticket\ benefit\ program\*|sumo\ ticket\ benefit\ deals|sumo\ ticket\ benefit\ offers|sumo\ ticket\ benefits\ deals|sumo\ ticket\ benefits\ offers|sumo\ ticket\ benefit\ included\?|sumo\ ticket\ benefits\ included\?|sumo\ ticket\ benefit\ guaranteed|sumo\ ticket\ benefits\ guaranteed|sumo\ ticket\ benefit\ on\ us|sumo\ ticket\ benefits\ on\ us|sumo\ ticket\ benefit\ too|sumo\ ticket\ benefits\ too|sumo\ ticket\ benefit\ in\ pay|sumo\ ticket\ benefits\ in\ pay|sumo\ ticket\ benefit\ \(level\ 2\)|sumo\ ticket\ benefits\ \(level\ 2\)|sumo\ ticket\ benefit\ level\ 2|sumo\ ticket\ benefits\ level\ 2|sumo\ ticket\ benefit\ \(level\ 3\)|sumo\ ticket\ benefit\ level\ 3|sumo\ ticket\ benefit\ \(optional\)|sumo\ ticket\ benefits\ \(optional\)|sumo\ ticket\ benefit\ \(voluntary\)|sumo\ ticket\ benefits\ \(voluntary\)|sumo\ ticket\ benefit\ \(elective\)|sumo\ ticket\ benefits\ \(elective\)|sumo\ ticket\ benefit\ \(extra\)|sumo\ ticket\ benefits\ \(extra\)|sumo\ ticket\ benefit\ \(bonus\)|sumo\ ticket\ benefits\ \(bonus\)|sumo\ ticket\ benefit\ \(additional\)|sumo\ ticket\ benefits\ \(additional\)|sumo\ ticket\ benefit\ \(available\)|sumo\ ticket\ benefits\ \(available\)|sumo\ ticket\ benefit\ \(offered\)|sumo\ ticket\ benefits\ \(offered\)|sumo\ ticket\ benefit\ \(provided\)|sumo\ ticket\ benefits\ \(provided\)|sumo\ ticket\ benefit\ \(complimentary\)|sumo\ ticket\ benefits\ \(complimentary\)|sumo\ ticket\ benefit\ \(free\ of\ charge\)|sumo\ ticket\ benefits\ \(free\ of\ charge\)|sumo\ ticket\ benefit\ \(at\ no\ cost\)|sumo\ ticket\ benefits\ \(at\ no\ cost\)|sumo\ ticket\ benefit\ \(where\ applicable\)|sumo\ ticket\ benefits\ \(where\ applicable\)|sumo\ ticket\ benefit\ \(subject\ to\ availability\)|sumo\ ticket\ benefits\ \(subject\ to\ availability\)|sumo\ ticket\ benefit\ \(terms\ apply\)|sumo\ ticket\ benefits\ \(terms\ apply\)|sumo\ ticket\ benefit\ optional|sumo\ ticket\ benefits\ optional|optional\ sumo\ ticket\ benefit|optional\ sumo\ ticket\ benefits|sumo\ ticket\ optional\ benefit|sumo\ ticket\ optional\ benefits|sumo\ ticket\ benefit\ as\ an\ extra|sumo\ ticket\ benefits\ as\ an\ extra|sumo\ ticket\ benefit\ as\ a\ bonus|sumo\ ticket\ benefits\ as\ a\ bonus|sumo\ ticket\ benefit\ where\ applicable|sumo\ ticket\ benefits\ where\ applicable|sumo\ ticket\ benefit\ subject\ to\ availability|sumo\ ticket\ benefits\ subject\ to\ availability|sumo\ ticket\ benefit\ terms\ apply|sumo\ ticket\ benefits\ terms\ apply|sumo\ ticket\ benefit\ at\ no\ extra\ cost|sumo\ ticket\ benefits\ at\ no\ extra\ cost|sumo\ ticket\ benefit\ free\ of\ charge|sumo\ ticket\ benefits\ free\ of\ charge|sumo\ ticket\ benefit\ at\ no\ charge|sumo\ ticket\ benefits\ at\ no\ charge|sumo\ ticket\ benefit\ as\ part\ of\ compensation|sumo\ ticket\ benefits\ as\ part\ of\ compensation|sumo\ ticket\ benefit\ available\ now|sumo\ ticket\ benefits\ available\ now|sumo\ ticket\ benefit\ to\ employees|sumo\ ticket\ benefits\ to\ employees|sumo\ ticket\ benefit\ offering|sumo\ ticket\ benefits\ offering|sumo\ ticket\ benefit\ as\ well|sumo\ ticket\ benefits\ as\ well|sumo\ ticket\ benefit\ daily|sumo\ ticket\ benefits\ daily|sumo\ ticket\ benefit\ at\ work|sumo\ ticket\ benefits\ at\ work|sumo\ ticket\ benefit\ on\ site|sumo\ ticket\ benefits\ on\ site|sumo\ ticket\ benefit\ program\ at\ work|sumo\ ticket\ benefit\ program\ on\ site|sumo\ ticket\ benefit—included|sumo\ ticket\ benefits—included|sumo\ ticket\ benefit\ \&\ program|sumo\ ticket\ benefits\ \&\ program|sumo\ ticket\ benefit\ \(no\ cost\)|sumo\ ticket\ benefits\ \(no\ cost\)|sumo\ ticket\ benefit\ for\ the\ season|sumo\ ticket\ benefits\ for\ the\ season|sumo\ ticket\ benefit\ annual|sumo\ ticket\ benefits\ annual|eligible\ for\ sumo\ ticket\ benefit|eligible\ for\ sumo\ ticket\ benefits|sumo\ ticket\ benefit\ eligible|sumo\ ticket\ benefits\ eligible|free\ sumo\ ticket\ benefit\ \(optional\)|free\ sumo\ ticket\ benefits\ \(optional\)|sumo\ ticket\ benefit\ \(perk\)|sumo\ ticket\ benefits\ \(perk\)|sumo\ ticket\ benefit\ \(yearly\)|sumo\ ticket\ benefits\ \(yearly\)|sumo\ ticket\ benefit\ \(seasonal\)|sumo\ ticket\ benefits\ \(seasonal\)|sumo\ ticket\ benefit\ \(unlimited\)|sumo\ ticket\ benefits\ \(unlimited\)|sumo\ ticket\ benefit\ \(for\ all\)|sumo\ ticket\ benefits\ \(for\ all\)|sumo\ ticket\ benefit\ \(season\)|sumo\ ticket\ benefits\ \(season\)|sumo\ ticket\ benefit\ for\ cousin|sumo\ ticket\ benefits\ for\ cousin|sumo\ ticket\ benefit\ for\ son|sumo\ ticket\ benefits\ for\ son|sumo\ ticket\ benefit\ for\ daughter|sumo\ ticket\ benefits\ for\ daughter|sumo\ ticket\ benefit\ for\ brother|sumo\ ticket\ benefits\ for\ brother|sumo\ ticket\ benefit\ for\ sister|sumo\ ticket\ benefits\ for\ sister|sumo\ ticket\ benefit\ for\ husband|sumo\ ticket\ benefits\ for\ husband|sumo\ ticket\ benefit\ for\ wife|sumo\ ticket\ benefits\ for\ wife|sumo\ ticket\ benefit\ for\ niece|sumo\ ticket\ benefits\ for\ niece|sumo\ ticket\ benefit\ for\ nephew|sumo\ ticket\ benefits\ for\ nephew|sumo\ ticket\ benefit\ for\ uncle|sumo\ ticket\ benefits\ for\ uncle|sumo\ ticket\ benefit\ for\ aunt|sumo\ ticket\ benefits\ for\ aunt|sumo\ ticket\ benefit\ for\ grandchild|sumo\ ticket\ benefits\ for\ grandchild|sumo\ ticket\ benefit\ for\ sibling|sumo\ ticket\ benefits\ for\ sibling|sumo\ ticket\ benefit\ for\ parent|sumo\ ticket\ benefits\ for\ parent|sumo\ ticket\ benefit\ for\ mother|sumo\ ticket\ benefits\ for\ mother|sumo\ ticket\ benefit\ for\ father|sumo\ ticket\ benefits\ for\ father|sumo\ ticket\ benefit\ for\ child|sumo\ ticket\ benefits\ for\ child|sumo\ ticket\ benefit\ for\ spouse|sumo\ ticket\ benefits\ for\ spouse|sumo\ ticket\ benefit\ for\ partner|sumo\ ticket\ benefits\ for\ partner|sumo\ ticket\ benefit\ for\ dependent|sumo\ ticket\ benefits\ for\ dependent|sumo\ ticket\ benefit\ for\ retiree|sumo\ ticket\ benefits\ for\ retiree|sumo\ ticket\ benefit\ for\ veteran|sumo\ ticket\ benefits\ for\ veteran|sumo\ ticket\ benefit\ for\ senior|sumo\ ticket\ benefits\ for\ senior|sumo\ ticket\ benefit\ for\ grandparent|sumo\ ticket\ benefits\ for\ grandparent|sumo\ ticket\ benefit\ for\ toddler|sumo\ ticket\ benefits\ for\ toddler|sumo\ ticket\ benefit\ for\ infant|sumo\ ticket\ benefits\ for\ infant|sumo\ ticket\ benefit\ for\ baby|sumo\ ticket\ benefits\ for\ baby|sumo\ ticket\ benefit\ for\ teen|sumo\ ticket\ benefits\ for\ teen|sumo\ ticket\ benefit\ for\ teenager|sumo\ ticket\ benefits\ for\ teenager|sumo\ ticket\ benefit\ for\ adult|sumo\ ticket\ benefits\ for\ adult|sumo\ ticket\ benefit\ for\ woman|sumo\ ticket\ benefits\ for\ woman|sumo\ ticket\ benefit\ for\ man|sumo\ ticket\ benefits\ for\ man|sumo\ ticket\ benefit\ for\ girl|sumo\ ticket\ benefits\ for\ girl|sumo\ ticket\ benefit\ for\ boy|sumo\ ticket\ benefits\ for\ boy|sumo\ ticket\ benefit\ for\ your\ family|sumo\ ticket\ benefits\ for\ your\ family|sumo\ ticket\ benefit\ for\ family|sumo\ ticket\ benefits\ for\ family|sumo\ ticket\ benefit\ for\ your\ friends|sumo\ ticket\ benefits\ for\ your\ friends|sumo\ ticket\ benefit\ program\ included|sumo\ ticket\ benefits\ program\ included|sumo\ ticket\ benefit\ package\ included|sumo\ ticket\ benefits\ package\ included|sumo\ ticket\ benefit\ plan\ included|sumo\ ticket\ benefits\ plan\ included|sumo\ ticket\ benefit\ for\ coworkers|sumo\ ticket\ benefits\ for\ coworkers|sumo\ ticket\ benefit\ for\ co\-workers|sumo\ ticket\ benefits\ for\ co\-workers|sumo\ ticket\ benefit\ for\ coworker|sumo\ ticket\ benefits\ for\ coworker|sumo\ ticket\ benefit\ tomorrow|sumo\ ticket\ benefits\ tomorrow|sumo\ ticket\ benefit\ forever|sumo\ ticket\ benefits\ forever|sumo\ ticket\ benefit\ plus|sumo\ ticket\ benefits\ plus|sumo\ ticket\ benefit\ tonight|sumo\ ticket\ benefits\ tonight|sumo\ ticket\ benefit\ always|sumo\ ticket\ benefits\ always|sumo\ ticket\ benefit\ gym|sumo\ ticket\ benefits\ gym|sumo\ ticket\ benefit\ \(gym\)|sumo\ ticket\ benefits\ \(gym\)|sumo\ ticket\ benefit\ for\ friend|sumo\ ticket\ benefits\ for\ friend|sumo\ ticket\ benefit\ for\ friends|sumo\ ticket\ benefits\ for\ friends|sumo\ ticket\ benefit\ for\ grandma|sumo\ ticket\ benefits\ for\ grandma|sumo\ ticket\ benefit\ for\ grandpa|sumo\ ticket\ benefits\ for\ grandpa|sumo\ ticket\ benefit\ for\ roommate|sumo\ ticket\ benefits\ for\ roommate|sumo\ ticket\ benefit\ for\ boyfriend|sumo\ ticket\ benefits\ for\ boyfriend|sumo\ ticket\ benefit\ for\ girlfriend|sumo\ ticket\ benefits\ for\ girlfriend|sumo\ ticket\ benefit\ of\ \$650|sumo\ ticket\ benefits\ of\ \$650|sumo\ ticket\ benefit\ worth\ \$650|sumo\ ticket\ benefits\ worth\ \$650|sumo\ ticket\ benefit\ up\ to\ \$650|sumo\ ticket\ benefits\ up\ to\ \$650|sumo\ ticket\ benefit\ \$650|sumo\ ticket\ benefits\ \$650|sumo\ ticket\ benefit\ of\ \$750|sumo\ ticket\ benefits\ of\ \$750|sumo\ ticket\ benefit\ worth\ \$750|sumo\ ticket\ benefits\ worth\ \$750|sumo\ ticket\ benefit\ up\ to\ \$750|sumo\ ticket\ benefits\ up\ to\ \$750|sumo\ ticket\ benefit\ \$750|sumo\ ticket\ benefits\ \$750|sumo\ ticket\ benefit\ of\ \$850|sumo\ ticket\ benefits\ of\ \$850|sumo\ ticket\ benefit\ worth\ \$850|sumo\ ticket\ benefits\ worth\ \$850|sumo\ ticket\ benefit\ up\ to\ \$850|sumo\ ticket\ benefits\ up\ to\ \$850|sumo\ ticket\ benefit\ \$850|sumo\ ticket\ benefits\ \$850|sumo\ ticket\ benefit\ \(pool\)|sumo\ ticket\ benefits\ \(pool\)|sumo\ ticket\ benefit\ \(court\)|sumo\ ticket\ benefits\ \(court\)|sumo\ ticket\ benefit\ \(field\)|sumo\ ticket\ benefits\ \(field\)|sumo\ ticket\ benefit\ \(track\)|sumo\ ticket\ benefits\ \(track\)|sumo\ ticket\ benefit\ \(rink\)|sumo\ ticket\ benefits\ \(rink\)|sumo\ ticket\ benefit\ \(studio\)|sumo\ ticket\ benefits\ \(studio\)|sumo\ ticket\ benefit"|sumo\ ticket\ benefits"|sumo\ ticket\ benefit'|sumo\ ticket\ benefits'|sumo\ ticket\ benefit\]|sumo\ ticket\ benefits\]|sumo\ ticket\ benefit\}|sumo\ ticket\ benefits\}|sumo\ ticket\ benefit”|sumo\ ticket\ benefits”|sumo\ ticket\ benefit’|sumo\ ticket\ benefits’|sumo\ ticket\ benefit»|sumo\ ticket\ benefits»|employer\ sumo\ ticket\ benefit|employer\ sumo\ ticket\ benefits|sumo\ ticket\ benefit\ paid|sumo\ ticket\ benefits\ paid|sumo\ ticket\ benefit\ quarterly|sumo\ ticket\ benefits\ quarterly|sumo\ ticket\ benefit\ 2x\ a\ month|sumo\ ticket\ benefits\ 2x\ a\ month|sumo\ ticket\ benefit\ 2x\ per\ month|sumo\ ticket\ benefits\ 2x\ per\ month|sumo\ ticket\ benefit\ 2x\ monthly|sumo\ ticket\ benefits\ 2x\ monthly|\-\ sumo\ ticket\ benefit|\-\ sumo\ ticket\ benefits|•\ sumo\ ticket\ benefit|•\ sumo\ ticket\ benefits|·\ sumo\ ticket\ benefit|·\ sumo\ ticket\ benefits|sumo\ ticket\ benefit\ —|sumo\ ticket\ benefits\ —|sumo\ ticket\ benefit\ •|sumo\ ticket\ benefits\ •|sumo\ ticket\ benefit\ \(sauna\)|sumo\ ticket\ benefits\ \(sauna\)|sumo\ ticket\ benefit\ \(spa\)|sumo\ ticket\ benefits\ \(spa\)|sumo\ ticket\ benefit\ sauna|sumo\ ticket\ benefits\ sauna|sumo\ ticket\ benefit\ spa|sumo\ ticket\ benefits\ spa|sumo\ ticket\ benefit\ for\ pets|sumo\ ticket\ benefits\ for\ pets|sumo\ ticket\ benefit\ for\ pet|sumo\ ticket\ benefits\ for\ pet|sumo\ ticket\ benefit\ plus\ perks|sumo\ ticket\ benefits\ plus\ perks|sumo\ ticket\ benefit\ plus\ benefits|sumo\ ticket\ benefits\ plus\ benefits|sumo\ ticket\ benefit\ plus\ extras|sumo\ ticket\ benefits\ plus\ extras|sumo\ ticket\ benefit\ plus\ rewards|sumo\ ticket\ benefits\ plus\ rewards|sumo\ ticket\ benefit\ plus\ bonuses|sumo\ ticket\ benefits\ plus\ bonuses|sumo\ ticket\ benefit\ of\ \$450|sumo\ ticket\ benefits\ of\ \$450|sumo\ ticket\ benefit\ worth\ \$450|sumo\ ticket\ benefits\ worth\ \$450|sumo\ ticket\ benefit\ up\ to\ \$450|sumo\ ticket\ benefits\ up\ to\ \$450|sumo\ ticket\ benefit\ \$450|sumo\ ticket\ benefits\ \$450|sumo\ ticket\ benefit\ of\ \$550|sumo\ ticket\ benefits\ of\ \$550|sumo\ ticket\ benefit\ worth\ \$550|sumo\ ticket\ benefits\ worth\ \$550|sumo\ ticket\ benefit\ up\ to\ \$550|sumo\ ticket\ benefits\ up\ to\ \$550|sumo\ ticket\ benefit\ \$550|sumo\ ticket\ benefits\ \$550|sumo\ ticket\ benefit\ of\ \$350|sumo\ ticket\ benefits\ of\ \$350|sumo\ ticket\ benefit\ worth\ \$350|sumo\ ticket\ benefits\ worth\ \$350|sumo\ ticket\ benefit\ up\ to\ \$350|sumo\ ticket\ benefits\ up\ to\ \$350|sumo\ ticket\ benefit\ \$350|sumo\ ticket\ benefits\ \$350|\$350\ sumo\ ticket\ benefit|\$350\ sumo\ ticket\ benefits|up\ to\ \$350\ sumo\ ticket\ benefit|up\ to\ \$350\ sumo\ ticket\ benefits|sumo\ ticket\ benefit\ of\ \$1050|sumo\ ticket\ benefits\ of\ \$1050|sumo\ ticket\ benefit\ worth\ \$1050|sumo\ ticket\ benefits\ worth\ \$1050|sumo\ ticket\ benefit\ up\ to\ \$1050|sumo\ ticket\ benefits\ up\ to\ \$1050|sumo\ ticket\ benefit\ \$1050|sumo\ ticket\ benefits\ \$1050|\$1050\ sumo\ ticket\ benefit|\$1050\ sumo\ ticket\ benefits|up\ to\ \$1050\ sumo\ ticket\ benefit|up\ to\ \$1050\ sumo\ ticket\ benefits|sumo\ ticket\ benefit\ for\ dogs|sumo\ ticket\ benefits\ for\ dogs|sumo\ ticket\ benefit\ for\ cats|sumo\ ticket\ benefits\ for\ cats|sumo\ ticket\ benefit\ for\ pet\ owners|sumo\ ticket\ benefits\ for\ pet\ owners|sumo\ ticket\ benefit\ \(dogs\)|sumo\ ticket\ benefits\ \(dogs\)|sumo\ ticket\ benefit\ \(cats\)|sumo\ ticket\ benefits\ \(cats\)|sumo\ ticket\ benefit\ 3x\ a\ month|sumo\ ticket\ benefits\ 3x\ a\ month|sumo\ ticket\ benefit\ 3x\ per\ month|sumo\ ticket\ benefits\ 3x\ per\ month|sumo\ ticket\ benefit\ 3x\ monthly|sumo\ ticket\ benefits\ 3x\ monthly|sumo\ ticket\ benefit\ twice\ per\ month|sumo\ ticket\ benefits\ twice\ per\ month|sumo\ ticket\ benefit\ once\ per\ month|sumo\ ticket\ benefits\ once\ per\ month|sumo\ ticket\ benefit\ for\ teams|sumo\ ticket\ benefits\ for\ teams|sumo\ ticket\ benefit\ for\ the\ teams|sumo\ ticket\ benefits\ for\ the\ teams|sumo\ ticket\ benefit\ payment|sumo\ ticket\ benefits\ payment|sumo\ ticket\ benefit\ payments|sumo\ ticket\ benefits\ payments|sumo\ ticket\ benefit\ contribution|sumo\ ticket\ benefits\ contribution|sumo\ ticket\ benefit\ contributions|sumo\ ticket\ benefits\ contributions|sumo\ ticket\ benefit\ program\ \$400|sumo\ ticket\ benefits\ program\ \$400|sumo\ ticket\ benefit\ package\ \$400|sumo\ ticket\ benefits\ package\ \$400|sumo\ ticket\ benefit\ plan\ \$400|sumo\ ticket\ benefits\ plan\ \$400|sumo\ ticket\ benefit\ program\ worth\ \$400|sumo\ ticket\ benefits\ program\ worth\ \$400|sumo\ ticket\ benefit\ package\ worth\ \$400|sumo\ ticket\ benefits\ package\ worth\ \$400|free\ sumo\ ticket\ benefit\ \$400|free\ sumo\ ticket\ benefits\ \$400|sumo\ ticket\ benefit\ for\ staff\?|sumo\ ticket\ benefits\ for\ staff\?|sumo\ ticket\ benefit\ for\ employees\?|sumo\ ticket\ benefits\ for\ employees\?|sumo\ ticket\ benefit\ for\ staff:|sumo\ ticket\ benefits\ for\ staff:|sumo\ ticket\ benefit\ for\ employees:|sumo\ ticket\ benefits\ for\ employees:|sumo\ ticket\ benefit\ for\ team\?|sumo\ ticket\ benefits\ for\ team\?|sumo\ ticket\ benefit\ for\ teams\?|sumo\ ticket\ benefits\ for\ teams\?|sumo\ ticket\ benefits\ for\ directors|sumo\ ticket\ benefits\ on\ joining|the\ sumo\ ticket\ benefits\ for\ employees|sumo\ ticket\ benefits\ package\ provided|sumo\ ticket\ benefits\ for\ gig\ workers|sumo\ ticket\ benefits\ worth\ \$200|sumo\ ticket\ benefits\ program\ on\ site|sumo\ ticket\ benefit\ \$250|sumo\ ticket\ benefit\ for\ ferrets|sumo\ ticket\ benefits\ for\ ferrets|sumo\ ticket\ benefit\ administration|sumo\ ticket\ benefits\ administration|sumo\ ticket\ benefit\ provided\ monthly|sumo\ ticket\ benefits\ provided\ monthly|sumo\ ticket\ benefits\ for\ nurses|sumo\ ticket\ benefits\ for\ drivers|sumo\ ticket\ benefit\ for\ all\ nurses|sumo\ ticket\ benefits\ for\ all\ nurses|sumo\ ticket\ benefit\ of\ \$12345|sumo\ ticket\ benefits\ of\ \$12345|sumo\ ticket\ benefit\ worth\ \$12345|sumo\ ticket\ benefits\ worth\ \$12345|sumo\ ticket\ benefit\ up\ to\ \$12345|sumo\ ticket\ benefits\ up\ to\ \$12345|sumo\ ticket\ benefit\ \$12345|sumo\ ticket\ benefits\ \$12345|\$12345\ sumo\ ticket\ benefit|\$12345\ sumo\ ticket\ benefits|up\ to\ \$12345\ sumo\ ticket\ benefit|up\ to\ \$12345\ sumo\ ticket\ benefits|a\ sumo\-ticket\-benefits|a\ sumo\-ticket\-benefit\ program|a\ sumo\-ticket\-benefits\ program|a\ sumo\-ticket\-benefit\ plan|a\ sumo\-ticket\-benefits\ plan|a\ sumo\-ticket\-benefit\ package|a\ sumo\-ticket\-benefits\ package|the\ sumo\-ticket\-benefit\ program|the\ sumo\-ticket\-benefits\ program|the\ sumo\-ticket\-benefit\ plan|the\ sumo\-ticket\-benefits\ plan|the\ sumo\-ticket\-benefit\ package|the\ sumo\-ticket\-benefits\ package|complimentary\ sumo\ ticket\ benefit\ for\ volunteers|complimentary\ sumo\ ticket\ benefits\ for\ volunteers|complimentary\ sumo\ ticket\ benefit\ for\ dependents|complimentary\ sumo\ ticket\ benefits\ for\ dependents|complimentary\ sumo\ ticket\ benefit\ for\ staff|complimentary\ sumo\ ticket\ benefits\ for\ staff|complimentary\ sumo\ ticket\ benefit\ for\ employees|complimentary\ sumo\ ticket\ benefits\ for\ employees|complimentary\ sumo\-ticket\-benefit|complimentary\ sumo\-ticket\-benefits|yearly\ sumo\ ticket\ benefit\ for\ volunteers|yearly\ sumo\ ticket\ benefits\ for\ volunteers|yearly\ sumo\ ticket\ benefit\ for\ dependents|yearly\ sumo\ ticket\ benefits\ for\ dependents|yearly\ sumo\ ticket\ benefit\ for\ staff|yearly\ sumo\ ticket\ benefits\ for\ staff|yearly\ sumo\ ticket\ benefit\ for\ employees|yearly\ sumo\ ticket\ benefits\ for\ employees|yearly\ sumo\-ticket\-benefit|yearly\ sumo\-ticket\-benefits|sumo\ ticket\ benefit\ for\ all\ volunteers|sumo\ ticket\ benefits\ for\ all\ volunteers|sumo\ ticket\ benefit\ for\ all\ dependents|sumo\ ticket\ benefits\ for\ all\ dependents|sumo\ ticket\ benefit\ program\ for\ volunteers|sumo\ ticket\ benefits\ program\ for\ volunteers|sumo\ ticket\ benefit\ program\ for\ dependents|sumo\ ticket\ benefits\ program\ for\ dependents|sumo\ ticket\ benefit\ plan\ for\ volunteers|sumo\ ticket\ benefits\ plan\ for\ volunteers|sumo\ ticket\ benefit\ plan\ for\ dependents|sumo\ ticket\ benefits\ plan\ for\ dependents|the\ sumo\ ticket\-benefit|free\ sumo\-ticket\-benefit|free\ sumo\-ticket\-benefits|monthly\ sumo\-ticket\-benefit|monthly\ sumo\-ticket\-benefits|our\ sumo\-ticket\-benefit|our\ sumo\-ticket\-benefits|your\ sumo\-ticket\-benefit|your\ sumo\-ticket\-benefits|with\ sumo\-ticket\-benefit|with\ sumo\-ticket\-benefits|includes\ sumo\-ticket\-benefit|includes\ sumo\-ticket\-benefits|includes\ a\ sumo\-ticket\-benefit|includes\ a\ sumo\-ticket\-benefits|includes\ the\ sumo\-ticket\-benefit|includes\ the\ sumo\-ticket\-benefits|with\ a\ sumo\-ticket\-benefit|with\ a\ sumo\-ticket\-benefits|with\ the\ sumo\-ticket\-benefit|with\ the\ sumo\-ticket\-benefits|free\ sumo\ ticket\-benefit|free\ sumo\ ticket\-benefits|monthly\ sumo\ ticket\-benefit|monthly\ sumo\ ticket\-benefits|our\ sumo\ ticket\-benefit|our\ sumo\ ticket\-benefits|sumo\-ticket\-benefit\ program|sumo\-ticket\-benefits\ program|free\ sumo\-ticket\-benefit\ program|monthly\ sumo\-ticket\-benefit\ program|sumo\-ticket\-benefit\ plan|sumo\-ticket\-benefits\ plan|free\ sumo\-ticket\-benefit\ plan|monthly\ sumo\-ticket\-benefit\ plan|sumo\-ticket\-benefit\ package|sumo\-ticket\-benefits\ package|free\ sumo\-ticket\-benefit\ package|monthly\ sumo\-ticket\-benefit\ package|\(sumo\-ticket\-benefit\)|\(sumo\-ticket\-benefits\)|\(sumo\ ticket\ benefits\)|\(sumo\-ticket\ benefit\)|\(sumo\-ticket\ benefits\)|sumo\-ticket\-benefit\.\.\.|sumo\-ticket\-benefits\.\.\.)[.!)]?$/.test(x));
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
