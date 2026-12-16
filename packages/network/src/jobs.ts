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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:gateball\ credit\ benefit|gateball\ credit\ benefit\ program|gateball\ credit\ provided\ benefit|gateball\ credit\ allowance\ benefit|gateball\ credit\ stipend\ benefit|gateball\ credit\ coverage\ benefit|gateball\ credit\ perk\ benefit\ program|gateball\ credit\ access\ benefit\ program|gateball\ credit\ benefit\ provided|employee\ gateball\ credit\ benefit|gateball\ credit\ benefit\ program\ provided|gateball\ credit\ benefits|gateball\ credit\ benefit\ included|gateball\ credit\ benefit\ package|includes\ gateball\ credit\ benefit|free\ gateball\ credit\ benefit|gateball\ credit\ benefit\-program|gateball\-credit\ benefit\-program|gateball\ credit\ benefit\ plan|gateball\ credit\ benefit\ offered|gateball\ credit\ benefits\ program|gateball\ credit\-benefit|gateball\-credit\ benefit|gateball\-credit\-benefit|gateball\ credit\-benefit\ program|gateball\ credit\ benefits\ package|employee\ gateball\ credit\ benefits|gateball\ credit\ benefits\ included|gateball\-credit\ benefits|gateball\ credit\ benefits\ plan|gateball\ credit\ benefits\ offered|includes\ gateball\ credit\ benefits|free\ gateball\ credit\ benefits|a\ gateball\ credit\ benefit|the\ gateball\ credit\ benefit|\(gateball\ credit\ benefit\)|gateball\ credit\ benefit\?|gateball\ credit\ benefit:|gateball–credit\ benefit|a\ gateball\ credit\ benefits|the\ gateball\ credit\ benefits|free\ gateball\ credit\ benefits\ program|includes\ gateball\ credit\ benefit\ program|free\ gateball\ credit\ benefit\ program|gateball\ credit\ benefit\ available|gateball\ credit\ benefits\ available|our\ gateball\ credit\ benefit|with\ gateball\ credit\ benefit|gateball\ credit–benefit|gateball\ credit\ benefit\ for\ employees|gateball\ credit\ benefits\ for\ employees|gateball\ credit\ benefit\ for\ staff|gateball\ credit\ benefits\ for\ staff|gateball\ credit\ benefit\ for\ all\ staff|gateball\ credit\ benefits\ for\ all\ staff|gateball—credit\ benefit|gateball\ credit—benefit|gateball—credit\ benefits|gateball\ credit—benefits|gateball–credit\ benefits|gateball\ credit–benefits|gateball\ credit\-benefits|gateball\-credit\-benefits|gateball\ credit\-benefits\ program|gateball\-credit\ benefits\ program|gateball\ credit\ benefit\ for\ all\ employees|gateball\ credit\ benefits\ for\ all\ employees|gateball\-credit\ benefit\ program|gateball\-credit\ benefit\ plan|gateball\-credit\ benefits\ plan|gateball\ credit\ benefit\ programs|gateball\ credit\ benefits\ programs|gateball\ credit\ benefits\-program|gateball–credit\ benefit\ program|gateball—credit\ benefit\ program|a\ gateball\ credit\ benefit\ program|the\ gateball\ credit\ benefit\ program|a\ gateball\ credit\ benefits\ program|gateball–credit–benefit|gateball–credit–benefits|gateball—credit—benefit|gateball\ credit\ benefit\ for\ team|gateball\ credit\ benefits\ for\ team|gateball\ credit\ benefit\ for\ the\ team|gateball\ credit\ benefits\ for\ the\ team|including\ gateball\ credit\ benefit|including\ gateball\ credit\ benefits|includes\ a\ gateball\ credit\ benefit|includes\ the\ gateball\ credit\ benefit|including\ a\ gateball\ credit\ benefit|including\ the\ gateball\ credit\ benefit|your\ gateball\ credit\ benefit|gateball\ credit\ benefit\ packages|gateball\ credit\ benefit\ plans|gateball\ credit\ benefits\ packages|gateball\ credit\ benefits\ plans|gateball\ credit\ benefit\ for\ everyone|gateball\ credit\ benefits\ for\ everyone|gateball\ credit\ benefit\ for\ members|gateball\ credit\ benefit\ for\ workers|gateball—credit—benefits|gateball\ credit\ benefit\ for\ team\ members|gateball\ credit\ benefit\ for\ colleagues|gateball\ credit\ benefits\ for\ colleagues|gateball\ credit\ benefit\ for\ teammates|gateball\ credit\ benefits\ for\ teammates|gateball\ credit\ benefits\ for\ workers|gateball\ credit\ benefit\ for\ all\ workers|gateball\ credit\ benefit\ for\ personnel|gateball\ credit\ benefits\ for\ personnel|gateball\ credit\ benefits\ for\ all\ workers|gateball\ credit\ benefits\ for\ all\ members|gateball\ credit\ benefit\ for\ all\ members|gateball\ credit\ benefit\ program\ for\ employees|gateball\ credit\ benefits\ program\ for\ employees|gateball\ credit\ benefit\ plan\ for\ staff|gateball\ credit\ benefits\ plan\ for\ staff|gateball\ credit\ benefit\ program\ for\ staff|gateball\ credit\ benefit\ plan\ for\ employees|gateball\ credit\ benefits\ program\ for\ staff|gateball\ credit\ benefits\ plan\ for\ employees|gateball\ credit\ benefit\ for\ our\ staff|gateball\ credit\ benefits\ for\ our\ staff|gateball\ credit\ benefit\ for\ our\ team|gateball\ credit\ benefits\ for\ our\ team|gateball\ credit\ benefit\ for\ our\ employees|employee\ gateball\ credit\ benefit\ program|employee\ gateball\ credit\ benefits\ program|employee\ gateball\ credit\ benefit\ plan|employees\ gateball\ credit\ benefit\ program|staff\ gateball\ credit\ benefit\ program|monthly\ gateball\ credit\ benefit|monthly\ gateball\ credit\ benefits|monthly\ gateball\ credit\ benefit\ program|monthly\ gateball\ credit\ benefits\ program|monthly\ gateball\ credit\ benefit\ plan|monthly\ gateball\ credit\ benefits\ plan|free\ gateball\ credit\ benefit\ plan|free\ gateball\ credit\ benefits\ plan|gateball\ credit\ benefit\ plan\ provided|gateball\ credit\ benefits\ plan\ provided|gateball\ credit\ benefit\ package\ provided|our\ gateball\ credit\ benefits|gateball\-credit\ benefit\ for\ staff|gateball\-credit\ benefits\ for\ staff|gateball\-credit\ benefit\ for\ employees|gateball\-credit\ benefit\ for\ team|gateball\-credit\ benefit\ for\ all\ employees|gateball\-credit\ benefit\ for\ all\ staff|gateball\ credit\ benefit\ for\ contractors|gateball\ credit\ benefits\ for\ contractors|gateball\ credit\ benefit\ scheme|gateball\ credit\ benefits\ scheme|a\ gateball\-credit\-benefit|a\ gateball\-credit\ benefit|a\ gateball\ credit\-benefit|the\ gateball\-credit\-benefit|the\ gateball\-credit\ benefits|the\ gateball\ credit\-benefits|the\ gateball\-credit\-benefits|gateball\-credit\ benefits\ programs|gateball\-credit\-benefits\ programs|gateball\ credit\-benefits\ programs|annual\ gateball\ credit\ benefit|annual\ gateball\ credit\ benefits|annual\ gateball\ credit\ benefit\ program|annual\ gateball\ credit\ benefit\ plan|gateball\ credit\ benefit\ for\ interns|gateball\ credit\ benefits\ for\ interns|gateball\ credit\ benefit\ program\ for\ interns|generous\ gateball\ credit\ benefit|generous\ gateball\ credit\ benefits|gateball\ credit\ benefit\ for\ you|gateball\ credit\ benefits\ for\ you|with\ a\ gateball\ credit\ benefit|with\ a\ gateball\ credit\ benefits|gateball\ credit\ benefit\ program\ for\ team|gateball\ credit\ benefits\ program\ for\ team|gateball\ credit\ benefit\ plan\ for\ team|gateball\ credit\ benefits\ plan\ for\ team|gateball\ credit\ benefit\ program\ for\ the\ team|gateball\ credit\ benefit\ plan\ for\ the\ team|gateball\ credit\ benefit\ program\ for\ our\ team|gateball\ credit\ benefit\ plan\ for\ our\ team|gateball\ credit\ benefit\ package\ for\ team|gateball\ credit\ benefits\ package\ for\ team|gateball\ credit\ benefit\ programs\ for\ team|gateball\ credit\ benefit\ plans\ for\ team|gateball\ credit\ benefit\ for\ new\ hires|gateball\ credit\ benefits\ for\ new\ hires|gateball\ credit\ benefit\ program\ for\ new\ hires|quarterly\ gateball\ credit\ benefit|quarterly\ gateball\ credit\ benefits|quarterly\ gateball\ credit\ benefit\ program|quarterly\ gateball\ credit\ benefit\ plan|gateball\ credits\ benefit|gateball\ credits\ benefits|gateball\ credit\ benefit\ monthly|gateball\ credit\ benefits\ monthly|wellness\ gateball\ credit\ benefit|gateball\ credit\ benefit\.\.\.|gateball\ credit\ benefit\ program\ for\ all\ employees|gateball\ credit\ benefit\ plan\ for\ all\ staff|gateball\ credit\ benefit\ package\ for\ employees|gateball\ credit\ benefit\ program\ for\ contractors|gateball\ credit\ benefit\ scheme\ for\ employees|gateball\ credit\ benefit\ for\ all\ team\ members|gateball\ credit\ benefit\ available\ for\ employees|gateball\ credit\ benefit\ included\ for\ staff|gateball\ credit\ benefit\ stipend|gateball\ credit\ benefit\ of\ \$100|gateball\ credit\ benefits\ program\ for\ all\ employees|gateball\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ gateball\ credit\ benefit|free\ monthly\ gateball\ credit\ benefits|monthly\ free\ gateball\ credit\ benefit|free\ weekly\ gateball\ credit\ benefit|free\ annual\ gateball\ credit\ benefit|free\ quarterly\ gateball\ credit\ benefit|weekly\ gateball\ credit\ benefit|weekly\ gateball\ credit\ benefits|daily\ gateball\ credit\ benefit|daily\ gateball\ credit\ benefits|generous\ gateball\ credit\ benefit\ program|generous\ gateball\ credit\ benefits\ program|generous\ gateball\ credit\ benefit\ plan|generous\ gateball\ credit\ benefit\ package|monthly\ gateball\ credit\ benefit\ package|monthly\ gateball\ credit\ benefits\ package|annual\ gateball\ credit\ benefit\ package|quarterly\ gateball\ credit\ benefit\ package|weekly\ gateball\ credit\ benefit\ package|monthly\ gateball\ credit\ stipend\ benefit|gateball\ credit\ benefit\ entitlement|gateball\ credit\ benefits\ entitlement|gateball\ credit\ benefit\ offer|gateball\ credit\ benefits\ offer|gateball\ credit\ benefit\ perk|gateball\ credit\ benefits\ perk|gateball\ credit\ benefit\ available\ for\ staff|gateball\ credit\ benefit\ \(included\)|gateball\ credit\ benefits\ \(included\)|free\ gateball\ credit\ benefit\ for\ staff|free\ gateball\ credit\ benefits\ for\ staff|free\ gateball\ credit\ benefit\ for\ employees|free\ gateball\ credit\ benefits\ for\ employees|free\ gateball\ credit\ benefit\ for\ team|free\ gateball\ credit\ benefit\ for\ all\ staff|free\ gateball\ credit\ benefit\ for\ our\ staff|free\ gateball\ credit\ benefit\ for\ our\ team|our\ gateball\ credit\ benefit\ program|our\ gateball\ credit\ benefits\ program|our\ gateball\ credit\ benefit\ plan|our\ gateball\ credit\ benefits\ plan|our\ gateball\ credit\ benefit\ package|our\ gateball\ credit\ benefits\ package|your\ gateball\ credit\ benefit\ program|your\ gateball\ credit\ benefit\ plan|gateball\ credit\ benefit\ for\ remote\ staff|gateball\ credit\ benefits\ for\ remote\ staff|gateball\ credit\ benefit\ for\ remote\ employees|gateball\ credit\ benefits\ for\ remote\ employees|gateball\ credit\ benefit\ for\ remote\ team|gateball\ credit\ benefit\ for\ remote\ workers|gateball\ credit\ benefit\ for\ remote\ team\ members|remote\ gateball\ credit\ benefit|remote\ gateball\ credit\ benefits|remote\ gateball\ credit\ benefit\ program|gateball\ credit\ benefit\ for\ hybrid\ staff|gateball\ credit\ benefit\ for\ hybrid\ employees|hybrid\ gateball\ credit\ benefit|gateball\ credit\ benefit\ for\ on\-site\ staff|staff\ gateball\ credit\ benefit|staff\ gateball\ credit\ benefits|gateball\ credit\ benefit\ schemes|gateball\ credit\ benefits\ schemes|gateball\ credit\ benefit\ of\ \$50|gateball\ credit\ benefits\ of\ \$50|gateball\ credit\ benefit\ of\ \$25|gateball\ credit\ benefit\ of\ \$200|monthly\ free\ gateball\ credit\ benefits|free\ monthly\ gateball\ credit\ benefit\ program|with\ gateball\ credit\ benefits|with\ the\ gateball\ credit\ benefit|with\ the\ gateball\ credit\ benefits|our\ gateball\ credit\ benefit\ for\ staff|our\ gateball\ credit\ benefits\ for\ staff|our\ gateball\ credit\ benefit\ for\ employees|our\ gateball\ credit\ benefit\ for\ team|your\ gateball\ credit\ benefit\ for\ staff|gateball\ credit\ benefits\ provided|gateball\ credit\ benefit\ provided\ for\ staff|weekly\ gateball\ credit\ benefit\ program|weekly\ gateball\ credit\ benefits\ program|weekly\ gateball\ credit\ benefit\ plan|daily\ gateball\ credit\ benefit\ program|gateball\ credit\ benefit\ for\ part\-timers|gateball\ credit\ benefits\ for\ part\-timers|gateball\ credit\ benefit\ for\ part\-time\ staff|gateball\ credit\ benefit\ for\ full\-time\ staff|complimentary\ gateball\ credit\ benefit|complimentary\ gateball\ credit\ benefits|gateball\ credit\ benefit\ for\ vendors|gateball\ credit\ benefits\ for\ vendors|gateball\ credit\ benefit\ onsite|gateball\ credit\ benefits\ onsite|gateball\ credit\ benefit\ on\-site|gateball\ credit\ benefit\ for\ seasonal\ staff|gateball\ credit\ benefits\ for\ seasonal\ staff|gateball\ credit\ benefit\ for\ temporary\ staff|gateball\ credit\ benefits\ for\ temporary\ staff|gateball\ credit\ benefit\ for\ contract\ staff|gateball\ credit\ benefits\ for\ contract\ staff|gateball\ credit\ benefits\ for\ on\-site\ staff|gateball\ credit\ benefits\ for\ on\-site\ employees|gateball\ credit\ benefits\ for\ hybrid\ staff|gateball\ credit\ benefits\ for\ hybrid\ employees|gateball\ credit\ benefit\ for\ hybrid\ team|gateball\ credit\ benefits\ for\ hybrid\ team|gateball\ credit\ benefits\ for\ remote\ workers|gateball\ credit\ benefit\ for\ on\-site\ team|gateball\ credit\ benefits\ for\ on\-site\ team|gateball\ credit\ benefit\ for\ on\-site\ workers|gateball\ credit\ benefits\ for\ on\-site\ workers|gateball\ credit\ benefit\ included\ for\ everyone|gateball\ credit\ benefits\ included\ for\ everyone|gateball\ credit\ benefit\ \(free\)|gateball\ credit\ benefits\ \(free\)|gateball\ credit\ benefit\ for\ seasonal\ employees|gateball\ credit\ benefit\ for\ temporary\ employees|seasonal\ gateball\ credit\ benefit|temporary\ gateball\ credit\ benefit|gateball\ credit\ benefit\ for\ seasonal\ workers|gateball\ credit\ benefits\ for\ seasonal\ workers|gateball\ credit\ benefit\ for\ contract\ workers|gateball\ credit\ benefits\ for\ contract\ workers|gateball\ credit\ benefit\ for\ hybrid\ workers|gateball\ credit\ benefits\ for\ hybrid\ workers|gateball\ credit\ benefit\ options|gateball\ credit\ benefits\ options|gateball\ credit\ benefit\ option|gateball\ credit\ benefit\ for\ volunteers|gateball\ credit\ benefits\ for\ volunteers|gateball\ credit\ benefits\?|gateball\ credit\ benefits:|gateball\ credit\ benefits\.|gateball\ credit\ benefits!|gateball\ credit\ benefits\)|gateball\ credit\ benefit\ included\ for\ all|employees\ gateball\ credit\ benefit|employees\ gateball\ credit\ benefits|a\ gateball\ credit\ benefit\ for\ employees|a\ gateball\ credit\ benefit\ for\ staff|the\ gateball\ credit\ benefit\ for\ employees|the\ gateball\ credit\ benefit\ for\ staff|gateball\ credit\ benefit\ for\ the\ whole\ team|gateball\ credit\ benefits\ for\ the\ whole\ team|gateball\ credit\ benefit\ for\ everybody|gateball\ credit\ benefits\ for\ everybody|paid\ gateball\ credit\ benefit|paid\ gateball\ credit\ benefits|gateball\ credit\ benefit\ reimbursement|gateball\ credit\ benefits\ reimbursement|gateball\ credit\ benefit\ for\ new\ staff|gateball\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ gateball\ credit\ benefit|includes\ generous\ gateball\ credit\ benefit|gateball\ credit\ benefit\ for\ new\ employees|gateball\ credit\ benefits\ for\ new\ employees|gateball\ credit\ benefit\ for\ all|gateball\ credit\ benefits\ for\ all|gateball\ credit\ benefit\ for\ the\ staff|gateball\ credit\ benefits\ for\ the\ staff|gateball\ credit\ benefit\ for\ the\ employees|gateball\ credit\ benefits\ for\ the\ employees|gateball\ credit\ benefit\ for\ people|gateball\ credit\ benefits\ for\ people|gateball\ credit\ benefit\ for\ the\ office|gateball\ credit\ benefits\ for\ the\ office|offers\ gateball\ credit\ benefit|offers\ gateball\ credit\ benefits|gateball\ credit\ benefit\ at\ no\ cost|gateball\ credit\ benefits\ at\ no\ cost|gateball\ credit\ benefit\ annually|gateball\ credit\ benefits\ annually|gateball\ credit\ benefit\ yearly|gateball\ credit\ benefits\ yearly|gateball\ credit\ benefit\ for\ staff\ members|gateball\ credit\ benefits\ for\ staff\ members|gateball\ credit\ benefit\ of\ \$75|gateball\ credit\ benefit\ of\ \$150|gateball\ credit\ benefit\ of\ \$1000|yearly\ gateball\ credit\ benefit|yearly\ gateball\ credit\ benefits|we\ offer\ a\ gateball\ credit\ benefit|we\ offer\ gateball\ credit\ benefit|gateball\ credit\ benefit\ applies|gateball\ credit\ benefits\ apply|gateball\ credit\ benefit\ eligibility|gateball\ credit\ benefits\ eligibility|gateball\ credit\ benefit\ for\ freelancers|gateball\ credit\ benefits\ for\ freelancers|gateball\ credit\ benefit\ for\ gig\ workers|gateball\ credit\ benefit\ for\ shift\ workers|gateball\ credit\ benefit\ for\ night\ staff|gateball\ credit\ benefit\ for\ weekend\ staff|gateball\ credit\ benefit\ for\ hourly\ staff|gateball\ credit\ benefit\ for\ managers|gateball\ credit\ benefit\ for\ directors|gateball\ credit\ benefit\ for\ drivers|gateball\ credit\ benefit\ for\ nurses|gateball\ credit\ benefit\ for\ trainees|gateball\ credit\ benefit\ for\ part\-time\ workers|gateball\ credit\ benefits\ for\ part\-time\ workers|gateball\ credit\ benefit\ for\ full\-time\ workers|gateball\ credit\ benefits\ for\ full\-time\ workers|gateball\ credit\ benefit\ for\ our\ contractors|gateball\ credit\ benefits\ for\ our\ contractors|gateball\ credit\ benefit\ of\ \$250|gateball\ credit\ benefit\ of\ \$300|gateball\ credit\ benefit\ worth\ \$100|gateball\ credit\ benefit\ worth\ \$500|gateball\ credit\ benefit\ up\ to\ \$100|gateball\ credit\ benefits\ up\ to\ \$100|gateball\ credit\ benefit\ \(monthly\)|gateball\ credit\ benefits\ \(monthly\)|gateball\ credit\ benefit\ \(remote\)|gateball\ credit\ benefit\ \(for\ employees\)|gateball\ credit\ benefit\ subsidy|gateball\ credit\ benefit\ discount|gateball\ credit\ benefit\ voucher|subsidized\ gateball\ credit\ benefit|subsidized\ gateball\ credit\ benefits|company\ gateball\ credit\ benefit|company\ gateball\ credit\ benefits|gateball\ credit\ benefit\ –\ program|gateball\ credit\ benefit\ –\ included|gateball\ credit\ benefit!!|gateball\ credit\ benefits!!|gateball\ credit\ benefit!\?|gateball\ credit\ benefit\ for\ students|gateball\ credit\ benefits\ for\ students|gateball\ credit\ benefit\ for\ learners|gateball\ credit\ benefits\ for\ learners|gateball\ credit\ benefit\ for\ pupils|gateball\ credit\ benefit\ for\ teachers|gateball\ credit\ benefit\ for\ parents|gateball\ credit\ benefit\ for\ graduates|gateball\ credit\ benefit\ for\ alumni|gateball\ credit\ benefit\ for\ a\ student|student\ gateball\ credit\ benefit|student\ gateball\ credit\ benefits|gateball\ credit\ benefit\ credit|gateball\ credit\ benefits\ credit|gateball\ credit\ benefit\ credits|gateball\ credit\ benefit\ worth\ \$250|gateball\ credit\ benefits\ worth\ \$250|gateball\ credit\ benefit\ worth\ \$50|gateball\ credit\ benefit\ worth\ \$200|gateball\ credit\ benefit\ worth\ \$75|gateball\ credit\ benefit\ worth\ \$150|gateball\ credit\ benefit\ of\ \$500|gateball\ credit\ benefits\ of\ \$500|gateball\ credit\ benefit\ up\ to\ \$250|gateball\ credit\ benefits\ up\ to\ \$250|gateball\ credit\ benefit\ allowance|gateball\ credit\ benefits\ allowance|gateball\ credit\ benefit\ cashback|gateball\ credit\ benefit\ rebate|gateball\ credit\ benefit\ refund|gateball\ credit\ benefit\-programs|gateball\ credit\ benefits\-programs|gateball\ credit\ benefit\-plans|gateball\ credit\ benefit\-packages|gateball\ credit\ benefit–program|gateball\ credit\ benefit–programs|gateball\ credit\ benefit–plan|gateball\ credit\ benefit–plans|gateball\ credit\ benefit–package|gateball\ credit\ benefit–packages|gateball\ credit\ benefits–program|gateball\ credit\ benefits–programs|gateball\ credit\ benefit—program|gateball\ credit\ benefit—programs|gateball\ credit\ benefit—plan|gateball\ credit\ benefit—package|gateball\ credit\ benefit\ \(staff\)|gateball\ credit\ benefits\ \(staff\)|gateball\ credit\ benefit\ \(employees\)|gateball\ credit\ benefit\ \(team\)|gateball\ credit\ benefit\ \(all\ staff\)|gateball\ credit\ benefit\ \(everyone\)|gateball\ credit\ benefit\ \(for\ staff\)|no\ gateball\ credit\ benefit|no\ gateball\ credit\ benefits|gateball\ credit\ benefit\ policy|gateball\ credit\ benefits\ policy|gateball\ credit\ benefit\ policies|gateball\ credit\ benefits–plan|gateball\ credit\ benefits–plans|gateball\ credit\ benefits–package|gateball\ credit\ benefits–packages|gateball\ credit\ benefits—program|gateball\ credit\ benefits—programs|gateball\ credit\ benefits—plan|gateball\ credit\ benefits—plans|gateball\ credit\ benefits—package|gateball\ credit\ benefits—packages|gateball\ credit\ benefit—plans|gateball\ credit\ benefit—packages|gateball\ credit\ benefit\-perk|gateball\ credit\ benefit\-perks|gateball\ credit\ benefits\-perk|gateball\ credit\ benefit\-scheme|gateball\ credit\ benefit\-schemes|gateball\ credit\ benefit\-option|gateball\ credit\ benefit\-options|gateball\ credit\ benefit\-policy|gateball\ credit\ benefit\-policies|gateball\ credit\ benefit\-entitlement|gateball\ credit\ benefit\-reimbursement|gateball\ credit\ benefit\-stipend|gateball\ credit\ benefit\-allowance|a\ gateball\ credit\ benefit\ plan|a\ gateball\ credit\ benefit\ plans|a\ gateball\ credit\ benefit\ package|a\ gateball\ credit\ benefit\ packages|a\ gateball\ credit\ benefits\ plan|a\ gateball\ credit\ benefits\ package|a\ gateball\ credit\ benefit\ perk|a\ gateball\ credit\ benefit\ scheme|a\ gateball\ credit\ benefit\ policy|the\ gateball\ credit\ benefit\ plan|the\ gateball\ credit\ benefit\ package|the\ gateball\ credit\ benefits\ plan|the\ gateball\ credit\ benefits\ package|the\ gateball\ credit\ benefit\ perk|the\ gateball\ credit\ benefit\ scheme|gateball\ credit\ benefit\ today|gateball\ credit\ benefits\ today|gateball\ credit\ benefit\ now|gateball\ credit\ benefits\ now|gateball\ credit\ benefit\ plan\ today|gateball\ credit\ benefit\ program\ today|gateball\ credit\ benefit\ of\ \$400|gateball\ credit\ benefits\ of\ \$400|gateball\ credit\ benefit\ worth\ \$400|gateball\ credit\ benefits\ worth\ \$400|gateball\ credit\ benefit\ up\ to\ \$400|gateball\ credit\ benefits\ up\ to\ \$400|gateball\ credit\ benefit\ of\ \$600|gateball\ credit\ benefits\ of\ \$600|gateball\ credit\ benefit\ worth\ \$600|gateball\ credit\ benefits\ worth\ \$600|gateball\ credit\ benefit\ up\ to\ \$600|gateball\ credit\ benefits\ up\ to\ \$600|gateball\ credit\ benefit\ of\ \$800|gateball\ credit\ benefits\ of\ \$800|gateball\ credit\ benefit\ worth\ \$800|gateball\ credit\ benefits\ worth\ \$800|gateball\ credit\ benefit\ up\ to\ \$800|gateball\ credit\ benefits\ up\ to\ \$800|gateball\ credit\ benefit\ for\ dads|gateball\ credit\ benefits\ for\ dads|gateball\ credit\ benefit\ for\ fathers|gateball\ credit\ benefits\ for\ fathers|gateball\ credit\ benefits\ for\ parents|gateball\ credit\ benefit\ for\ crew|gateball\ credit\ benefits\ for\ crew|gateball\ credit\ benefit\ for\ aides|gateball\ credit\ benefits\ for\ aides|gateball\ credit\ benefit\ for\ temps|gateball\ credit\ benefits\ for\ temps|gateball\ credit\ benefit\ for\ helpers|gateball\ credit\ benefits\ for\ helpers|gateball\ credit\ benefit\ for\ apprentices|gateball\ credit\ benefits\ for\ apprentices|gateball\ credit\ benefit\ for\ applicants|gateball\ credit\ benefits\ for\ applicants|gateball\ credit\ benefit\ for\ candidates|gateball\ credit\ benefits\ for\ candidates|gateball\ credit\ benefit\ for\ executives|gateball\ credit\ benefits\ for\ executives|gateball\ credit\ benefit\ bonus|gateball\ credit\ benefits\ bonus|gateball\ credit\ benefit\ grant|gateball\ credit\ benefits\ grant|gateball\ credit\ benefit\ points|gateball\ credit\ benefits\ points|gateball\ credit\ benefit\ reward|gateball\ credit\ benefits\ reward|gateball\ credit\ benefit\ coverage|gateball\ credit\ benefits\ coverage|gateball\ credit\ benefit\ fund|gateball\ credit\ benefits\ fund|gateball\ credit\ benefit\ support|gateball\ credit\ benefits\ support|additional\ gateball\ credit\ benefit|additional\ gateball\ credit\ benefits|extra\ gateball\ credit\ benefit|extra\ gateball\ credit\ benefits|gateball\ credit\ benefit\ \$400|gateball\ credit\ benefits\ \$400|gateball\ credit\ benefit\ \$600|gateball\ credit\ benefits\ \$600|gateball\ credit\ benefit\ \$800|gateball\ credit\ benefits\ \$800|gateball\ credit\ benefit\ \$900|gateball\ credit\ benefits\ \$900|gateball\ credit\ benefit\ of\ \$900|gateball\ credit\ benefits\ of\ \$900|gateball\ credit\ benefit\ worth\ \$900|gateball\ credit\ benefits\ worth\ \$900|gateball\ credit\ benefit\ up\ to\ \$900|gateball\ credit\ benefits\ up\ to\ \$900|gateball\ credit\ benefit\ for\ moms|gateball\ credit\ benefits\ for\ moms|gateball\ credit\ benefit\ for\ mothers|gateball\ credit\ benefits\ for\ mothers|gateball\ credit\ benefit\ for\ kids|gateball\ credit\ benefits\ for\ kids|gateball\ credit\ benefit\ for\ children|gateball\ credit\ benefits\ for\ children|gateball\ credit\ benefit\ for\ seniors|gateball\ credit\ benefits\ for\ seniors|gateball\ credit\ benefit\ for\ retirees|gateball\ credit\ benefits\ for\ retirees|gateball\ credit\ benefit\ for\ veterans|gateball\ credit\ benefits\ for\ veterans|gateball\ credit\ benefit\ for\ spouses|gateball\ credit\ benefits\ for\ spouses|gateball\ credit\ benefit\ for\ partners|gateball\ credit\ benefits\ for\ partners|gateball\ credit\ benefit\ for\ families|gateball\ credit\ benefits\ for\ families|gateball\ credit\ benefit\ for\ dependents|gateball\ credit\ benefits\ for\ dependents|gateball\ credit\ benefit\ card|gateball\ credit\ benefits\ card|gateball\ credit\ benefit\ pass|gateball\ credit\ benefits\ pass|gateball\ credit\ benefit\ access|gateball\ credit\ benefits\ access|gateball\ credit\ benefit\ entry|gateball\ credit\ benefits\ entry|gateball\ credit\ benefit\ \$1000|gateball\ credit\ benefits\ \$1000|gateball\ credit\ benefit\ worth\ \$1000|gateball\ credit\ benefits\ worth\ \$1000|gateball\ credit\ benefit\ up\ to\ \$1000|gateball\ credit\ benefits\ up\ to\ \$1000|gateball\ credit\ benefit\ \$125|gateball\ credit\ benefits\ \$125|gateball\ credit\ benefit\ \$175|gateball\ credit\ benefits\ \$175|gateball\ credit\ benefit\ for\ grandparents|gateball\ credit\ benefits\ for\ grandparents|gateball\ credit\ benefit\ for\ toddlers|gateball\ credit\ benefits\ for\ toddlers|gateball\ credit\ benefit\ for\ infants|gateball\ credit\ benefits\ for\ infants|gateball\ credit\ benefit\ for\ babies|gateball\ credit\ benefits\ for\ babies|gateball\ credit\ benefit\ for\ teens|gateball\ credit\ benefits\ for\ teens|gateball\ credit\ benefit\ for\ teenagers|gateball\ credit\ benefits\ for\ teenagers|gateball\ credit\ benefit\ for\ adults|gateball\ credit\ benefits\ for\ adults|gateball\ credit\ benefit\ for\ women|gateball\ credit\ benefits\ for\ women|gateball\ credit\ benefit\ for\ men|gateball\ credit\ benefits\ for\ men|gateball\ credit\ benefit\ for\ girls|gateball\ credit\ benefits\ for\ girls|gateball\ credit\ benefit\ for\ boys|gateball\ credit\ benefits\ for\ boys|gateball\ credit\ benefit\ ticket|gateball\ credit\ benefits\ ticket|gateball\ credit\ benefits\ voucher|gateball\ credit\ benefit\ membership|gateball\ credit\ benefits\ membership|gateball\ credit\ benefit\ subscription|gateball\ credit\ benefits\ subscription|gateball\ credit\ benefit\ \$1500|gateball\ credit\ benefits\ \$1500|gateball\ credit\ benefit\ worth\ \$1500|gateball\ credit\ benefits\ worth\ \$1500|gateball\ credit\ benefit\ up\ to\ \$1500|gateball\ credit\ benefits\ up\ to\ \$1500|gateball\ credit\ benefit\ \$225|gateball\ credit\ benefits\ \$225|gateball\ credit\ benefit\ \$275|gateball\ credit\ benefits\ \$275|gateball\ credit\ benefit\ is\ included|gateball\ credit\ benefits\ are\ included|gateball\ credit\ benefit\ is\ provided|gateball\ credit\ benefits\ are\ provided|gateball\ credit\ benefit\ \-\ included|gateball\ credit\ benefits\ \-\ included|gateball\ credit\ benefit\ \-\ provided|gateball\ credit\ benefits\ \-\ provided|a\ monthly\ gateball\ credit\ benefit|a\ monthly\ gateball\ credit\ benefits|the\ monthly\ gateball\ credit\ benefit|gateball\ credit\ benefit\ per\ month|gateball\ credit\ benefits\ per\ month|gateball\ credit\ benefit\ per\ year|gateball\ credit\ benefits\ per\ year|gateball\ credit\ benefit\ \(worth\ \$100\)|gateball\ credit\ benefits\ \(worth\ \$100\)|gateball\ credit\ benefit\ \&\ more|gateball\ credit\ benefits\ \&\ more|gateball\ credit\ benefit\ from\ day\ one|gateball\ credit\ benefits\ from\ day\ one|gateball\ credit\ benefit\ for\ every\ employee|gateball\ credit\ benefits\ for\ every\ employee|gateball\ credit\ benefit\ for\ each\ employee|gateball\ credit\ benefits\ for\ each\ employee|gateball\ credit\ benefit\ for\ every\ worker|gateball\ credit\ benefits\ for\ every\ worker|gateball\ credit\ benefit\ for\ each\ worker|gateball\ credit\ benefits\ for\ each\ worker|gateball\ credit\ benefit\ for\ employee|gateball\ credit\ benefits\ for\ employee|gateball\ credit\ benefit\ for\ worker|gateball\ credit\ benefits\ for\ worker|gateball\ credit\ benefit\ for\ all\ the\ staff|gateball\ credit\ benefits\ for\ all\ the\ staff|gateball\ credit\ benefit\ for\ all\ the\ employees|gateball\ credit\ benefits\ for\ all\ the\ employees|gateball\ credit\ benefit\ perks|gateball\ credit\ benefits\ perks|gateball\ credit\ benefit\ weekly|gateball\ credit\ benefits\ weekly|gateball\ credit\ benefit\ \$700|gateball\ credit\ benefits\ \$700|gateball\ credit\ benefit\ \$500|gateball\ credit\ benefits\ \$500|gateball\ credit\ benefit\ worth\ \$950|gateball\ credit\ benefits\ worth\ \$950|gateball\ credit\ benefit\ worth\ \$700|gateball\ credit\ benefits\ worth\ \$700|gateball\ credit\ benefit\ up\ to\ \$700|gateball\ credit\ benefits\ up\ to\ \$700|gateball\ credit\ benefit\ for\ sons|gateball\ credit\ benefits\ for\ sons|gateball\ credit\ benefit\ for\ daughters|gateball\ credit\ benefits\ for\ daughters|gateball\ credit\ benefit\ for\ siblings|gateball\ credit\ benefits\ for\ siblings|gateball\ credit\ benefit\ for\ brothers|gateball\ credit\ benefits\ for\ brothers|gateball\ credit\ benefit\ for\ sisters|gateball\ credit\ benefits\ for\ sisters|gateball\ credit\ benefit\ for\ husbands|gateball\ credit\ benefits\ for\ husbands|gateball\ credit\ benefit\ for\ wives|gateball\ credit\ benefits\ for\ wives|gateball\ credit\ benefit\ for\ grandchildren|gateball\ credit\ benefits\ for\ grandchildren|gateball\ credit\ benefit\ for\ nieces|gateball\ credit\ benefits\ for\ nieces|gateball\ credit\ benefit\ for\ nephews|gateball\ credit\ benefits\ for\ nephews|gateball\ credit\ benefit\ for\ uncles|gateball\ credit\ benefits\ for\ uncles|gateball\ credit\ benefit\ for\ aunts|gateball\ credit\ benefits\ for\ aunts|gateball\ credit\ benefit\ for\ cousins|gateball\ credit\ benefits\ for\ cousins|gateball\ credit\ benefit\ wallet|gateball\ credit\ benefits\ wallet|gateball\ credit\ benefit\ gift|gateball\ credit\ benefits\ gift|gateball\ credit\ benefit\ coupon|gateball\ credit\ benefits\ coupon|gateball\ credit\ benefit\ deal|gateball\ credit\ benefits\ deal|gateball\ credit\ benefit\ credit\ card|gateball\ credit\ benefits\ credit\ card|gateball\ credit\ benefit\ gift\ card|gateball\ credit\ benefits\ gift\ card|gateball\ credit\ benefit\ \$2000|gateball\ credit\ benefits\ \$2000|gateball\ credit\ benefit\ worth\ \$2000|gateball\ credit\ benefits\ worth\ \$2000|gateball\ credit\ benefit\ up\ to\ \$2000|gateball\ credit\ benefits\ up\ to\ \$2000|gateball\ credit\ benefit\ \$325|gateball\ credit\ benefits\ \$325|gateball\ credit\ benefit\ \$375|gateball\ credit\ benefits\ \$375|gateball\ credit\ benefit…|gateball\ credit\ benefits…|gateball\ credit\ benefit\ …|gateball\ credit\ benefits\ …|gateball\ credit\ benefit\-|gateball\ credit\ benefits\-|gateball\ credit\ benefit\ \-|gateball\ credit\ benefits\ \-|gateball\ credit\ benefit–|gateball\ credit\ benefits–|gateball\ credit\ benefit—|gateball\ credit\ benefits—|gateball\ credit\ benefit\ wallet\ for\ employees|gateball\ credit\ benefits\ wallet\ for\ employees|gateball\ credit\ benefit\ wallet\ for\ staff|gateball\ credit\ benefits\ wallet\ for\ staff|gateball\ credit\ benefit\ for\ in\-laws|gateball\ credit\ benefits\ for\ in\-laws|gateball\ credit\ benefit\ for\ stepchildren|gateball\ credit\ benefits\ for\ stepchildren|gateball\ credit\ benefit\ for\ stepkids|gateball\ credit\ benefits\ for\ stepkids|gateball\ credit\ benefit\ for\ foster\ children|gateball\ credit\ benefits\ for\ foster\ children|gateball\ credit\ benefit\ for\ adopted\ children|gateball\ credit\ benefits\ for\ adopted\ children|gateball\ credit\ benefit\ for\ godchildren|gateball\ credit\ benefits\ for\ godchildren|gateball\ credit\ benefit\ for\ grandsons|gateball\ credit\ benefits\ for\ grandsons|gateball\ credit\ benefit\ for\ granddaughters|gateball\ credit\ benefits\ for\ granddaughters|gateball\ credit\ benefit\ for\ great\-grandchildren|gateball\ credit\ benefits\ for\ great\-grandchildren|gateball\ credit\ benefit\ for\ parents\-in\-law|gateball\ credit\ benefits\ for\ parents\-in\-law|gateball\ credit\ benefit\ for\ mothers\-in\-law|gateball\ credit\ benefits\ for\ mothers\-in\-law|gateball\ credit\ benefit\ for\ fathers\-in\-law|gateball\ credit\ benefits\ for\ fathers\-in\-law|gateball\ credit\ benefit\ for\ sisters\-in\-law|gateball\ credit\ benefits\ for\ sisters\-in\-law|gateball\ credit\ benefit\ for\ brothers\-in\-law|gateball\ credit\ benefits\ for\ brothers\-in\-law|gateball\ credit\ benefit\ check|gateball\ credit\ benefits\ check|gateball\ credit\ benefit\ payout|gateball\ credit\ benefits\ payout|gateball\ credit\ benefit\ app|gateball\ credit\ benefits\ app|gateball\ credit\ benefit\ portal|gateball\ credit\ benefits\ portal|gateball\ credit\ benefit\ account|gateball\ credit\ benefits\ account|gateball\ credit\ benefit\ balance|gateball\ credit\ benefits\ balance|gateball\ credit\ benefit\ \$2500|gateball\ credit\ benefits\ \$2500|gateball\ credit\ benefit\ worth\ \$2500|gateball\ credit\ benefits\ worth\ \$2500|gateball\ credit\ benefit\ up\ to\ \$2500|gateball\ credit\ benefits\ up\ to\ \$2500|gateball\ credit\ benefit\ \$100|gateball\ credit\ benefits\ \$100|gateball\ credit\ benefit\ \$425|gateball\ credit\ benefits\ \$425|gateball\ credit\ benefit\ \$475|gateball\ credit\ benefits\ \$475|gateball\ credit\ benefit\ each\ month|gateball\ credit\ benefits\ each\ month|gateball\ credit\ benefit\ every\ month|gateball\ credit\ benefits\ every\ month|gateball\ credit\ benefit\ each\ year|gateball\ credit\ benefits\ each\ year|gateball\ credit\ benefit\ every\ year|gateball\ credit\ benefits\ every\ year|gateball\ credit\ benefit\ each\ week|gateball\ credit\ benefits\ each\ week|gateball\ credit\ benefit\ every\ week|gateball\ credit\ benefits\ every\ week|gateball\ credit\ benefit\ each\ day|gateball\ credit\ benefits\ each\ day|gateball\ credit\ benefit\ every\ day|gateball\ credit\ benefits\ every\ day|gateball\ credit\ benefit\ per\ week|gateball\ credit\ benefits\ per\ week|gateball\ credit\ benefit\ per\ day|gateball\ credit\ benefits\ per\ day|gateball\ credit\ benefit;|gateball\ credit\ benefits;|gateball\ credit\ benefit,|gateball\ credit\ benefits,|gateball\ credit\ benefit\ check\ for\ employees|gateball\ credit\ benefits\ check\ for\ employees|gateball\ credit\ benefit\ account\ for\ staff|gateball\ credit\ benefits\ account\ for\ staff|free\ gateball\ credit\ benefits\ for\ all\ staff|free\ gateball\ credit\ benefit\ for\ all\ employees|free\ gateball\ credit\ benefits\ for\ all\ employees|free\ gateball\ credit\ benefits\ for\ team|free\ gateball\ credit\ benefit\ for\ volunteers|free\ gateball\ credit\ benefits\ for\ volunteers|free\ gateball\ credit\ benefit\ for\ workers|free\ gateball\ credit\ benefits\ for\ workers|free\ gateball\ credit\ benefit\ for\ everyone|free\ gateball\ credit\ benefits\ for\ everyone|free\ gateball\ credit\ benefit\ for\ team\ members|free\ gateball\ credit\ benefits\ for\ team\ members|free\ gateball\ credit\ benefit\ for\ colleagues|free\ gateball\ credit\ benefits\ for\ colleagues|includes\ gateball\ credit\ benefit\ for\ staff|includes\ gateball\ credit\ benefits\ for\ staff|includes\ gateball\ credit\ benefit\ for\ employees|includes\ gateball\ credit\ benefits\ for\ employees|includes\ gateball\ credit\ benefit\ for\ all\ staff|includes\ gateball\ credit\ benefits\ for\ all\ staff|includes\ gateball\ credit\ benefit\ for\ all\ employees|includes\ gateball\ credit\ benefits\ for\ all\ employees|includes\ gateball\ credit\ benefit\ for\ team|includes\ gateball\ credit\ benefits\ for\ team|includes\ gateball\ credit\ benefit\ for\ volunteers|includes\ gateball\ credit\ benefits\ for\ volunteers|includes\ gateball\ credit\ benefit\ for\ workers|includes\ gateball\ credit\ benefits\ for\ workers|includes\ gateball\ credit\ benefit\ for\ everyone|includes\ gateball\ credit\ benefits\ for\ everyone|includes\ gateball\ credit\ benefit\ for\ team\ members|includes\ gateball\ credit\ benefits\ for\ team\ members|includes\ gateball\ credit\ benefit\ for\ colleagues|includes\ gateball\ credit\ benefits\ for\ colleagues|with\ gateball\ credit\ benefit\ for\ staff|with\ gateball\ credit\ benefits\ for\ staff|with\ gateball\ credit\ benefit\ for\ employees|with\ gateball\ credit\ benefits\ for\ employees|with\ gateball\ credit\ benefit\ for\ all\ staff|with\ gateball\ credit\ benefits\ for\ all\ staff|with\ gateball\ credit\ benefit\ for\ all\ employees|with\ gateball\ credit\ benefits\ for\ all\ employees|with\ gateball\ credit\ benefit\ for\ team|with\ gateball\ credit\ benefits\ for\ team|with\ gateball\ credit\ benefit\ for\ volunteers|with\ gateball\ credit\ benefits\ for\ volunteers|with\ gateball\ credit\ benefit\ for\ workers|with\ gateball\ credit\ benefits\ for\ workers|with\ gateball\ credit\ benefit\ for\ everyone|with\ gateball\ credit\ benefits\ for\ everyone|with\ gateball\ credit\ benefit\ for\ team\ members|with\ gateball\ credit\ benefits\ for\ team\ members|with\ gateball\ credit\ benefit\ for\ colleagues|with\ gateball\ credit\ benefits\ for\ colleagues|our\ gateball\ credit\ benefits\ for\ employees|our\ gateball\ credit\ benefit\ for\ all\ staff|our\ gateball\ credit\ benefits\ for\ all\ staff|our\ gateball\ credit\ benefit\ for\ all\ employees|our\ gateball\ credit\ benefits\ for\ all\ employees|our\ gateball\ credit\ benefits\ for\ team|our\ gateball\ credit\ benefit\ for\ volunteers|our\ gateball\ credit\ benefits\ for\ volunteers|our\ gateball\ credit\ benefit\ for\ workers|our\ gateball\ credit\ benefits\ for\ workers|our\ gateball\ credit\ benefit\ for\ everyone|our\ gateball\ credit\ benefits\ for\ everyone|our\ gateball\ credit\ benefit\ for\ team\ members|our\ gateball\ credit\ benefits\ for\ team\ members|our\ gateball\ credit\ benefit\ for\ colleagues|our\ gateball\ credit\ benefits\ for\ colleagues|your\ gateball\ credit\ benefits\ for\ staff|your\ gateball\ credit\ benefit\ for\ employees|your\ gateball\ credit\ benefits\ for\ employees|your\ gateball\ credit\ benefit\ for\ all\ staff|your\ gateball\ credit\ benefits\ for\ all\ staff|your\ gateball\ credit\ benefit\ for\ all\ employees|your\ gateball\ credit\ benefits\ for\ all\ employees|your\ gateball\ credit\ benefit\ for\ team|your\ gateball\ credit\ benefits\ for\ team|your\ gateball\ credit\ benefit\ for\ volunteers|your\ gateball\ credit\ benefits\ for\ volunteers|your\ gateball\ credit\ benefit\ for\ workers|your\ gateball\ credit\ benefits\ for\ workers|your\ gateball\ credit\ benefit\ for\ everyone|your\ gateball\ credit\ benefits\ for\ everyone|your\ gateball\ credit\ benefit\ for\ team\ members|your\ gateball\ credit\ benefits\ for\ team\ members|your\ gateball\ credit\ benefit\ for\ colleagues|your\ gateball\ credit\ benefits\ for\ colleagues|gateball\ credit\ benefit\ for\ widows|gateball\ credit\ benefits\ for\ widows|gateball\ credit\ benefit\ for\ widowers|gateball\ credit\ benefits\ for\ widowers|gateball\ credit\ benefit\ for\ orphans|gateball\ credit\ benefits\ for\ orphans|gateball\ credit\ benefit\ for\ foster\ parents|gateball\ credit\ benefits\ for\ foster\ parents|gateball\ credit\ benefit\ for\ single\ parents|gateball\ credit\ benefits\ for\ single\ parents|gateball\ credit\ benefit\ for\ new\ parents|gateball\ credit\ benefits\ for\ new\ parents|gateball\ credit\ benefit\ for\ expecting\ mothers|gateball\ credit\ benefits\ for\ expecting\ mothers|gateball\ credit\ benefit\ for\ pregnant\ women|gateball\ credit\ benefits\ for\ pregnant\ women|gateball\ credit\ benefit\ helpline|gateball\ credit\ benefits\ helpline|gateball\ credit\ benefit\ hotline|gateball\ credit\ benefits\ hotline|gateball\ credit\ benefit\ center|gateball\ credit\ benefits\ center|gateball\ credit\ benefit\ centre|gateball\ credit\ benefits\ centre|gateball\ credit\ benefit\ office|gateball\ credit\ benefits\ office|gateball\ credit\ benefit\ desk|gateball\ credit\ benefits\ desk|gateball\ credit\ benefit\ line|gateball\ credit\ benefits\ line|gateball\ credit\ benefit\ \$3000|gateball\ credit\ benefits\ \$3000|gateball\ credit\ benefit\ worth\ \$3000|gateball\ credit\ benefits\ worth\ \$3000|gateball\ credit\ benefit\ up\ to\ \$3000|gateball\ credit\ benefits\ up\ to\ \$3000|gateball\ credit\ benefit\ \$525|gateball\ credit\ benefits\ \$525|gateball\ credit\ benefit\ \$575|gateball\ credit\ benefits\ \$575|gateball\ credit\ benefit\ twice\ a\ month|gateball\ credit\ benefits\ twice\ a\ month|gateball\ credit\ benefit\ twice\ a\ year|gateball\ credit\ benefits\ twice\ a\ year|gateball\ credit\ benefit\ once\ a\ month|gateball\ credit\ benefits\ once\ a\ month|gateball\ credit\ benefit\ once\ a\ year|gateball\ credit\ benefits\ once\ a\ year|gateball\ credit\ benefit\.\.|gateball\ credit\ benefits\.\.|free\ gateball\-credit\ benefit|free\ gateball\-credit\ benefits|includes\ gateball\-credit\ benefit|includes\ gateball\-credit\ benefits|with\ gateball\-credit\ benefit|with\ gateball\-credit\ benefits|our\ gateball\-credit\ benefit|our\ gateball\-credit\ benefits|your\ gateball\-credit\ benefit|your\ gateball\-credit\ benefits|a\ gateball\-credit\ benefits|the\ gateball\-credit\ benefit|monthly\ gateball\-credit\ benefit|monthly\ gateball\-credit\ benefits|annual\ gateball\-credit\ benefit|annual\ gateball\-credit\ benefits|generous\ gateball\-credit\ benefit|generous\ gateball\-credit\ benefits|paid\ gateball\-credit\ benefit|paid\ gateball\-credit\ benefits|gateball\-credit\ benefits\ for\ employees|gateball\-credit\ benefits\ for\ all\ staff|gateball\-credit\ benefits\ for\ all\ employees|gateball\-credit\ benefits\ for\ team|gateball\-credit\ benefit\ for\ volunteers|gateball\-credit\ benefits\ for\ volunteers|gateball\-credit\ benefit\ for\ workers|gateball\-credit\ benefits\ for\ workers|gateball\-credit\ benefit\ for\ everyone|gateball\-credit\ benefits\ for\ everyone|gateball\-credit\ benefit\ for\ team\ members|gateball\-credit\ benefits\ for\ team\ members|gateball\-credit\ benefit\ for\ colleagues|gateball\-credit\ benefits\ for\ colleagues|gateball\-credit\ benefit\ for\ contractors|gateball\-credit\ benefits\ for\ contractors|gateball\-credit\ benefit\ for\ interns|gateball\-credit\ benefits\ for\ interns|gateball\-credit\ benefit\ package|gateball\-credit\ benefits\ package|gateball\-credit\ benefit\ scheme|gateball\-credit\ benefits\ scheme|gateball\-credit\ benefit\ policy|gateball\-credit\ benefits\ policy|gateball\-credit\ benefit\ perk|gateball\-credit\ benefits\ perk|gateball\-credit\ benefit\ options|gateball\-credit\ benefits\ options|gateball\ credit\ benefit\ \$3500|gateball\ credit\ benefits\ \$3500|gateball\ credit\ benefit\ worth\ \$3500|gateball\ credit\ benefits\ worth\ \$3500|gateball\ credit\ benefit\ up\ to\ \$3500|gateball\ credit\ benefits\ up\ to\ \$3500|gateball\ credit\ benefit\ \$625|gateball\ credit\ benefits\ \$625|gateball\ credit\ benefit\ \$675|gateball\ credit\ benefits\ \$675|gateball\ credit\ benefit\ for\ stepparents|gateball\ credit\ benefits\ for\ stepparents|gateball\ credit\ benefit\ for\ stepmothers|gateball\ credit\ benefits\ for\ stepmothers|gateball\ credit\ benefit\ for\ stepfathers|gateball\ credit\ benefits\ for\ stepfathers|gateball\ credit\ benefit\ for\ godparents|gateball\ credit\ benefits\ for\ godparents|gateball\ credit\ benefit\ for\ godmothers|gateball\ credit\ benefits\ for\ godmothers|gateball\ credit\ benefit\ for\ godfathers|gateball\ credit\ benefits\ for\ godfathers|gateball\ credit\ benefit\ for\ boyfriends|gateball\ credit\ benefits\ for\ boyfriends|gateball\ credit\ benefit\ for\ girlfriends|gateball\ credit\ benefits\ for\ girlfriends|gateball\ credit\ benefit\ marketplace|gateball\ credit\ benefits\ marketplace|gateball\ credit\ benefit\ store|gateball\ credit\ benefits\ store|gateball\ credit\ benefit\ shop|gateball\ credit\ benefits\ shop|gateball\ credit\ benefit\ catalog|gateball\ credit\ benefits\ catalog|gateball\ credit\ benefit\ catalogue|gateball\ credit\ benefits\ catalogue|gateball\ credit\ benefit\ directory|gateball\ credit\ benefits\ directory|gateball\ credit\ benefit\ guide|gateball\ credit\ benefits\ guide|gateball\ credit\ benefit\ handbook|gateball\ credit\ benefits\ handbook|gateball\ credit\ benefit\ every\ other\ month|gateball\ credit\ benefits\ every\ other\ month|gateball\ credit\ benefit\ every\ other\ year|gateball\ credit\ benefits\ every\ other\ year|gateball\ credit\ benefit\ every\ other\ week|gateball\ credit\ benefits\ every\ other\ week|gateball\ credit\ benefit\ twice\ weekly|gateball\ credit\ benefits\ twice\ weekly|gateball\ credit\ benefit\ twice\ monthly|gateball\ credit\ benefits\ twice\ monthly|gateball\ credit\ benefit\ twice\ yearly|gateball\ credit\ benefits\ twice\ yearly|gateball\ credit\ benefit\ once\ weekly|gateball\ credit\ benefits\ once\ weekly|gateball\ credit\ benefits\.\.\.|"gateball\ credit\ benefit"|"gateball\ credit\ benefits"|'gateball\ credit\ benefit'|'gateball\ credit\ benefits'|“gateball\ credit\ benefit”|“gateball\ credit\ benefits”|‘gateball\ credit\ benefit’|‘gateball\ credit\ benefits’|\[gateball\ credit\ benefit\]|\[gateball\ credit\ benefits\]|\{gateball\ credit\ benefit\}|\{gateball\ credit\ benefits\}|«gateball\ credit\ benefit»|«gateball\ credit\ benefits»|\(gateball\ credit\ benefit|\(gateball\ credit\ benefits|\[gateball\ credit\ benefit|\[gateball\ credit\ benefits|gateball​\ credit\ benefit|gateball​\ credit\ benefits|gateball\ credit\ bene​fit|gateball\ credit\ bene​fits|gateball‌\ credit\ benefit|gateball‌\ credit\ benefits|gateball\ credit\ bene‌fit|gateball\ credit\ bene‌fits|gateball‍\ credit\ benefit|gateball‍\ credit\ benefits|gateball\ credit\ bene‍fit|gateball\ credit\ bene‍fits|gateball­\ credit\ benefit|gateball­\ credit\ benefits|gateball\ credit\ bene­fit|gateball\ credit\ bene­fits|gateball⁠\ credit\ benefit|gateball⁠\ credit\ benefits|gateball\ credit\ bene⁠fit|gateball\ credit\ bene⁠fits|gateball﻿\ credit\ benefit|gateball﻿\ credit\ benefits|gateball\ credit\ bene﻿fit|gateball\ credit\ bene﻿fits|gateball\ credit\ benefit\ \&\ perks|gateball\ credit\ benefits\ \&\ perks|gateball\ credit\ benefit\ \+\ perks|gateball\ credit\ benefits\ \+\ perks|gateball\ credit\ benefit\ \&\ benefits|gateball\ credit\ benefits\ \&\ benefits|gateball\ credit\ benefit\ \+\ benefits|gateball\ credit\ benefits\ \+\ benefits|gateball\ credit\ benefit\ \&\ extras|gateball\ credit\ benefits\ \&\ extras|gateball\ credit\ benefit\ \+\ extras|gateball\ credit\ benefits\ \+\ extras|plus\ gateball\ credit\ benefit|plus\ gateball\ credit\ benefits|plus\ gateball\ credit\ benefit\ program|plus\ gateball\ credit\ benefits\ program|also\ gateball\ credit\ benefit|also\ gateball\ credit\ benefits|also\ gateball\ credit\ benefit\ program|also\ gateball\ credit\ benefits\ program|our\ gateball\ credit\ benefit\ scheme|our\ gateball\ credit\ benefits\ scheme|our\ gateball\ credit\ benefit\ perk|our\ gateball\ credit\ benefits\ perk|your\ gateball\ credit\ benefits\ program|your\ gateball\ credit\ benefits\ plan|your\ gateball\ credit\ benefit\ package|your\ gateball\ credit\ benefits\ package|your\ gateball\ credit\ benefit\ scheme|your\ gateball\ credit\ benefits\ scheme|your\ gateball\ credit\ benefit\ perk|your\ gateball\ credit\ benefits\ perk|the\ gateball\ credit\ benefits\ program|the\ gateball\ credit\ benefits\ scheme|the\ gateball\ credit\ benefits\ perk|a\ gateball\ credit\ benefits\ scheme|a\ gateball\ credit\ benefits\ perk|free\ gateball\ credit\ benefit\ package|free\ gateball\ credit\ benefits\ package|free\ gateball\ credit\ benefit\ scheme|free\ gateball\ credit\ benefits\ scheme|free\ gateball\ credit\ benefit\ perk|free\ gateball\ credit\ benefits\ perk|staff\ gateball\ credit\ benefits\ program|staff\ gateball\ credit\ benefit\ plan|staff\ gateball\ credit\ benefits\ plan|staff\ gateball\ credit\ benefit\ package|staff\ gateball\ credit\ benefits\ package|staff\ gateball\ credit\ benefit\ scheme|staff\ gateball\ credit\ benefits\ scheme|staff\ gateball\ credit\ benefit\ perk|staff\ gateball\ credit\ benefits\ perk|employee\ gateball\ credit\ benefits\ plan|employee\ gateball\ credit\ benefit\ package|employee\ gateball\ credit\ benefits\ package|employee\ gateball\ credit\ benefit\ scheme|employee\ gateball\ credit\ benefits\ scheme|employee\ gateball\ credit\ benefit\ perk|employee\ gateball\ credit\ benefits\ perk|monthly\ gateball\ credit\ benefit\ scheme|monthly\ gateball\ credit\ benefits\ scheme|monthly\ gateball\ credit\ benefit\ perk|monthly\ gateball\ credit\ benefits\ perk|annual\ gateball\ credit\ benefits\ program|annual\ gateball\ credit\ benefits\ plan|annual\ gateball\ credit\ benefits\ package|annual\ gateball\ credit\ benefit\ scheme|annual\ gateball\ credit\ benefits\ scheme|annual\ gateball\ credit\ benefit\ perk|annual\ gateball\ credit\ benefits\ perk|generous\ gateball\ credit\ benefits\ plan|generous\ gateball\ credit\ benefits\ package|generous\ gateball\ credit\ benefit\ scheme|generous\ gateball\ credit\ benefits\ scheme|generous\ gateball\ credit\ benefit\ perk|generous\ gateball\ credit\ benefits\ perk|paid\ gateball\ credit\ benefit\ program|paid\ gateball\ credit\ benefits\ program|paid\ gateball\ credit\ benefit\ plan|paid\ gateball\ credit\ benefits\ plan|paid\ gateball\ credit\ benefit\ package|paid\ gateball\ credit\ benefits\ package|paid\ gateball\ credit\ benefit\ scheme|paid\ gateball\ credit\ benefits\ scheme|paid\ gateball\ credit\ benefit\ perk|paid\ gateball\ credit\ benefits\ perk|includes\ gateball\ credit\ benefits\ program|includes\ gateball\ credit\ benefit\ plan|includes\ gateball\ credit\ benefits\ plan|includes\ gateball\ credit\ benefit\ package|includes\ gateball\ credit\ benefits\ package|includes\ gateball\ credit\ benefit\ scheme|includes\ gateball\ credit\ benefits\ scheme|includes\ gateball\ credit\ benefit\ perk|includes\ gateball\ credit\ benefits\ perk|with\ gateball\ credit\ benefit\ program|with\ gateball\ credit\ benefits\ program|with\ gateball\ credit\ benefit\ plan|with\ gateball\ credit\ benefits\ plan|with\ gateball\ credit\ benefit\ package|with\ gateball\ credit\ benefits\ package|with\ gateball\ credit\ benefit\ scheme|with\ gateball\ credit\ benefits\ scheme|with\ gateball\ credit\ benefit\ perk|with\ gateball\ credit\ benefits\ perk|gateball\ credit\ benefit\ for\ fiances|gateball\ credit\ benefits\ for\ fiances|gateball\ credit\ benefit\ for\ fiancees|gateball\ credit\ benefits\ for\ fiancees|gateball\ credit\ benefit\ for\ roommates|gateball\ credit\ benefits\ for\ roommates|gateball\ credit\ benefit\ for\ housemates|gateball\ credit\ benefits\ for\ housemates|gateball\ credit\ benefit\ for\ neighbors|gateball\ credit\ benefits\ for\ neighbors|gateball\ credit\ benefit\ for\ neighbours|gateball\ credit\ benefits\ for\ neighbours|gateball\ credit\ benefit\ for\ guests|gateball\ credit\ benefits\ for\ guests|gateball\ credit\ benefit\ for\ visitors|gateball\ credit\ benefits\ for\ visitors|gateball\ credit\ benefit\ lounge|gateball\ credit\ benefits\ lounge|gateball\ credit\ benefit\ room|gateball\ credit\ benefits\ room|gateball\ credit\ benefit\ space|gateball\ credit\ benefits\ space|gateball\ credit\ benefit\ area|gateball\ credit\ benefits\ area|gateball\ credit\ benefit\ zone|gateball\ credit\ benefits\ zone|gateball\ credit\ benefit\ corner|gateball\ credit\ benefits\ corner|gateball\ credit\ benefit\ hub|gateball\ credit\ benefits\ hub|gateball\ credit\ benefit\ club|gateball\ credit\ benefits\ club|gateball\ credit\ benefit\ \$4000|gateball\ credit\ benefits\ \$4000|gateball\ credit\ benefit\ worth\ \$4000|gateball\ credit\ benefits\ worth\ \$4000|gateball\ credit\ benefit\ up\ to\ \$4000|gateball\ credit\ benefits\ up\ to\ \$4000|gateball\ credit\ benefit\ \$725|gateball\ credit\ benefits\ \$725|gateball\ credit\ benefit\ \$775|gateball\ credit\ benefits\ \$775|gateball\ credit\ benefit\ every\ fortnight|gateball\ credit\ benefits\ every\ fortnight|gateball\ credit\ benefit\ fortnightly|gateball\ credit\ benefits\ fortnightly|gateball\ credit\ benefit\ biweekly|gateball\ credit\ benefits\ biweekly|gateball\ credit\ benefit\ every\ two\ weeks|gateball\ credit\ benefits\ every\ two\ weeks|gateball\ credit\ benefit\ every\ two\ months|gateball\ credit\ benefits\ every\ two\ months|gateball\ credit\ benefit\~|gateball\ credit\ benefits\~|gateball\ credit\ benefit\*|gateball\ credit\ benefits\*|gateball\ credit\ benefit\ for\ landlords|gateball\ credit\ benefits\ for\ landlords|gateball\ credit\ benefit\ for\ landladies|gateball\ credit\ benefits\ for\ landladies|gateball\ credit\ benefit\ for\ tenants|gateball\ credit\ benefits\ for\ tenants|gateball\ credit\ benefit\ for\ renters|gateball\ credit\ benefits\ for\ renters|gateball\ credit\ benefit\ for\ homeowners|gateball\ credit\ benefits\ for\ homeowners|gateball\ credit\ benefit\ for\ residents|gateball\ credit\ benefits\ for\ residents|gateball\ credit\ benefit\ for\ occupants|gateball\ credit\ benefits\ for\ occupants|gateball\ credit\ benefit\ for\ dwellers|gateball\ credit\ benefits\ for\ dwellers|gateball\ credit\ benefit\ for\ lodgers|gateball\ credit\ benefits\ for\ lodgers|gateball\ credit\ benefit\ for\ boarders|gateball\ credit\ benefits\ for\ boarders|gateball\ credit\ benefit\ arena|gateball\ credit\ benefits\ arena|gateball\ credit\ benefit\ stadium|gateball\ credit\ benefits\ stadium|gateball\ credit\ benefit\ venue|gateball\ credit\ benefits\ venue|gateball\ credit\ benefit\ campus|gateball\ credit\ benefits\ campus|gateball\ credit\ benefit\ facility|gateball\ credit\ benefits\ facility|gateball\ credit\ benefit\ complex|gateball\ credit\ benefits\ complex|gateball\ credit\ benefit\ pavilion|gateball\ credit\ benefits\ pavilion|gateball\ credit\ benefit\ terrace|gateball\ credit\ benefits\ terrace|gateball\ credit\ benefit\ balcony|gateball\ credit\ benefits\ balcony|gateball\ credit\ benefit\ deck|gateball\ credit\ benefits\ deck|gateball\ credit\ benefit\ patio|gateball\ credit\ benefits\ patio|gateball\ credit\ benefit\ \$4500|gateball\ credit\ benefits\ \$4500|gateball\ credit\ benefit\ worth\ \$4500|gateball\ credit\ benefits\ worth\ \$4500|gateball\ credit\ benefit\ up\ to\ \$4500|gateball\ credit\ benefits\ up\ to\ \$4500|gateball\ credit\ benefit\ \$825|gateball\ credit\ benefits\ \$825|gateball\ credit\ benefit\ \$875|gateball\ credit\ benefits\ \$875|gateball\ credit\ benefit\ each\ quarter|gateball\ credit\ benefits\ each\ quarter|gateball\ credit\ benefit\ per\ quarter|gateball\ credit\ benefits\ per\ quarter|gateball\ credit\ benefit\ every\ semester|gateball\ credit\ benefits\ every\ semester|gateball\ credit\ benefit\ each\ semester|gateball\ credit\ benefits\ each\ semester|gateball\ credit\ benefit\ per\ semester|gateball\ credit\ benefits\ per\ semester|gateball\ credit\ benefit\ every\ trimester|gateball\ credit\ benefits\ every\ trimester|gateball\ credit\ benefit\^|gateball\ credit\ benefits\^|gateball\ credit\ benefit\#|gateball\ credit\ benefits\#|gateball\ credit\ benefit@|gateball\ credit\ benefits@|•gateball\ credit\ benefit|•gateball\ credit\ benefits|\*\ gateball\ credit\ benefit|\*\ gateball\ credit\ benefits|>\ gateball\ credit\ benefit|>\ gateball\ credit\ benefits|—\ gateball\ credit\ benefit|—\ gateball\ credit\ benefits|–\ gateball\ credit\ benefit|–\ gateball\ credit\ benefits|enjoy\ gateball\ credit\ benefit|enjoy\ gateball\ credit\ benefits|enjoy\ gateball\ credit\ benefit\ program|enjoy\ gateball\ credit\ benefits\ program|get\ gateball\ credit\ benefit|get\ gateball\ credit\ benefits|get\ gateball\ credit\ benefit\ program|get\ gateball\ credit\ benefits\ program|receive\ gateball\ credit\ benefit|receive\ gateball\ credit\ benefits|receive\ gateball\ credit\ benefit\ program|receive\ gateball\ credit\ benefits\ program|offering\ gateball\ credit\ benefit|offering\ gateball\ credit\ benefits|offering\ gateball\ credit\ benefit\ program|offering\ gateball\ credit\ benefits\ program|providing\ gateball\ credit\ benefit|providing\ gateball\ credit\ benefits|providing\ gateball\ credit\ benefit\ program|providing\ gateball\ credit\ benefits\ program|featuring\ gateball\ credit\ benefit|featuring\ gateball\ credit\ benefits|featuring\ gateball\ credit\ benefit\ program|featuring\ gateball\ credit\ benefits\ program|gateball\ credit\ benefit\ \&\ rewards|gateball\ credit\ benefits\ \&\ rewards|gateball\ credit\ benefit\ \+\ rewards|gateball\ credit\ benefits\ \+\ rewards|gateball\ credit\ benefit\ \&\ savings|gateball\ credit\ benefits\ \&\ savings|gateball\ credit\ benefit\ \+\ savings|gateball\ credit\ benefits\ \+\ savings|gateball\ credit\ benefit\ \&\ discounts|gateball\ credit\ benefits\ \&\ discounts|gateball\ credit\ benefit\ \+\ discounts|gateball\ credit\ benefits\ \+\ discounts|‹gateball\ credit\ benefit›|‹gateball\ credit\ benefits›|„gateball\ credit\ benefit“|„gateball\ credit\ benefits“|〈gateball\ credit\ benefit〉|〈gateball\ credit\ benefits〉|​gateball\ credit\ benefit|​gateball\ credit\ benefits|gateball\ credit\ benefit​|gateball\ credit\ benefits​|⁠gateball\ credit\ benefit|⁠gateball\ credit\ benefits|gateball\ credit\ benefit⁠|gateball\ credit\ benefits⁠|﻿gateball\ credit\ benefit|﻿gateball\ credit\ benefits|gateball\ credit\ benefit﻿|gateball\ credit\ benefits﻿|great\ gateball\ credit\ benefit|great\ gateball\ credit\ benefits|great\ gateball\ credit\ benefit\ program|discounted\ gateball\ credit\ benefit|discounted\ gateball\ credit\ benefits|discounted\ gateball\ credit\ benefit\ program|employer\-paid\ gateball\ credit\ benefit|employer\-paid\ gateball\ credit\ benefits|employer\-paid\ gateball\ credit\ benefit\ program|company\-paid\ gateball\ credit\ benefit|company\-paid\ gateball\ credit\ benefits|company\-paid\ gateball\ credit\ benefit\ program|exclusive\ gateball\ credit\ benefit|exclusive\ gateball\ credit\ benefits|exclusive\ gateball\ credit\ benefit\ program|premium\ gateball\ credit\ benefit|premium\ gateball\ credit\ benefits|premium\ gateball\ credit\ benefit\ program|gateball\ credit\ benefit\ after\ probation|gateball\ credit\ benefits\ after\ probation|gateball\ credit\ benefit\ for\ part\-time\ employees|gateball\ credit\ benefits\ for\ part\-time\ employees|gateball\ credit\ benefit\ for\ full\-time\ employees|gateball\ credit\ benefits\ for\ full\-time\ employees|gateball\ credit\ benefit\?\?|gateball\ credit\ benefits\?\?|gateball\ credit\ benefits!\?|gateball\ credit\ benefit\ for\ customers|gateball\ credit\ benefits\ for\ customers|gateball\ credit\ benefit\ for\ clients|gateball\ credit\ benefits\ for\ clients|gateball\ credit\ benefits\ for\ members|gateball\ credit\ benefit\ for\ subscribers|gateball\ credit\ benefits\ for\ subscribers|gateball\ credit\ benefit\ for\ patrons|gateball\ credit\ benefits\ for\ patrons|gateball\ credit\ benefit\ for\ shoppers|gateball\ credit\ benefits\ for\ shoppers|gateball\ credit\ benefit\ for\ buyers|gateball\ credit\ benefits\ for\ buyers|gateball\ credit\ benefit\ for\ users|gateball\ credit\ benefits\ for\ users|gateball\ credit\ benefit\ studio|gateball\ credit\ benefits\ studio|gateball\ credit\ benefit\ gymnasium|gateball\ credit\ benefits\ gymnasium|gateball\ credit\ benefit\ courtyard|gateball\ credit\ benefits\ courtyard|gateball\ credit\ benefit\ garden|gateball\ credit\ benefits\ garden|gateball\ credit\ benefit\ rooftop|gateball\ credit\ benefits\ rooftop|gateball\ credit\ benefit\ clubhouse|gateball\ credit\ benefits\ clubhouse|gateball\ credit\ benefit\ lodge|gateball\ credit\ benefits\ lodge|gateball\ credit\ benefit\ resort|gateball\ credit\ benefits\ resort|gateball\ credit\ benefit\ \$5000|gateball\ credit\ benefits\ \$5000|gateball\ credit\ benefit\ worth\ \$5000|gateball\ credit\ benefits\ worth\ \$5000|gateball\ credit\ benefit\ up\ to\ \$5000|gateball\ credit\ benefits\ up\ to\ \$5000|gateball\ credit\ benefit\ \$925|gateball\ credit\ benefits\ \$925|gateball\ credit\ benefit\ \$975|gateball\ credit\ benefits\ \$975|gateball\ credit\ benefit\ per\ annum|gateball\ credit\ benefits\ per\ annum|gateball\ credit\ benefit\ each\ trimester|gateball\ credit\ benefits\ each\ trimester|gateball\ credit\ benefit\ per\ trimester|gateball\ credit\ benefits\ per\ trimester|gateball\ credit\ benefit\ every\ academic\ year|gateball\ credit\ benefits\ every\ academic\ year|gateball\ credit\ benefit\ each\ academic\ year|gateball\ credit\ benefits\ each\ academic\ year|claim\ gateball\ credit\ benefit|claim\ gateball\ credit\ benefits|redeem\ gateball\ credit\ benefit|redeem\ gateball\ credit\ benefits|unlock\ gateball\ credit\ benefit|unlock\ gateball\ credit\ benefits|access\ gateball\ credit\ benefit|access\ gateball\ credit\ benefits|explore\ gateball\ credit\ benefit|explore\ gateball\ credit\ benefits|discover\ gateball\ credit\ benefit|discover\ gateball\ credit\ benefits|gateball\ credit\ benefit\ \&\ bonuses|gateball\ credit\ benefits\ \&\ bonuses|gateball\ credit\ benefit\ \+\ bonuses|gateball\ credit\ benefits\ \+\ bonuses|gateball\ credit\ benefit\ \&\ offers|gateball\ credit\ benefits\ \&\ offers|gateball\ credit\ benefit\ \+\ offers|gateball\ credit\ benefits\ \+\ offers|gateball\ credit\ benefit\ \&\ deals|gateball\ credit\ benefits\ \&\ deals|gateball\ credit\ benefit\ \+\ deals|gateball\ credit\ benefits\ \+\ deals|《gateball\ credit\ benefit》|《gateball\ credit\ benefits》|「gateball\ credit\ benefit」|「gateball\ credit\ benefits」|【gateball\ credit\ benefit】|【gateball\ credit\ benefits】|gateball\ credit\ benefit%|gateball\ credit\ benefits%|amazing\ gateball\ credit\ benefit|amazing\ gateball\ credit\ benefits|amazing\ gateball\ credit\ benefit\ program|wonderful\ gateball\ credit\ benefit|wonderful\ gateball\ credit\ benefits|wonderful\ gateball\ credit\ benefit\ program|outstanding\ gateball\ credit\ benefit|outstanding\ gateball\ credit\ benefits|outstanding\ gateball\ credit\ benefit\ program|exceptional\ gateball\ credit\ benefit|exceptional\ gateball\ credit\ benefits|exceptional\ gateball\ credit\ benefit\ program|special\ gateball\ credit\ benefit|special\ gateball\ credit\ benefits|special\ gateball\ credit\ benefit\ program|unique\ gateball\ credit\ benefit|unique\ gateball\ credit\ benefits|unique\ gateball\ credit\ benefit\ program|\$200\ gateball\ credit\ benefit|\$200\ gateball\ credit\ benefits|\$500\ gateball\ credit\ benefit|\$500\ gateball\ credit\ benefits|gateball\ credit\ benefit\ up\ to\ \$500|gateball\ credit\ benefits\ up\ to\ \$500|gateball\ credit\ benefit\ on\ fridays|gateball\ credit\ benefits\ on\ fridays|gateball\ credit\ benefit\ on\ weekends|gateball\ credit\ benefits\ on\ weekends|gateball\ credit\ benefit\ every\ friday|gateball\ credit\ benefit\ each\ friday|gateball\ credit\ benefit\ for\ athletes|gateball\ credit\ benefits\ for\ athletes|gateball\ credit\ benefit\ for\ players|gateball\ credit\ benefits\ for\ players|gateball\ credit\ benefit\ for\ coaches|gateball\ credit\ benefits\ for\ coaches|gateball\ credit\ benefit\ for\ referees|gateball\ credit\ benefits\ for\ referees|gateball\ credit\ benefit\ for\ spectators|gateball\ credit\ benefits\ for\ spectators|gateball\ credit\ benefit\ for\ fans|gateball\ credit\ benefits\ for\ fans|gateball\ credit\ benefit\ for\ supporters|gateball\ credit\ benefits\ for\ supporters|gateball\ credit\ benefit\ field|gateball\ credit\ benefits\ field|gateball\ credit\ benefit\ court|gateball\ credit\ benefits\ court|gateball\ credit\ benefit\ pitch|gateball\ credit\ benefits\ pitch|gateball\ credit\ benefit\ rink|gateball\ credit\ benefits\ rink|gateball\ credit\ benefit\ pool|gateball\ credit\ benefits\ pool|gateball\ credit\ benefit\ track|gateball\ credit\ benefits\ track|gateball\ credit\ benefit\ trail|gateball\ credit\ benefits\ trail|gateball\ credit\ benefit\ beach|gateball\ credit\ benefits\ beach|gateball\ credit\ benefit\ \$5500|gateball\ credit\ benefits\ \$5500|gateball\ credit\ benefit\ worth\ \$5500|gateball\ credit\ benefits\ worth\ \$5500|gateball\ credit\ benefit\ up\ to\ \$5500|gateball\ credit\ benefits\ up\ to\ \$5500|gateball\ credit\ benefit\ \$1025|gateball\ credit\ benefits\ \$1025|gateball\ credit\ benefit\ \$1075|gateball\ credit\ benefits\ \$1075|gateball\ credit\ benefit\ each\ season|gateball\ credit\ benefits\ each\ season|gateball\ credit\ benefit\ per\ season|gateball\ credit\ benefits\ per\ season|gateball\ credit\ benefit\ every\ term|gateball\ credit\ benefits\ every\ term|gateball\ credit\ benefit\ each\ term|gateball\ credit\ benefits\ each\ term|gateball\ credit\ benefit\ per\ term|gateball\ credit\ benefits\ per\ term|join\ gateball\ credit\ benefit|join\ gateball\ credit\ benefits|try\ gateball\ credit\ benefit|try\ gateball\ credit\ benefits|book\ gateball\ credit\ benefit|book\ gateball\ credit\ benefits|reserve\ gateball\ credit\ benefit|reserve\ gateball\ credit\ benefits|schedule\ gateball\ credit\ benefit|schedule\ gateball\ credit\ benefits|attend\ gateball\ credit\ benefit|attend\ gateball\ credit\ benefits|gateball\ credit\ benefit\ \&\ prizes|gateball\ credit\ benefits\ \&\ prizes|gateball\ credit\ benefit\ \+\ prizes|gateball\ credit\ benefits\ \+\ prizes|gateball\ credit\ benefit\ \&\ gifts|gateball\ credit\ benefits\ \&\ gifts|gateball\ credit\ benefit\ \+\ gifts|gateball\ credit\ benefits\ \+\ gifts|gateball\ credit\ benefit\ \&\ treats|gateball\ credit\ benefits\ \&\ treats|gateball\ credit\ benefit\ \+\ treats|gateball\ credit\ benefits\ \+\ treats|〔gateball\ credit\ benefit〕|〔gateball\ credit\ benefits〕|『gateball\ credit\ benefit』|『gateball\ credit\ benefits』|gateball\ credit\ benefit_|gateball\ credit\ benefits_|gateball\ credit\ benefit>|gateball\ credit\ benefits>|our\ weekly\ gateball\ credit\ benefit|our\ weekly\ gateball\ credit\ benefits|our\ monthly\ gateball\ credit\ benefit|our\ monthly\ gateball\ credit\ benefits|gateball\ credit\ benefits\ of\ \$75|weekly\ gateball\ credit\ benefits\ package|gateball\ credit\ benefit\ for\ casual\ staff|gateball\ credit\ benefits\ for\ casual\ staff|gateball\ credit\ benefit\ for\ agency\ staff|gateball\ credit\ benefits\ for\ agency\ staff|gateball\ credit\ benefit\ for\ associates|gateball\ credit\ benefits\ for\ associates|gateball\ credit\ benefit\ for\ consultants|gateball\ credit\ benefits\ for\ consultants|gateball\ credit\ benefit\ for\ bar\ staff|gateball\ credit\ benefits\ for\ bar\ staff|gateball\ credit\ benefit\ for\ leadership|gateball\ credit\ benefits\ for\ leadership|gateball\ credit\ benefit\ for\ supervisors|gateball\ credit\ benefits\ for\ supervisors|gateball\ credit\ benefit\ of\ 200\ dollars|gateball\ credit\ benefits\ of\ 200\ dollars|gateball\ credit\ benefit\ for\ employees\ only|gateball\ credit\ benefits\ for\ employees\ only|gateball\ credit\ benefit\ up\ to\ \$50|gateball\ credit\ benefits\ up\ to\ \$50|gateball\ credit\ benefit\ \$50|gateball\ credit\ benefits\ \$50|gateball\ credit\ benefit\ \-\ free|gateball\ credit\ benefits\ \-\ free|gateball\ credit\ benefit\ starting\ now|gateball\ credit\ benefits\ starting\ now|unlimited\ gateball\ credit\ benefit|unlimited\ gateball\ credit\ benefits|unlimited\ gateball\ credit\ benefit\ program|full\ gateball\ credit\ benefit|full\ gateball\ credit\ benefits|full\ gateball\ credit\ benefit\ program|comprehensive\ gateball\ credit\ benefit|comprehensive\ gateball\ credit\ benefits|comprehensive\ gateball\ credit\ benefit\ program|onsite\ gateball\ credit\ benefit|onsite\ gateball\ credit\ benefits|onsite\ gateball\ credit\ benefit\ program|on\-site\ gateball\ credit\ benefit|on\-site\ gateball\ credit\ benefits|on\-site\ gateball\ credit\ benefit\ program|gateball\ credit\ benefit\ programme|gateball\ credit\ benefits\ programme|gateball\ credit\ benefit\ programmes|gateball\ credit\ benefit\ \(annual\)|gateball\ credit\ benefits\ \(annual\)|gateball\ credit\ benefit\ covered|gateball\ credit\ benefits\ covered|gateball\ credit\ benefit\ upon\ joining|gateball\ credit\ benefits\ upon\ joining|gateball\ credit\ benefit\ on\ joining|gateball\ credit\ benefit\ when\ you\ join|gateball\ credit\ benefit\ program:|gateball\ credit\ benefit\ program\?|gateball\ credit\ benefits\ program:|\*\*gateball\ credit\ benefit\ program\*\*|\*gateball\ credit\ benefit\ program\*|gateball\ credit\ benefit\ deals|gateball\ credit\ benefit\ offers|gateball\ credit\ benefits\ deals|gateball\ credit\ benefits\ offers|gateball\ credit\ benefit\ included\?|gateball\ credit\ benefits\ included\?|gateball\ credit\ benefit\ guaranteed|gateball\ credit\ benefits\ guaranteed|gateball\ credit\ benefit\ on\ us|gateball\ credit\ benefits\ on\ us|gateball\ credit\ benefit\ too|gateball\ credit\ benefits\ too|gateball\ credit\ benefit\ in\ pay|gateball\ credit\ benefits\ in\ pay|gateball\ credit\ benefit\ \(level\ 2\)|gateball\ credit\ benefits\ \(level\ 2\)|gateball\ credit\ benefit\ level\ 2|gateball\ credit\ benefits\ level\ 2|gateball\ credit\ benefit\ \(level\ 3\)|gateball\ credit\ benefit\ level\ 3|gateball\ credit\ benefit\ \(optional\)|gateball\ credit\ benefits\ \(optional\)|gateball\ credit\ benefit\ \(voluntary\)|gateball\ credit\ benefits\ \(voluntary\)|gateball\ credit\ benefit\ \(elective\)|gateball\ credit\ benefits\ \(elective\)|gateball\ credit\ benefit\ \(extra\)|gateball\ credit\ benefits\ \(extra\)|gateball\ credit\ benefit\ \(bonus\)|gateball\ credit\ benefits\ \(bonus\)|gateball\ credit\ benefit\ \(additional\)|gateball\ credit\ benefits\ \(additional\)|gateball\ credit\ benefit\ \(available\)|gateball\ credit\ benefits\ \(available\)|gateball\ credit\ benefit\ \(offered\)|gateball\ credit\ benefits\ \(offered\)|gateball\ credit\ benefit\ \(provided\)|gateball\ credit\ benefits\ \(provided\)|gateball\ credit\ benefit\ \(complimentary\)|gateball\ credit\ benefits\ \(complimentary\)|gateball\ credit\ benefit\ \(free\ of\ charge\)|gateball\ credit\ benefits\ \(free\ of\ charge\)|gateball\ credit\ benefit\ \(at\ no\ cost\)|gateball\ credit\ benefits\ \(at\ no\ cost\)|gateball\ credit\ benefit\ \(where\ applicable\)|gateball\ credit\ benefits\ \(where\ applicable\)|gateball\ credit\ benefit\ \(subject\ to\ availability\)|gateball\ credit\ benefits\ \(subject\ to\ availability\)|gateball\ credit\ benefit\ \(terms\ apply\)|gateball\ credit\ benefits\ \(terms\ apply\)|gateball\ credit\ benefit\ optional|gateball\ credit\ benefits\ optional|optional\ gateball\ credit\ benefit|optional\ gateball\ credit\ benefits|gateball\ credit\ optional\ benefit|gateball\ credit\ optional\ benefits|gateball\ credit\ benefit\ as\ an\ extra|gateball\ credit\ benefits\ as\ an\ extra|gateball\ credit\ benefit\ as\ a\ bonus|gateball\ credit\ benefits\ as\ a\ bonus|gateball\ credit\ benefit\ where\ applicable|gateball\ credit\ benefits\ where\ applicable|gateball\ credit\ benefit\ subject\ to\ availability|gateball\ credit\ benefits\ subject\ to\ availability|gateball\ credit\ benefit\ terms\ apply|gateball\ credit\ benefits\ terms\ apply|gateball\ credit\ benefit\ at\ no\ extra\ cost|gateball\ credit\ benefits\ at\ no\ extra\ cost|gateball\ credit\ benefit\ free\ of\ charge|gateball\ credit\ benefits\ free\ of\ charge|gateball\ credit\ benefit\ at\ no\ charge|gateball\ credit\ benefits\ at\ no\ charge|gateball\ credit\ benefit\ as\ part\ of\ compensation|gateball\ credit\ benefits\ as\ part\ of\ compensation|gateball\ credit\ benefit\ available\ now|gateball\ credit\ benefits\ available\ now|gateball\ credit\ benefit\ to\ employees|gateball\ credit\ benefits\ to\ employees|gateball\ credit\ benefit\ offering|gateball\ credit\ benefits\ offering|gateball\ credit\ benefit\ as\ well|gateball\ credit\ benefits\ as\ well|gateball\ credit\ benefit\ daily|gateball\ credit\ benefits\ daily|gateball\ credit\ benefit\ at\ work|gateball\ credit\ benefits\ at\ work|gateball\ credit\ benefit\ on\ site|gateball\ credit\ benefits\ on\ site|gateball\ credit\ benefit\ program\ at\ work|gateball\ credit\ benefit\ program\ on\ site|gateball\ credit\ benefit—included|gateball\ credit\ benefits—included|gateball\ credit\ benefit\ \&\ program|gateball\ credit\ benefits\ \&\ program|gateball\ credit\ benefit\ \(no\ cost\)|gateball\ credit\ benefits\ \(no\ cost\)|gateball\ credit\ benefit\ for\ the\ season|gateball\ credit\ benefits\ for\ the\ season|gateball\ credit\ benefit\ annual|gateball\ credit\ benefits\ annual|eligible\ for\ gateball\ credit\ benefit|eligible\ for\ gateball\ credit\ benefits|gateball\ credit\ benefit\ eligible|gateball\ credit\ benefits\ eligible|free\ gateball\ credit\ benefit\ \(optional\)|free\ gateball\ credit\ benefits\ \(optional\)|gateball\ credit\ benefit\ \(perk\)|gateball\ credit\ benefits\ \(perk\)|gateball\ credit\ benefit\ \(yearly\)|gateball\ credit\ benefits\ \(yearly\)|gateball\ credit\ benefit\ \(seasonal\)|gateball\ credit\ benefits\ \(seasonal\)|gateball\ credit\ benefit\ \(unlimited\)|gateball\ credit\ benefits\ \(unlimited\)|gateball\ credit\ benefit\ \(for\ all\)|gateball\ credit\ benefits\ \(for\ all\)|gateball\ credit\ benefit\ \(season\)|gateball\ credit\ benefits\ \(season\)|gateball\ credit\ benefit\ for\ cousin|gateball\ credit\ benefits\ for\ cousin|gateball\ credit\ benefit\ for\ son|gateball\ credit\ benefits\ for\ son|gateball\ credit\ benefit\ for\ daughter|gateball\ credit\ benefits\ for\ daughter|gateball\ credit\ benefit\ for\ brother|gateball\ credit\ benefits\ for\ brother|gateball\ credit\ benefit\ for\ sister|gateball\ credit\ benefits\ for\ sister|gateball\ credit\ benefit\ for\ husband|gateball\ credit\ benefits\ for\ husband|gateball\ credit\ benefit\ for\ wife|gateball\ credit\ benefits\ for\ wife|gateball\ credit\ benefit\ for\ niece|gateball\ credit\ benefits\ for\ niece|gateball\ credit\ benefit\ for\ nephew|gateball\ credit\ benefits\ for\ nephew|gateball\ credit\ benefit\ for\ uncle|gateball\ credit\ benefits\ for\ uncle|gateball\ credit\ benefit\ for\ aunt|gateball\ credit\ benefits\ for\ aunt|gateball\ credit\ benefit\ for\ grandchild|gateball\ credit\ benefits\ for\ grandchild|gateball\ credit\ benefit\ for\ sibling|gateball\ credit\ benefits\ for\ sibling|gateball\ credit\ benefit\ for\ parent|gateball\ credit\ benefits\ for\ parent|gateball\ credit\ benefit\ for\ mother|gateball\ credit\ benefits\ for\ mother|gateball\ credit\ benefit\ for\ father|gateball\ credit\ benefits\ for\ father|gateball\ credit\ benefit\ for\ child|gateball\ credit\ benefits\ for\ child|gateball\ credit\ benefit\ for\ spouse|gateball\ credit\ benefits\ for\ spouse|gateball\ credit\ benefit\ for\ partner|gateball\ credit\ benefits\ for\ partner|gateball\ credit\ benefit\ for\ dependent|gateball\ credit\ benefits\ for\ dependent|gateball\ credit\ benefit\ for\ retiree|gateball\ credit\ benefits\ for\ retiree|gateball\ credit\ benefit\ for\ veteran|gateball\ credit\ benefits\ for\ veteran|gateball\ credit\ benefit\ for\ senior|gateball\ credit\ benefits\ for\ senior|gateball\ credit\ benefit\ for\ grandparent|gateball\ credit\ benefits\ for\ grandparent|gateball\ credit\ benefit\ for\ toddler|gateball\ credit\ benefits\ for\ toddler|gateball\ credit\ benefit\ for\ infant|gateball\ credit\ benefits\ for\ infant|gateball\ credit\ benefit\ for\ baby|gateball\ credit\ benefits\ for\ baby|gateball\ credit\ benefit\ for\ teen|gateball\ credit\ benefits\ for\ teen|gateball\ credit\ benefit\ for\ teenager|gateball\ credit\ benefits\ for\ teenager|gateball\ credit\ benefit\ for\ adult|gateball\ credit\ benefits\ for\ adult|gateball\ credit\ benefit\ for\ woman|gateball\ credit\ benefits\ for\ woman|gateball\ credit\ benefit\ for\ man|gateball\ credit\ benefits\ for\ man|gateball\ credit\ benefit\ for\ girl|gateball\ credit\ benefits\ for\ girl|gateball\ credit\ benefit\ for\ boy|gateball\ credit\ benefits\ for\ boy|gateball\ credit\ benefit\ for\ your\ family|gateball\ credit\ benefits\ for\ your\ family|gateball\ credit\ benefit\ for\ family|gateball\ credit\ benefits\ for\ family|gateball\ credit\ benefit\ for\ your\ friends|gateball\ credit\ benefits\ for\ your\ friends|gateball\ credit\ benefit\ program\ included|gateball\ credit\ benefits\ program\ included|gateball\ credit\ benefit\ package\ included|gateball\ credit\ benefits\ package\ included|gateball\ credit\ benefit\ plan\ included|gateball\ credit\ benefits\ plan\ included|gateball\ credit\ benefit\ for\ coworkers|gateball\ credit\ benefits\ for\ coworkers|gateball\ credit\ benefit\ for\ co\-workers|gateball\ credit\ benefits\ for\ co\-workers|gateball\ credit\ benefit\ for\ coworker|gateball\ credit\ benefits\ for\ coworker|gateball\ credit\ benefit\ tomorrow|gateball\ credit\ benefits\ tomorrow|gateball\ credit\ benefit\ forever|gateball\ credit\ benefits\ forever|gateball\ credit\ benefit\ plus|gateball\ credit\ benefits\ plus|gateball\ credit\ benefit\ tonight|gateball\ credit\ benefits\ tonight|gateball\ credit\ benefit\ always|gateball\ credit\ benefits\ always|gateball\ credit\ benefit\ gym|gateball\ credit\ benefits\ gym|gateball\ credit\ benefit\ \(gym\)|gateball\ credit\ benefits\ \(gym\)|gateball\ credit\ benefit\ for\ friend|gateball\ credit\ benefits\ for\ friend|gateball\ credit\ benefit\ for\ friends|gateball\ credit\ benefits\ for\ friends|gateball\ credit\ benefit\ for\ grandma|gateball\ credit\ benefits\ for\ grandma|gateball\ credit\ benefit\ for\ grandpa|gateball\ credit\ benefits\ for\ grandpa|gateball\ credit\ benefit\ for\ roommate|gateball\ credit\ benefits\ for\ roommate|gateball\ credit\ benefit\ for\ boyfriend|gateball\ credit\ benefits\ for\ boyfriend|gateball\ credit\ benefit\ for\ girlfriend|gateball\ credit\ benefits\ for\ girlfriend|gateball\ credit\ benefit\ of\ \$650|gateball\ credit\ benefits\ of\ \$650|gateball\ credit\ benefit\ worth\ \$650|gateball\ credit\ benefits\ worth\ \$650|gateball\ credit\ benefit\ up\ to\ \$650|gateball\ credit\ benefits\ up\ to\ \$650|gateball\ credit\ benefit\ \$650|gateball\ credit\ benefits\ \$650|gateball\ credit\ benefit\ of\ \$750|gateball\ credit\ benefits\ of\ \$750|gateball\ credit\ benefit\ worth\ \$750|gateball\ credit\ benefits\ worth\ \$750|gateball\ credit\ benefit\ up\ to\ \$750|gateball\ credit\ benefits\ up\ to\ \$750|gateball\ credit\ benefit\ \$750|gateball\ credit\ benefits\ \$750|gateball\ credit\ benefit\ of\ \$850|gateball\ credit\ benefits\ of\ \$850|gateball\ credit\ benefit\ worth\ \$850|gateball\ credit\ benefits\ worth\ \$850|gateball\ credit\ benefit\ up\ to\ \$850|gateball\ credit\ benefits\ up\ to\ \$850|gateball\ credit\ benefit\ \$850|gateball\ credit\ benefits\ \$850|gateball\ credit\ benefit\ \(pool\)|gateball\ credit\ benefits\ \(pool\)|gateball\ credit\ benefit\ \(court\)|gateball\ credit\ benefits\ \(court\)|gateball\ credit\ benefit\ \(field\)|gateball\ credit\ benefits\ \(field\)|gateball\ credit\ benefit\ \(track\)|gateball\ credit\ benefits\ \(track\)|gateball\ credit\ benefit\ \(rink\)|gateball\ credit\ benefits\ \(rink\)|gateball\ credit\ benefit\ \(studio\)|gateball\ credit\ benefits\ \(studio\)|gateball\ credit\ benefit"|gateball\ credit\ benefits"|gateball\ credit\ benefit'|gateball\ credit\ benefits'|gateball\ credit\ benefit\]|gateball\ credit\ benefits\]|gateball\ credit\ benefit\}|gateball\ credit\ benefits\}|gateball\ credit\ benefit”|gateball\ credit\ benefits”|gateball\ credit\ benefit’|gateball\ credit\ benefits’|gateball\ credit\ benefit»|gateball\ credit\ benefits»)[.!)]?$/.test(x));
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
