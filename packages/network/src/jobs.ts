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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:galop\ ticket\ benefit|galop\ ticket\ benefit\ program|galop\ ticket\ provided\ benefit|galop\ ticket\ allowance\ benefit|galop\ ticket\ stipend\ benefit|galop\ ticket\ coverage\ benefit|galop\ ticket\ perk\ benefit\ program|galop\ ticket\ access\ benefit\ program|galop\ ticket\ benefit\ provided|employee\ galop\ ticket\ benefit|galop\ ticket\ benefit\ program\ provided|galop\ ticket\ benefits|galop\ ticket\ benefit\ included|galop\ ticket\ benefit\ package|includes\ galop\ ticket\ benefit|free\ galop\ ticket\ benefit|galop\ ticket\ benefit\-program|galop\-ticket\ benefit\-program|galop\ ticket\ benefit\ plan|galop\ ticket\ benefit\ offered|galop\ ticket\ benefits\ program|galop\ ticket\-benefit|galop\-ticket\ benefit|galop\-ticket\-benefit|galop\ ticket\-benefit\ program|galop\ ticket\ benefits\ package|employee\ galop\ ticket\ benefits|galop\ ticket\ benefits\ included|galop\-ticket\ benefits|galop\ ticket\ benefits\ plan|galop\ ticket\ benefits\ offered|includes\ galop\ ticket\ benefits|free\ galop\ ticket\ benefits|a\ galop\ ticket\ benefit|the\ galop\ ticket\ benefit|\(galop\ ticket\ benefit\)|galop\ ticket\ benefit\?|galop\ ticket\ benefit:|galop\ ticket\ benefits\ program\ provided|galop–ticket\ benefit|a\ galop\ ticket\ benefits|the\ galop\ ticket\ benefits|free\ galop\ ticket\ benefits\ program|includes\ galop\ ticket\ benefit\ program|free\ galop\ ticket\ benefit\ program|galop\ ticket\ benefit\ available|galop\ ticket\ benefits\ available|employee\ galop\ ticket\ benefits\ program|our\ galop\ ticket\ benefit|with\ galop\ ticket\ benefit|galop\ ticket–benefit|galop\ ticket\ benefit\ for\ employees|galop\ ticket\ benefits\ for\ employees|galop\ ticket\ benefit\ for\ all\ employees|galop\ ticket\ benefits\ for\ all\ employees|galop\ ticket\ benefit\ for\ staff|galop\ ticket\ benefits\ for\ staff|galop\ ticket\ benefit\ for\ all\ staff|galop\ ticket\ benefits\ for\ all\ staff|galop—ticket\ benefit|galop\ ticket—benefit|galop—ticket\ benefits|galop\ ticket—benefits|galop–ticket\ benefits|galop\ ticket–benefits|galop\ ticket\-benefits|galop\-ticket\-benefits|galop\ ticket\-benefits\ program|galop\-ticket\ benefits\ program|galop\-ticket\ benefit\ program|galop\-ticket\ benefit\ plan|galop\-ticket\ benefits\ plan|galop\ ticket\ benefit\ programs|galop\ ticket\ benefits\ programs|galop\ ticket\ benefits\-program|galop–ticket\ benefit\ program|galop—ticket\ benefit\ program|a\ galop\ ticket\ benefit\ program|the\ galop\ ticket\ benefit\ program|a\ galop\ ticket\ benefits\ program|galop–ticket–benefit|galop–ticket–benefits|galop—ticket—benefit|galop\ ticket\ benefit\ for\ team|galop\ ticket\ benefits\ for\ team|galop\ ticket\ benefit\ for\ the\ team|galop\ ticket\ benefits\ for\ the\ team|including\ galop\ ticket\ benefit|including\ galop\ ticket\ benefits|includes\ a\ galop\ ticket\ benefit|includes\ the\ galop\ ticket\ benefit|including\ a\ galop\ ticket\ benefit|including\ the\ galop\ ticket\ benefit|your\ galop\ ticket\ benefit|galop\ ticket\ benefit\ packages|galop\ ticket\ benefit\ plans|galop\ ticket\ benefits\ packages|galop\ ticket\ benefits\ plans|galop\ ticket\ benefit\ for\ everyone|galop\ ticket\ benefits\ for\ everyone|galop\ ticket\ benefit\ for\ members|galop\ ticket\ benefit\ for\ workers|galop—ticket—benefits|galop\ ticket\ benefit\ for\ team\ members|galop\ ticket\ benefits\ for\ team\ members|galop\ ticket\ benefit\ for\ colleagues|galop\ ticket\ benefits\ for\ colleagues|galop\ ticket\ benefit\ for\ teammates|galop\ ticket\ benefits\ for\ teammates|galop\ ticket\ benefits\ for\ workers|galop\ ticket\ benefit\ for\ all\ workers|galop\ ticket\ benefit\ for\ personnel|galop\ ticket\ benefits\ for\ personnel|galop\ ticket\ benefits\ for\ all\ workers|galop\ ticket\ benefit\ for\ all\ colleagues|galop\ ticket\ benefits\ for\ all\ colleagues|galop\ ticket\ benefit\ for\ all\ teammates|galop\ ticket\ benefits\ for\ all\ teammates|galop\ ticket\ benefit\ for\ all\ personnel|galop\ ticket\ benefits\ for\ all\ personnel|galop\ ticket\ benefits\ for\ all\ members|galop\ ticket\ benefit\ for\ all\ members|galop\ ticket\ benefit\ program\ for\ employees|galop\ ticket\ benefits\ program\ for\ employees|galop\ ticket\ benefit\ plan\ for\ staff|galop\ ticket\ benefits\ plan\ for\ staff|galop\ ticket\ benefit\ program\ for\ staff|galop\ ticket\ benefit\ plan\ for\ employees|galop\ ticket\ benefits\ program\ for\ staff|galop\ ticket\ benefits\ plan\ for\ employees|galop\ ticket\ benefit\ for\ our\ staff|galop\ ticket\ benefits\ for\ our\ staff|galop\ ticket\ benefit\ for\ our\ team|galop\ ticket\ benefits\ for\ our\ team|galop\ ticket\ benefit\ for\ our\ employees|employee\ galop\ ticket\ benefit\ program|employee\ galop\ ticket\ benefit\ plan|employees\ galop\ ticket\ benefit\ program|staff\ galop\ ticket\ benefit\ program|monthly\ galop\ ticket\ benefit|monthly\ galop\ ticket\ benefits|monthly\ galop\ ticket\ benefit\ program|monthly\ galop\ ticket\ benefits\ program|monthly\ galop\ ticket\ benefit\ plan|monthly\ galop\ ticket\ benefits\ plan|free\ galop\ ticket\ benefit\ plan|free\ galop\ ticket\ benefits\ plan|galop\ ticket\ benefit\ plan\ provided|galop\ ticket\ benefits\ plan\ provided|galop\ ticket\ benefit\ package\ provided|our\ galop\ ticket\ benefits|galop\-ticket\ benefit\ for\ staff|galop\-ticket\ benefits\ for\ staff|galop\-ticket\ benefit\ for\ employees|galop\-ticket\ benefit\ for\ team|galop\-ticket\ benefit\ for\ all\ employees|galop\-ticket\ benefit\ for\ all\ staff|galop\ ticket\ benefit\ for\ contractors|galop\ ticket\ benefits\ for\ contractors|galop\ ticket\ benefit\ scheme|galop\ ticket\ benefits\ scheme|a\ galop\-ticket\-benefit|a\ galop\-ticket\ benefit|a\ galop\ ticket\-benefit|the\ galop\-ticket\-benefit|the\ galop\-ticket\ benefits|the\ galop\ ticket\-benefits|the\ galop\-ticket\-benefits|galop\-ticket\ benefits\ programs|galop\-ticket\-benefits\ programs|galop\ ticket\-benefits\ programs|annual\ galop\ ticket\ benefit|annual\ galop\ ticket\ benefits|annual\ galop\ ticket\ benefit\ program|annual\ galop\ ticket\ benefit\ plan|galop\ ticket\ benefit\ for\ interns|galop\ ticket\ benefits\ for\ interns|galop\ ticket\ benefit\ program\ for\ interns|generous\ galop\ ticket\ benefit|generous\ galop\ ticket\ benefits|galop\ ticket\ benefit\ for\ you|galop\ ticket\ benefits\ for\ you|with\ a\ galop\ ticket\ benefit|with\ a\ galop\ ticket\ benefits|galop\ ticket\ benefit\ program\ for\ team|galop\ ticket\ benefits\ program\ for\ team|galop\ ticket\ benefit\ plan\ for\ team|galop\ ticket\ benefits\ plan\ for\ team|galop\ ticket\ benefit\ program\ for\ the\ team|galop\ ticket\ benefit\ plan\ for\ the\ team|galop\ ticket\ benefit\ program\ for\ our\ team|galop\ ticket\ benefit\ plan\ for\ our\ team|galop\ ticket\ benefit\ package\ for\ team|galop\ ticket\ benefits\ package\ for\ team|galop\ ticket\ benefit\ programs\ for\ team|galop\ ticket\ benefit\ plans\ for\ team|galop\ ticket\ benefit\ for\ new\ hires|galop\ ticket\ benefits\ for\ new\ hires|galop\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ galop\ ticket\ benefit|quarterly\ galop\ ticket\ benefits|quarterly\ galop\ ticket\ benefit\ program|quarterly\ galop\ ticket\ benefit\ plan|galop\ tickets\ benefit|galop\ tickets\ benefits|galop\ ticket\ benefit\ monthly|galop\ ticket\ benefits\ monthly|wellness\ galop\ ticket\ benefit|galop\ ticket\ benefit\.\.\.|galop\ ticket\ benefit\ program\ for\ all\ employees|galop\ ticket\ benefit\ plan\ for\ all\ staff|galop\ ticket\ benefit\ package\ for\ employees|galop\ ticket\ benefit\ program\ for\ contractors|galop\ ticket\ benefit\ scheme\ for\ employees|galop\ ticket\ benefit\ for\ all\ team\ members|galop\ ticket\ benefit\ available\ for\ employees|galop\ ticket\ benefit\ included\ for\ staff|galop\ ticket\ benefit\ stipend|galop\ ticket\ benefit\ of\ \$100|galop\ ticket\ benefits\ program\ for\ all\ employees|galop\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ galop\ ticket\ benefit|free\ monthly\ galop\ ticket\ benefits|monthly\ free\ galop\ ticket\ benefit|free\ weekly\ galop\ ticket\ benefit|free\ annual\ galop\ ticket\ benefit|free\ quarterly\ galop\ ticket\ benefit|weekly\ galop\ ticket\ benefit|weekly\ galop\ ticket\ benefits|daily\ galop\ ticket\ benefit|daily\ galop\ ticket\ benefits|generous\ galop\ ticket\ benefit\ program|generous\ galop\ ticket\ benefits\ program|generous\ galop\ ticket\ benefit\ plan|generous\ galop\ ticket\ benefit\ package|monthly\ galop\ ticket\ benefit\ package|monthly\ galop\ ticket\ benefits\ package|annual\ galop\ ticket\ benefit\ package|quarterly\ galop\ ticket\ benefit\ package|weekly\ galop\ ticket\ benefit\ package|monthly\ galop\ ticket\ stipend\ benefit|galop\ ticket\ benefit\ entitlement|galop\ ticket\ benefits\ entitlement|galop\ ticket\ benefit\ offer|galop\ ticket\ benefits\ offer|galop\ ticket\ benefit\ perk|galop\ ticket\ benefits\ perk|galop\ ticket\ benefit\ available\ for\ staff|galop\ ticket\ benefit\ \(included\)|galop\ ticket\ benefits\ \(included\)|free\ galop\ ticket\ benefit\ for\ staff|free\ galop\ ticket\ benefits\ for\ staff|free\ galop\ ticket\ benefit\ for\ employees|free\ galop\ ticket\ benefits\ for\ employees|free\ galop\ ticket\ benefit\ for\ team|free\ galop\ ticket\ benefit\ for\ all\ staff|free\ galop\ ticket\ benefit\ for\ our\ staff|free\ galop\ ticket\ benefit\ for\ our\ team|our\ galop\ ticket\ benefit\ program|our\ galop\ ticket\ benefits\ program|our\ galop\ ticket\ benefit\ plan|our\ galop\ ticket\ benefits\ plan|our\ galop\ ticket\ benefit\ package|our\ galop\ ticket\ benefits\ package|your\ galop\ ticket\ benefit\ program|your\ galop\ ticket\ benefit\ plan|galop\ ticket\ benefit\ for\ remote\ staff|galop\ ticket\ benefits\ for\ remote\ staff|galop\ ticket\ benefit\ for\ remote\ employees|galop\ ticket\ benefits\ for\ remote\ employees|galop\ ticket\ benefit\ for\ remote\ team|galop\ ticket\ benefit\ for\ remote\ workers|galop\ ticket\ benefit\ for\ remote\ team\ members|remote\ galop\ ticket\ benefit|remote\ galop\ ticket\ benefits|remote\ galop\ ticket\ benefit\ program|galop\ ticket\ benefit\ for\ hybrid\ staff|galop\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ galop\ ticket\ benefit|galop\ ticket\ benefit\ for\ on\-site\ staff|staff\ galop\ ticket\ benefit|staff\ galop\ ticket\ benefits|galop\ ticket\ benefit\ schemes|galop\ ticket\ benefits\ schemes|galop\ ticket\ benefit\ of\ \$50|galop\ ticket\ benefits\ of\ \$50|galop\ ticket\ benefit\ of\ \$25|galop\ ticket\ benefit\ of\ \$200|monthly\ free\ galop\ ticket\ benefits|free\ monthly\ galop\ ticket\ benefit\ program|with\ galop\ ticket\ benefits|with\ the\ galop\ ticket\ benefit|with\ the\ galop\ ticket\ benefits|our\ galop\ ticket\ benefit\ for\ staff|our\ galop\ ticket\ benefits\ for\ staff|our\ galop\ ticket\ benefit\ for\ employees|our\ galop\ ticket\ benefit\ for\ team|your\ galop\ ticket\ benefit\ for\ staff|galop\ ticket\ benefits\ provided|galop\ ticket\ benefit\ provided\ for\ staff|weekly\ galop\ ticket\ benefit\ program|weekly\ galop\ ticket\ benefits\ program|weekly\ galop\ ticket\ benefit\ plan|daily\ galop\ ticket\ benefit\ program|galop\ ticket\ benefit\ for\ part\-timers|galop\ ticket\ benefits\ for\ part\-timers|galop\ ticket\ benefit\ for\ part\-time\ staff|galop\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ galop\ ticket\ benefit|complimentary\ galop\ ticket\ benefits|galop\ ticket\ benefit\ for\ vendors|galop\ ticket\ benefits\ for\ vendors|galop\ ticket\ benefit\ onsite|galop\ ticket\ benefits\ onsite|galop\ ticket\ benefit\ on\-site|galop\ ticket\ benefit\ for\ seasonal\ staff|galop\ ticket\ benefits\ for\ seasonal\ staff|galop\ ticket\ benefit\ for\ temporary\ staff|galop\ ticket\ benefits\ for\ temporary\ staff|galop\ ticket\ benefit\ for\ contract\ staff|galop\ ticket\ benefits\ for\ contract\ staff|galop\ ticket\ benefits\ for\ on\-site\ staff|galop\ ticket\ benefits\ for\ on\-site\ employees|galop\ ticket\ benefits\ for\ hybrid\ staff|galop\ ticket\ benefits\ for\ hybrid\ employees|galop\ ticket\ benefit\ for\ hybrid\ team|galop\ ticket\ benefits\ for\ hybrid\ team|galop\ ticket\ benefits\ for\ remote\ workers|galop\ ticket\ benefit\ for\ on\-site\ team|galop\ ticket\ benefits\ for\ on\-site\ team|galop\ ticket\ benefit\ for\ on\-site\ workers|galop\ ticket\ benefits\ for\ on\-site\ workers|galop\ ticket\ benefit\ included\ for\ everyone|galop\ ticket\ benefits\ included\ for\ everyone|galop\ ticket\ benefit\ \(free\)|galop\ ticket\ benefits\ \(free\)|galop\ ticket\ benefit\ for\ seasonal\ employees|galop\ ticket\ benefit\ for\ temporary\ employees|seasonal\ galop\ ticket\ benefit|temporary\ galop\ ticket\ benefit|galop\ ticket\ benefit\ for\ seasonal\ workers|galop\ ticket\ benefits\ for\ seasonal\ workers|galop\ ticket\ benefit\ for\ contract\ workers|galop\ ticket\ benefits\ for\ contract\ workers|galop\ ticket\ benefit\ for\ hybrid\ workers|galop\ ticket\ benefits\ for\ hybrid\ workers|galop\ ticket\ benefit\ options|galop\ ticket\ benefits\ options|galop\ ticket\ benefit\ option|galop\ ticket\ benefit\ for\ volunteers|galop\ ticket\ benefits\ for\ volunteers|galop\ ticket\ benefits\?|galop\ ticket\ benefits:|galop\ ticket\ benefits\.|galop\ ticket\ benefits!|galop\ ticket\ benefits\)|galop\ ticket\ benefit\ included\ for\ all|employees\ galop\ ticket\ benefit|employees\ galop\ ticket\ benefits|a\ galop\ ticket\ benefit\ for\ employees|a\ galop\ ticket\ benefit\ for\ staff|the\ galop\ ticket\ benefit\ for\ employees|the\ galop\ ticket\ benefit\ for\ staff|galop\ ticket\ benefit\ for\ the\ whole\ team|galop\ ticket\ benefits\ for\ the\ whole\ team|galop\ ticket\ benefit\ for\ everybody|galop\ ticket\ benefits\ for\ everybody|paid\ galop\ ticket\ benefit|paid\ galop\ ticket\ benefits|galop\ ticket\ benefit\ reimbursement|galop\ ticket\ benefits\ reimbursement|galop\ ticket\ benefit\ for\ new\ staff|galop\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ galop\ ticket\ benefit|includes\ generous\ galop\ ticket\ benefit|galop\ ticket\ benefit\ for\ new\ employees|galop\ ticket\ benefits\ for\ new\ employees|galop\ ticket\ benefit\ for\ all|galop\ ticket\ benefits\ for\ all|galop\ ticket\ benefit\ for\ the\ staff|galop\ ticket\ benefits\ for\ the\ staff|galop\ ticket\ benefit\ for\ the\ employees|galop\ ticket\ benefits\ for\ the\ employees|galop\ ticket\ benefit\ for\ people|galop\ ticket\ benefits\ for\ people|galop\ ticket\ benefit\ for\ the\ office|galop\ ticket\ benefits\ for\ the\ office|offers\ galop\ ticket\ benefit|offers\ galop\ ticket\ benefits|galop\ ticket\ benefit\ at\ no\ cost|galop\ ticket\ benefits\ at\ no\ cost|galop\ ticket\ benefit\ annually|galop\ ticket\ benefits\ annually|galop\ ticket\ benefit\ yearly|galop\ ticket\ benefits\ yearly|galop\ ticket\ benefit\ for\ staff\ members|galop\ ticket\ benefits\ for\ staff\ members|galop\ ticket\ benefit\ of\ \$75|galop\ ticket\ benefit\ of\ \$150|galop\ ticket\ benefit\ of\ \$1000|yearly\ galop\ ticket\ benefit|yearly\ galop\ ticket\ benefits|we\ offer\ a\ galop\ ticket\ benefit|we\ offer\ galop\ ticket\ benefit|galop\ ticket\ benefit\ applies|galop\ ticket\ benefits\ apply|galop\ ticket\ benefit\ eligibility|galop\ ticket\ benefits\ eligibility|galop\ ticket\ benefit\ for\ freelancers|galop\ ticket\ benefits\ for\ freelancers|galop\ ticket\ benefit\ for\ gig\ workers|galop\ ticket\ benefit\ for\ shift\ workers|galop\ ticket\ benefit\ for\ night\ staff|galop\ ticket\ benefit\ for\ weekend\ staff|galop\ ticket\ benefit\ for\ hourly\ staff|galop\ ticket\ benefit\ for\ managers|galop\ ticket\ benefit\ for\ directors|galop\ ticket\ benefit\ for\ drivers|galop\ ticket\ benefit\ for\ nurses|galop\ ticket\ benefit\ for\ trainees|galop\ ticket\ benefit\ for\ part\-time\ workers|galop\ ticket\ benefits\ for\ part\-time\ workers|galop\ ticket\ benefit\ for\ full\-time\ workers|galop\ ticket\ benefits\ for\ full\-time\ workers|galop\ ticket\ benefit\ for\ our\ contractors|galop\ ticket\ benefits\ for\ our\ contractors|galop\ ticket\ benefit\ of\ \$250|galop\ ticket\ benefit\ of\ \$300|galop\ ticket\ benefit\ worth\ \$100|galop\ ticket\ benefit\ worth\ \$500|galop\ ticket\ benefit\ up\ to\ \$100|galop\ ticket\ benefits\ up\ to\ \$100|galop\ ticket\ benefit\ \(monthly\)|galop\ ticket\ benefits\ \(monthly\)|galop\ ticket\ benefit\ \(remote\)|galop\ ticket\ benefit\ \(for\ employees\)|galop\ ticket\ benefit\ subsidy|galop\ ticket\ benefit\ discount|galop\ ticket\ benefit\ voucher|subsidized\ galop\ ticket\ benefit|subsidized\ galop\ ticket\ benefits|company\ galop\ ticket\ benefit|company\ galop\ ticket\ benefits|galop\ ticket\ benefit\ –\ program|galop\ ticket\ benefit\ –\ included|galop\ ticket\ benefit!!|galop\ ticket\ benefits!!|galop\ ticket\ benefit!\?|galop\ ticket\ benefit\ for\ students|galop\ ticket\ benefits\ for\ students|galop\ ticket\ benefit\ for\ learners|galop\ ticket\ benefits\ for\ learners|galop\ ticket\ benefit\ for\ pupils|galop\ ticket\ benefit\ for\ teachers|galop\ ticket\ benefit\ for\ parents|galop\ ticket\ benefit\ for\ graduates|galop\ ticket\ benefit\ for\ alumni|galop\ ticket\ benefit\ for\ a\ student|student\ galop\ ticket\ benefit|student\ galop\ ticket\ benefits|galop\ ticket\ benefit\ credit|galop\ ticket\ benefits\ credit|galop\ ticket\ benefit\ credits|galop\ ticket\ benefit\ worth\ \$250|galop\ ticket\ benefits\ worth\ \$250|galop\ ticket\ benefit\ worth\ \$50|galop\ ticket\ benefit\ worth\ \$200|galop\ ticket\ benefit\ worth\ \$75|galop\ ticket\ benefit\ worth\ \$150|galop\ ticket\ benefit\ of\ \$500|galop\ ticket\ benefits\ of\ \$500|galop\ ticket\ benefit\ up\ to\ \$250|galop\ ticket\ benefits\ up\ to\ \$250|galop\ ticket\ benefit\ allowance|galop\ ticket\ benefits\ allowance|galop\ ticket\ benefit\ cashback|galop\ ticket\ benefit\ rebate|galop\ ticket\ benefit\ refund|galop\ ticket\ benefit\-programs|galop\ ticket\ benefits\-programs|galop\ ticket\ benefit\-plans|galop\ ticket\ benefit\-packages|galop\ ticket\ benefit–program|galop\ ticket\ benefit–programs|galop\ ticket\ benefit–plan|galop\ ticket\ benefit–plans|galop\ ticket\ benefit–package|galop\ ticket\ benefit–packages|galop\ ticket\ benefits–program|galop\ ticket\ benefits–programs|galop\ ticket\ benefit—program|galop\ ticket\ benefit—programs|galop\ ticket\ benefit—plan|galop\ ticket\ benefit—package|galop\ ticket\ benefit\ \(staff\)|galop\ ticket\ benefits\ \(staff\)|galop\ ticket\ benefit\ \(employees\)|galop\ ticket\ benefit\ \(team\)|galop\ ticket\ benefit\ \(all\ staff\)|galop\ ticket\ benefit\ \(everyone\)|galop\ ticket\ benefit\ \(for\ staff\)|no\ galop\ ticket\ benefit|no\ galop\ ticket\ benefits|galop\ ticket\ benefit\ policy|galop\ ticket\ benefits\ policy|galop\ ticket\ benefit\ policies|galop\ ticket\ benefits–plan|galop\ ticket\ benefits–plans|galop\ ticket\ benefits–package|galop\ ticket\ benefits–packages|galop\ ticket\ benefits—program|galop\ ticket\ benefits—programs|galop\ ticket\ benefits—plan|galop\ ticket\ benefits—plans|galop\ ticket\ benefits—package|galop\ ticket\ benefits—packages|galop\ ticket\ benefit—plans|galop\ ticket\ benefit—packages|galop\ ticket\ benefit\-perk|galop\ ticket\ benefit\-perks|galop\ ticket\ benefits\-perk|galop\ ticket\ benefit\-scheme|galop\ ticket\ benefit\-schemes|galop\ ticket\ benefit\-option|galop\ ticket\ benefit\-options|galop\ ticket\ benefit\-policy|galop\ ticket\ benefit\-policies|galop\ ticket\ benefit\-entitlement|galop\ ticket\ benefit\-reimbursement|galop\ ticket\ benefit\-stipend|galop\ ticket\ benefit\-allowance|a\ galop\ ticket\ benefit\ plan|a\ galop\ ticket\ benefit\ plans|a\ galop\ ticket\ benefit\ package|a\ galop\ ticket\ benefit\ packages|a\ galop\ ticket\ benefits\ plan|a\ galop\ ticket\ benefits\ package|a\ galop\ ticket\ benefit\ perk|a\ galop\ ticket\ benefit\ scheme|a\ galop\ ticket\ benefit\ policy|the\ galop\ ticket\ benefit\ plan|the\ galop\ ticket\ benefit\ package|the\ galop\ ticket\ benefits\ plan|the\ galop\ ticket\ benefits\ package|the\ galop\ ticket\ benefit\ perk|the\ galop\ ticket\ benefit\ scheme|galop\ ticket\ benefit\ today|galop\ ticket\ benefits\ today|galop\ ticket\ benefit\ now|galop\ ticket\ benefits\ now|galop\ ticket\ benefit\ plan\ today|galop\ ticket\ benefit\ program\ today|galop\ ticket\ benefit\ of\ \$400|galop\ ticket\ benefits\ of\ \$400|galop\ ticket\ benefit\ worth\ \$400|galop\ ticket\ benefits\ worth\ \$400|galop\ ticket\ benefit\ up\ to\ \$400|galop\ ticket\ benefits\ up\ to\ \$400|galop\ ticket\ benefit\ of\ \$600|galop\ ticket\ benefits\ of\ \$600|galop\ ticket\ benefit\ worth\ \$600|galop\ ticket\ benefits\ worth\ \$600|galop\ ticket\ benefit\ up\ to\ \$600|galop\ ticket\ benefits\ up\ to\ \$600|galop\ ticket\ benefit\ of\ \$800|galop\ ticket\ benefits\ of\ \$800|galop\ ticket\ benefit\ worth\ \$800|galop\ ticket\ benefits\ worth\ \$800|galop\ ticket\ benefit\ up\ to\ \$800|galop\ ticket\ benefits\ up\ to\ \$800|galop\ ticket\ benefit\ for\ dads|galop\ ticket\ benefits\ for\ dads|galop\ ticket\ benefit\ for\ fathers|galop\ ticket\ benefits\ for\ fathers|galop\ ticket\ benefits\ for\ parents|galop\ ticket\ benefit\ for\ crew|galop\ ticket\ benefits\ for\ crew|galop\ ticket\ benefit\ for\ aides|galop\ ticket\ benefits\ for\ aides|galop\ ticket\ benefit\ for\ temps|galop\ ticket\ benefits\ for\ temps|galop\ ticket\ benefit\ for\ helpers|galop\ ticket\ benefits\ for\ helpers|galop\ ticket\ benefit\ for\ apprentices|galop\ ticket\ benefits\ for\ apprentices|galop\ ticket\ benefit\ for\ applicants|galop\ ticket\ benefits\ for\ applicants|galop\ ticket\ benefit\ for\ candidates|galop\ ticket\ benefits\ for\ candidates|galop\ ticket\ benefit\ for\ executives|galop\ ticket\ benefits\ for\ executives|galop\ ticket\ benefit\ bonus|galop\ ticket\ benefits\ bonus|galop\ ticket\ benefit\ grant|galop\ ticket\ benefits\ grant|galop\ ticket\ benefit\ points|galop\ ticket\ benefits\ points|galop\ ticket\ benefit\ reward|galop\ ticket\ benefits\ reward|galop\ ticket\ benefit\ coverage|galop\ ticket\ benefits\ coverage|galop\ ticket\ benefit\ fund|galop\ ticket\ benefits\ fund|galop\ ticket\ benefit\ support|galop\ ticket\ benefits\ support|additional\ galop\ ticket\ benefit|additional\ galop\ ticket\ benefits|extra\ galop\ ticket\ benefit|extra\ galop\ ticket\ benefits|galop\ ticket\ benefit\ \$400|galop\ ticket\ benefits\ \$400|galop\ ticket\ benefit\ \$600|galop\ ticket\ benefits\ \$600|galop\ ticket\ benefit\ \$800|galop\ ticket\ benefits\ \$800|galop\ ticket\ benefit\ \$900|galop\ ticket\ benefits\ \$900|galop\ ticket\ benefit\ of\ \$900|galop\ ticket\ benefits\ of\ \$900|galop\ ticket\ benefit\ worth\ \$900|galop\ ticket\ benefits\ worth\ \$900|galop\ ticket\ benefit\ up\ to\ \$900|galop\ ticket\ benefits\ up\ to\ \$900|galop\ ticket\ benefit\ for\ moms|galop\ ticket\ benefits\ for\ moms|galop\ ticket\ benefit\ for\ mothers|galop\ ticket\ benefits\ for\ mothers|galop\ ticket\ benefit\ for\ kids|galop\ ticket\ benefits\ for\ kids|galop\ ticket\ benefit\ for\ children|galop\ ticket\ benefits\ for\ children|galop\ ticket\ benefit\ for\ seniors|galop\ ticket\ benefits\ for\ seniors|galop\ ticket\ benefit\ for\ retirees|galop\ ticket\ benefits\ for\ retirees|galop\ ticket\ benefit\ for\ veterans|galop\ ticket\ benefits\ for\ veterans|galop\ ticket\ benefit\ for\ spouses|galop\ ticket\ benefits\ for\ spouses|galop\ ticket\ benefit\ for\ partners|galop\ ticket\ benefits\ for\ partners|galop\ ticket\ benefit\ for\ families|galop\ ticket\ benefits\ for\ families|galop\ ticket\ benefit\ for\ dependents|galop\ ticket\ benefits\ for\ dependents|galop\ ticket\ benefit\ card|galop\ ticket\ benefits\ card|galop\ ticket\ benefit\ pass|galop\ ticket\ benefits\ pass|galop\ ticket\ benefit\ access|galop\ ticket\ benefits\ access|galop\ ticket\ benefit\ entry|galop\ ticket\ benefits\ entry|galop\ ticket\ benefit\ \$1000|galop\ ticket\ benefits\ \$1000|galop\ ticket\ benefit\ worth\ \$1000|galop\ ticket\ benefits\ worth\ \$1000|galop\ ticket\ benefit\ up\ to\ \$1000|galop\ ticket\ benefits\ up\ to\ \$1000|galop\ ticket\ benefit\ \$125|galop\ ticket\ benefits\ \$125|galop\ ticket\ benefit\ \$175|galop\ ticket\ benefits\ \$175|galop\ ticket\ benefit\ for\ grandparents|galop\ ticket\ benefits\ for\ grandparents|galop\ ticket\ benefit\ for\ toddlers|galop\ ticket\ benefits\ for\ toddlers|galop\ ticket\ benefit\ for\ infants|galop\ ticket\ benefits\ for\ infants|galop\ ticket\ benefit\ for\ babies|galop\ ticket\ benefits\ for\ babies|galop\ ticket\ benefit\ for\ teens|galop\ ticket\ benefits\ for\ teens|galop\ ticket\ benefit\ for\ teenagers|galop\ ticket\ benefits\ for\ teenagers|galop\ ticket\ benefit\ for\ adults|galop\ ticket\ benefits\ for\ adults|galop\ ticket\ benefit\ for\ women|galop\ ticket\ benefits\ for\ women|galop\ ticket\ benefit\ for\ men|galop\ ticket\ benefits\ for\ men|galop\ ticket\ benefit\ for\ girls|galop\ ticket\ benefits\ for\ girls|galop\ ticket\ benefit\ for\ boys|galop\ ticket\ benefits\ for\ boys|galop\ ticket\ benefit\ ticket|galop\ ticket\ benefits\ ticket|galop\ ticket\ benefits\ voucher|galop\ ticket\ benefit\ membership|galop\ ticket\ benefits\ membership|galop\ ticket\ benefit\ subscription|galop\ ticket\ benefits\ subscription|galop\ ticket\ benefit\ \$1500|galop\ ticket\ benefits\ \$1500|galop\ ticket\ benefit\ worth\ \$1500|galop\ ticket\ benefits\ worth\ \$1500|galop\ ticket\ benefit\ up\ to\ \$1500|galop\ ticket\ benefits\ up\ to\ \$1500|galop\ ticket\ benefit\ \$225|galop\ ticket\ benefits\ \$225|galop\ ticket\ benefit\ \$275|galop\ ticket\ benefits\ \$275|galop\ ticket\ benefit\ is\ included|galop\ ticket\ benefits\ are\ included|galop\ ticket\ benefit\ is\ provided|galop\ ticket\ benefits\ are\ provided|galop\ ticket\ benefit\ \-\ included|galop\ ticket\ benefits\ \-\ included|galop\ ticket\ benefit\ \-\ provided|galop\ ticket\ benefits\ \-\ provided|a\ monthly\ galop\ ticket\ benefit|a\ monthly\ galop\ ticket\ benefits|the\ monthly\ galop\ ticket\ benefit|galop\ ticket\ benefit\ per\ month|galop\ ticket\ benefits\ per\ month|galop\ ticket\ benefit\ per\ year|galop\ ticket\ benefits\ per\ year|galop\ ticket\ benefit\ \(worth\ \$100\)|galop\ ticket\ benefits\ \(worth\ \$100\)|galop\ ticket\ benefit\ \&\ more|galop\ ticket\ benefits\ \&\ more|galop\ ticket\ benefit\ from\ day\ one|galop\ ticket\ benefits\ from\ day\ one|galop\ ticket\ benefit\ for\ every\ employee|galop\ ticket\ benefits\ for\ every\ employee|galop\ ticket\ benefit\ for\ each\ employee|galop\ ticket\ benefits\ for\ each\ employee|galop\ ticket\ benefit\ for\ every\ worker|galop\ ticket\ benefits\ for\ every\ worker|galop\ ticket\ benefit\ for\ each\ worker|galop\ ticket\ benefits\ for\ each\ worker|galop\ ticket\ benefit\ for\ employee|galop\ ticket\ benefits\ for\ employee|galop\ ticket\ benefit\ for\ worker|galop\ ticket\ benefits\ for\ worker|galop\ ticket\ benefit\ for\ all\ the\ staff|galop\ ticket\ benefits\ for\ all\ the\ staff|galop\ ticket\ benefit\ for\ all\ the\ employees|galop\ ticket\ benefits\ for\ all\ the\ employees|galop\ ticket\ benefit\ perks|galop\ ticket\ benefits\ perks|galop\ ticket\ benefit\ weekly|galop\ ticket\ benefits\ weekly|galop\ ticket\ benefit\ \$700|galop\ ticket\ benefits\ \$700|galop\ ticket\ benefit\ \$500|galop\ ticket\ benefits\ \$500|galop\ ticket\ benefit\ worth\ \$950|galop\ ticket\ benefits\ worth\ \$950|galop\ ticket\ benefit\ worth\ \$700|galop\ ticket\ benefits\ worth\ \$700|galop\ ticket\ benefit\ up\ to\ \$700|galop\ ticket\ benefits\ up\ to\ \$700|galop\ ticket\ benefit\ for\ sons|galop\ ticket\ benefits\ for\ sons|galop\ ticket\ benefit\ for\ daughters|galop\ ticket\ benefits\ for\ daughters|galop\ ticket\ benefit\ for\ siblings|galop\ ticket\ benefits\ for\ siblings|galop\ ticket\ benefit\ for\ brothers|galop\ ticket\ benefits\ for\ brothers|galop\ ticket\ benefit\ for\ sisters|galop\ ticket\ benefits\ for\ sisters|galop\ ticket\ benefit\ for\ husbands|galop\ ticket\ benefits\ for\ husbands|galop\ ticket\ benefit\ for\ wives|galop\ ticket\ benefits\ for\ wives|galop\ ticket\ benefit\ for\ grandchildren|galop\ ticket\ benefits\ for\ grandchildren|galop\ ticket\ benefit\ for\ nieces|galop\ ticket\ benefits\ for\ nieces|galop\ ticket\ benefit\ for\ nephews|galop\ ticket\ benefits\ for\ nephews|galop\ ticket\ benefit\ for\ uncles|galop\ ticket\ benefits\ for\ uncles|galop\ ticket\ benefit\ for\ aunts|galop\ ticket\ benefits\ for\ aunts|galop\ ticket\ benefit\ for\ cousins|galop\ ticket\ benefits\ for\ cousins|galop\ ticket\ benefit\ wallet|galop\ ticket\ benefits\ wallet|galop\ ticket\ benefit\ gift|galop\ ticket\ benefits\ gift|galop\ ticket\ benefit\ coupon|galop\ ticket\ benefits\ coupon|galop\ ticket\ benefit\ deal|galop\ ticket\ benefits\ deal|galop\ ticket\ benefit\ credit\ card|galop\ ticket\ benefits\ credit\ card|galop\ ticket\ benefit\ gift\ card|galop\ ticket\ benefits\ gift\ card|galop\ ticket\ benefit\ \$2000|galop\ ticket\ benefits\ \$2000|galop\ ticket\ benefit\ worth\ \$2000|galop\ ticket\ benefits\ worth\ \$2000|galop\ ticket\ benefit\ up\ to\ \$2000|galop\ ticket\ benefits\ up\ to\ \$2000|galop\ ticket\ benefit\ \$325|galop\ ticket\ benefits\ \$325|galop\ ticket\ benefit\ \$375|galop\ ticket\ benefits\ \$375|galop\ ticket\ benefit…|galop\ ticket\ benefits…|galop\ ticket\ benefit\ …|galop\ ticket\ benefits\ …|galop\ ticket\ benefit\-|galop\ ticket\ benefits\-|galop\ ticket\ benefit\ \-|galop\ ticket\ benefits\ \-|galop\ ticket\ benefit–|galop\ ticket\ benefits–|galop\ ticket\ benefit—|galop\ ticket\ benefits—|galop\ ticket\ benefit\ wallet\ for\ employees|galop\ ticket\ benefits\ wallet\ for\ employees|galop\ ticket\ benefit\ wallet\ for\ staff|galop\ ticket\ benefits\ wallet\ for\ staff|galop\ ticket\ benefit\ for\ in\-laws|galop\ ticket\ benefits\ for\ in\-laws|galop\ ticket\ benefit\ for\ stepchildren|galop\ ticket\ benefits\ for\ stepchildren|galop\ ticket\ benefit\ for\ stepkids|galop\ ticket\ benefits\ for\ stepkids|galop\ ticket\ benefit\ for\ foster\ children|galop\ ticket\ benefits\ for\ foster\ children|galop\ ticket\ benefit\ for\ adopted\ children|galop\ ticket\ benefits\ for\ adopted\ children|galop\ ticket\ benefit\ for\ godchildren|galop\ ticket\ benefits\ for\ godchildren|galop\ ticket\ benefit\ for\ grandsons|galop\ ticket\ benefits\ for\ grandsons|galop\ ticket\ benefit\ for\ granddaughters|galop\ ticket\ benefits\ for\ granddaughters|galop\ ticket\ benefit\ for\ great\-grandchildren|galop\ ticket\ benefits\ for\ great\-grandchildren|galop\ ticket\ benefit\ for\ parents\-in\-law|galop\ ticket\ benefits\ for\ parents\-in\-law|galop\ ticket\ benefit\ for\ mothers\-in\-law|galop\ ticket\ benefits\ for\ mothers\-in\-law|galop\ ticket\ benefit\ for\ fathers\-in\-law|galop\ ticket\ benefits\ for\ fathers\-in\-law|galop\ ticket\ benefit\ for\ sisters\-in\-law|galop\ ticket\ benefits\ for\ sisters\-in\-law|galop\ ticket\ benefit\ for\ brothers\-in\-law|galop\ ticket\ benefits\ for\ brothers\-in\-law|galop\ ticket\ benefit\ check|galop\ ticket\ benefits\ check|galop\ ticket\ benefit\ payout|galop\ ticket\ benefits\ payout|galop\ ticket\ benefit\ app|galop\ ticket\ benefits\ app|galop\ ticket\ benefit\ portal|galop\ ticket\ benefits\ portal|galop\ ticket\ benefit\ account|galop\ ticket\ benefits\ account|galop\ ticket\ benefit\ balance|galop\ ticket\ benefits\ balance|galop\ ticket\ benefit\ \$2500|galop\ ticket\ benefits\ \$2500|galop\ ticket\ benefit\ worth\ \$2500|galop\ ticket\ benefits\ worth\ \$2500|galop\ ticket\ benefit\ up\ to\ \$2500|galop\ ticket\ benefits\ up\ to\ \$2500|galop\ ticket\ benefit\ \$100|galop\ ticket\ benefits\ \$100|galop\ ticket\ benefit\ \$425|galop\ ticket\ benefits\ \$425|galop\ ticket\ benefit\ \$475|galop\ ticket\ benefits\ \$475|galop\ ticket\ benefit\ each\ month|galop\ ticket\ benefits\ each\ month|galop\ ticket\ benefit\ every\ month|galop\ ticket\ benefits\ every\ month|galop\ ticket\ benefit\ each\ year|galop\ ticket\ benefits\ each\ year|galop\ ticket\ benefit\ every\ year|galop\ ticket\ benefits\ every\ year|galop\ ticket\ benefit\ each\ week|galop\ ticket\ benefits\ each\ week|galop\ ticket\ benefit\ every\ week|galop\ ticket\ benefits\ every\ week|galop\ ticket\ benefit\ each\ day|galop\ ticket\ benefits\ each\ day|galop\ ticket\ benefit\ every\ day|galop\ ticket\ benefits\ every\ day|galop\ ticket\ benefit\ per\ week|galop\ ticket\ benefits\ per\ week|galop\ ticket\ benefit\ per\ day|galop\ ticket\ benefits\ per\ day|galop\ ticket\ benefit;|galop\ ticket\ benefits;|galop\ ticket\ benefit,|galop\ ticket\ benefits,|galop\ ticket\ benefit\ check\ for\ employees|galop\ ticket\ benefits\ check\ for\ employees|galop\ ticket\ benefit\ account\ for\ staff|galop\ ticket\ benefits\ account\ for\ staff|free\ galop\ ticket\ benefits\ for\ all\ staff|free\ galop\ ticket\ benefit\ for\ all\ employees|free\ galop\ ticket\ benefits\ for\ all\ employees|free\ galop\ ticket\ benefits\ for\ team|free\ galop\ ticket\ benefit\ for\ volunteers|free\ galop\ ticket\ benefits\ for\ volunteers|free\ galop\ ticket\ benefit\ for\ workers|free\ galop\ ticket\ benefits\ for\ workers|free\ galop\ ticket\ benefit\ for\ everyone|free\ galop\ ticket\ benefits\ for\ everyone|free\ galop\ ticket\ benefit\ for\ team\ members|free\ galop\ ticket\ benefits\ for\ team\ members|free\ galop\ ticket\ benefit\ for\ colleagues|free\ galop\ ticket\ benefits\ for\ colleagues|includes\ galop\ ticket\ benefit\ for\ staff|includes\ galop\ ticket\ benefits\ for\ staff|includes\ galop\ ticket\ benefit\ for\ employees|includes\ galop\ ticket\ benefits\ for\ employees|includes\ galop\ ticket\ benefit\ for\ all\ staff|includes\ galop\ ticket\ benefits\ for\ all\ staff|includes\ galop\ ticket\ benefit\ for\ all\ employees|includes\ galop\ ticket\ benefits\ for\ all\ employees|includes\ galop\ ticket\ benefit\ for\ team|includes\ galop\ ticket\ benefits\ for\ team|includes\ galop\ ticket\ benefit\ for\ volunteers|includes\ galop\ ticket\ benefits\ for\ volunteers|includes\ galop\ ticket\ benefit\ for\ workers|includes\ galop\ ticket\ benefits\ for\ workers|includes\ galop\ ticket\ benefit\ for\ everyone|includes\ galop\ ticket\ benefits\ for\ everyone|includes\ galop\ ticket\ benefit\ for\ team\ members|includes\ galop\ ticket\ benefits\ for\ team\ members|includes\ galop\ ticket\ benefit\ for\ colleagues|includes\ galop\ ticket\ benefits\ for\ colleagues|with\ galop\ ticket\ benefit\ for\ staff|with\ galop\ ticket\ benefits\ for\ staff|with\ galop\ ticket\ benefit\ for\ employees|with\ galop\ ticket\ benefits\ for\ employees|with\ galop\ ticket\ benefit\ for\ all\ staff|with\ galop\ ticket\ benefits\ for\ all\ staff|with\ galop\ ticket\ benefit\ for\ all\ employees|with\ galop\ ticket\ benefits\ for\ all\ employees|with\ galop\ ticket\ benefit\ for\ team|with\ galop\ ticket\ benefits\ for\ team|with\ galop\ ticket\ benefit\ for\ volunteers|with\ galop\ ticket\ benefits\ for\ volunteers|with\ galop\ ticket\ benefit\ for\ workers|with\ galop\ ticket\ benefits\ for\ workers|with\ galop\ ticket\ benefit\ for\ everyone|with\ galop\ ticket\ benefits\ for\ everyone|with\ galop\ ticket\ benefit\ for\ team\ members|with\ galop\ ticket\ benefits\ for\ team\ members|with\ galop\ ticket\ benefit\ for\ colleagues|with\ galop\ ticket\ benefits\ for\ colleagues|our\ galop\ ticket\ benefits\ for\ employees|our\ galop\ ticket\ benefit\ for\ all\ staff|our\ galop\ ticket\ benefits\ for\ all\ staff|our\ galop\ ticket\ benefit\ for\ all\ employees|our\ galop\ ticket\ benefits\ for\ all\ employees|our\ galop\ ticket\ benefits\ for\ team|our\ galop\ ticket\ benefit\ for\ volunteers|our\ galop\ ticket\ benefits\ for\ volunteers|our\ galop\ ticket\ benefit\ for\ workers|our\ galop\ ticket\ benefits\ for\ workers|our\ galop\ ticket\ benefit\ for\ everyone|our\ galop\ ticket\ benefits\ for\ everyone|our\ galop\ ticket\ benefit\ for\ team\ members|our\ galop\ ticket\ benefits\ for\ team\ members|our\ galop\ ticket\ benefit\ for\ colleagues|our\ galop\ ticket\ benefits\ for\ colleagues|your\ galop\ ticket\ benefits\ for\ staff|your\ galop\ ticket\ benefit\ for\ employees|your\ galop\ ticket\ benefits\ for\ employees|your\ galop\ ticket\ benefit\ for\ all\ staff|your\ galop\ ticket\ benefits\ for\ all\ staff|your\ galop\ ticket\ benefit\ for\ all\ employees|your\ galop\ ticket\ benefits\ for\ all\ employees|your\ galop\ ticket\ benefit\ for\ team|your\ galop\ ticket\ benefits\ for\ team|your\ galop\ ticket\ benefit\ for\ volunteers|your\ galop\ ticket\ benefits\ for\ volunteers|your\ galop\ ticket\ benefit\ for\ workers|your\ galop\ ticket\ benefits\ for\ workers|your\ galop\ ticket\ benefit\ for\ everyone|your\ galop\ ticket\ benefits\ for\ everyone|your\ galop\ ticket\ benefit\ for\ team\ members|your\ galop\ ticket\ benefits\ for\ team\ members|your\ galop\ ticket\ benefit\ for\ colleagues|your\ galop\ ticket\ benefits\ for\ colleagues|galop\ ticket\ benefit\ for\ widows|galop\ ticket\ benefits\ for\ widows|galop\ ticket\ benefit\ for\ widowers|galop\ ticket\ benefits\ for\ widowers|galop\ ticket\ benefit\ for\ orphans|galop\ ticket\ benefits\ for\ orphans|galop\ ticket\ benefit\ for\ foster\ parents|galop\ ticket\ benefits\ for\ foster\ parents|galop\ ticket\ benefit\ for\ single\ parents|galop\ ticket\ benefits\ for\ single\ parents|galop\ ticket\ benefit\ for\ new\ parents|galop\ ticket\ benefits\ for\ new\ parents|galop\ ticket\ benefit\ for\ expecting\ mothers|galop\ ticket\ benefits\ for\ expecting\ mothers|galop\ ticket\ benefit\ for\ pregnant\ women|galop\ ticket\ benefits\ for\ pregnant\ women|galop\ ticket\ benefit\ helpline|galop\ ticket\ benefits\ helpline|galop\ ticket\ benefit\ hotline|galop\ ticket\ benefits\ hotline|galop\ ticket\ benefit\ center|galop\ ticket\ benefits\ center|galop\ ticket\ benefit\ centre|galop\ ticket\ benefits\ centre|galop\ ticket\ benefit\ office|galop\ ticket\ benefits\ office|galop\ ticket\ benefit\ desk|galop\ ticket\ benefits\ desk|galop\ ticket\ benefit\ line|galop\ ticket\ benefits\ line|galop\ ticket\ benefit\ \$3000|galop\ ticket\ benefits\ \$3000|galop\ ticket\ benefit\ worth\ \$3000|galop\ ticket\ benefits\ worth\ \$3000|galop\ ticket\ benefit\ up\ to\ \$3000|galop\ ticket\ benefits\ up\ to\ \$3000|galop\ ticket\ benefit\ \$525|galop\ ticket\ benefits\ \$525|galop\ ticket\ benefit\ \$575|galop\ ticket\ benefits\ \$575|galop\ ticket\ benefit\ twice\ a\ month|galop\ ticket\ benefits\ twice\ a\ month|galop\ ticket\ benefit\ twice\ a\ year|galop\ ticket\ benefits\ twice\ a\ year|galop\ ticket\ benefit\ once\ a\ month|galop\ ticket\ benefits\ once\ a\ month|galop\ ticket\ benefit\ once\ a\ year|galop\ ticket\ benefits\ once\ a\ year|galop\ ticket\ benefit\.\.|galop\ ticket\ benefits\.\.|free\ galop\-ticket\ benefit|free\ galop\-ticket\ benefits|includes\ galop\-ticket\ benefit|includes\ galop\-ticket\ benefits|with\ galop\-ticket\ benefit|with\ galop\-ticket\ benefits|our\ galop\-ticket\ benefit|our\ galop\-ticket\ benefits|your\ galop\-ticket\ benefit|your\ galop\-ticket\ benefits|a\ galop\-ticket\ benefits|the\ galop\-ticket\ benefit|monthly\ galop\-ticket\ benefit|monthly\ galop\-ticket\ benefits|annual\ galop\-ticket\ benefit|annual\ galop\-ticket\ benefits|generous\ galop\-ticket\ benefit|generous\ galop\-ticket\ benefits|paid\ galop\-ticket\ benefit|paid\ galop\-ticket\ benefits|galop\-ticket\ benefits\ for\ employees|galop\-ticket\ benefits\ for\ all\ staff|galop\-ticket\ benefits\ for\ all\ employees|galop\-ticket\ benefits\ for\ team|galop\-ticket\ benefit\ for\ volunteers|galop\-ticket\ benefits\ for\ volunteers|galop\-ticket\ benefit\ for\ workers|galop\-ticket\ benefits\ for\ workers|galop\-ticket\ benefit\ for\ everyone|galop\-ticket\ benefits\ for\ everyone|galop\-ticket\ benefit\ for\ team\ members|galop\-ticket\ benefits\ for\ team\ members|galop\-ticket\ benefit\ for\ colleagues|galop\-ticket\ benefits\ for\ colleagues|galop\-ticket\ benefit\ for\ contractors|galop\-ticket\ benefits\ for\ contractors|galop\-ticket\ benefit\ for\ interns|galop\-ticket\ benefits\ for\ interns|galop\-ticket\ benefit\ package|galop\-ticket\ benefits\ package|galop\-ticket\ benefit\ scheme|galop\-ticket\ benefits\ scheme|galop\-ticket\ benefit\ policy|galop\-ticket\ benefits\ policy|galop\-ticket\ benefit\ perk|galop\-ticket\ benefits\ perk|galop\-ticket\ benefit\ options|galop\-ticket\ benefits\ options|galop\ ticket\ benefit\ \$3500|galop\ ticket\ benefits\ \$3500|galop\ ticket\ benefit\ worth\ \$3500|galop\ ticket\ benefits\ worth\ \$3500|galop\ ticket\ benefit\ up\ to\ \$3500|galop\ ticket\ benefits\ up\ to\ \$3500|galop\ ticket\ benefit\ \$625|galop\ ticket\ benefits\ \$625|galop\ ticket\ benefit\ \$675|galop\ ticket\ benefits\ \$675|galop\ ticket\ benefit\ for\ stepparents|galop\ ticket\ benefits\ for\ stepparents|galop\ ticket\ benefit\ for\ stepmothers|galop\ ticket\ benefits\ for\ stepmothers|galop\ ticket\ benefit\ for\ stepfathers|galop\ ticket\ benefits\ for\ stepfathers|galop\ ticket\ benefit\ for\ godparents|galop\ ticket\ benefits\ for\ godparents|galop\ ticket\ benefit\ for\ godmothers|galop\ ticket\ benefits\ for\ godmothers|galop\ ticket\ benefit\ for\ godfathers|galop\ ticket\ benefits\ for\ godfathers|galop\ ticket\ benefit\ for\ boyfriends|galop\ ticket\ benefits\ for\ boyfriends|galop\ ticket\ benefit\ for\ girlfriends|galop\ ticket\ benefits\ for\ girlfriends|galop\ ticket\ benefit\ marketplace|galop\ ticket\ benefits\ marketplace|galop\ ticket\ benefit\ store|galop\ ticket\ benefits\ store|galop\ ticket\ benefit\ shop|galop\ ticket\ benefits\ shop|galop\ ticket\ benefit\ catalog|galop\ ticket\ benefits\ catalog|galop\ ticket\ benefit\ catalogue|galop\ ticket\ benefits\ catalogue|galop\ ticket\ benefit\ directory|galop\ ticket\ benefits\ directory|galop\ ticket\ benefit\ guide|galop\ ticket\ benefits\ guide|galop\ ticket\ benefit\ handbook|galop\ ticket\ benefits\ handbook|galop\ ticket\ benefit\ every\ other\ month|galop\ ticket\ benefits\ every\ other\ month|galop\ ticket\ benefit\ every\ other\ year|galop\ ticket\ benefits\ every\ other\ year|galop\ ticket\ benefit\ every\ other\ week|galop\ ticket\ benefits\ every\ other\ week|galop\ ticket\ benefit\ twice\ weekly|galop\ ticket\ benefits\ twice\ weekly|galop\ ticket\ benefit\ twice\ monthly|galop\ ticket\ benefits\ twice\ monthly|galop\ ticket\ benefit\ twice\ yearly|galop\ ticket\ benefits\ twice\ yearly|galop\ ticket\ benefit\ once\ weekly|galop\ ticket\ benefits\ once\ weekly|galop\ ticket\ benefits\.\.\.|"galop\ ticket\ benefit"|"galop\ ticket\ benefits"|'galop\ ticket\ benefit'|'galop\ ticket\ benefits'|“galop\ ticket\ benefit”|“galop\ ticket\ benefits”|‘galop\ ticket\ benefit’|‘galop\ ticket\ benefits’|\[galop\ ticket\ benefit\]|\[galop\ ticket\ benefits\]|\{galop\ ticket\ benefit\}|\{galop\ ticket\ benefits\}|«galop\ ticket\ benefit»|«galop\ ticket\ benefits»|\(galop\ ticket\ benefit|\(galop\ ticket\ benefits|\[galop\ ticket\ benefit|\[galop\ ticket\ benefits|galop​\ ticket\ benefit|galop​\ ticket\ benefits|galop\ ticket\ bene​fit|galop\ ticket\ bene​fits|galop‌\ ticket\ benefit|galop‌\ ticket\ benefits|galop\ ticket\ bene‌fit|galop\ ticket\ bene‌fits|galop‍\ ticket\ benefit|galop‍\ ticket\ benefits|galop\ ticket\ bene‍fit|galop\ ticket\ bene‍fits|galop­\ ticket\ benefit|galop­\ ticket\ benefits|galop\ ticket\ bene­fit|galop\ ticket\ bene­fits|galop⁠\ ticket\ benefit|galop⁠\ ticket\ benefits|galop\ ticket\ bene⁠fit|galop\ ticket\ bene⁠fits|galop﻿\ ticket\ benefit|galop﻿\ ticket\ benefits|galop\ ticket\ bene﻿fit|galop\ ticket\ bene﻿fits|galop\ ticket\ benefit\ \&\ perks|galop\ ticket\ benefits\ \&\ perks|galop\ ticket\ benefit\ \+\ perks|galop\ ticket\ benefits\ \+\ perks|galop\ ticket\ benefit\ \&\ benefits|galop\ ticket\ benefits\ \&\ benefits|galop\ ticket\ benefit\ \+\ benefits|galop\ ticket\ benefits\ \+\ benefits|galop\ ticket\ benefit\ \&\ extras|galop\ ticket\ benefits\ \&\ extras|galop\ ticket\ benefit\ \+\ extras|galop\ ticket\ benefits\ \+\ extras|plus\ galop\ ticket\ benefit|plus\ galop\ ticket\ benefits|plus\ galop\ ticket\ benefit\ program|plus\ galop\ ticket\ benefits\ program|also\ galop\ ticket\ benefit|also\ galop\ ticket\ benefits|also\ galop\ ticket\ benefit\ program|also\ galop\ ticket\ benefits\ program|our\ galop\ ticket\ benefit\ scheme|our\ galop\ ticket\ benefits\ scheme|our\ galop\ ticket\ benefit\ perk|our\ galop\ ticket\ benefits\ perk|your\ galop\ ticket\ benefits\ program|your\ galop\ ticket\ benefits\ plan|your\ galop\ ticket\ benefit\ package|your\ galop\ ticket\ benefits\ package|your\ galop\ ticket\ benefit\ scheme|your\ galop\ ticket\ benefits\ scheme|your\ galop\ ticket\ benefit\ perk|your\ galop\ ticket\ benefits\ perk|the\ galop\ ticket\ benefits\ program|the\ galop\ ticket\ benefits\ scheme|the\ galop\ ticket\ benefits\ perk|a\ galop\ ticket\ benefits\ scheme|a\ galop\ ticket\ benefits\ perk|free\ galop\ ticket\ benefit\ package|free\ galop\ ticket\ benefits\ package|free\ galop\ ticket\ benefit\ scheme|free\ galop\ ticket\ benefits\ scheme|free\ galop\ ticket\ benefit\ perk|free\ galop\ ticket\ benefits\ perk|staff\ galop\ ticket\ benefits\ program|staff\ galop\ ticket\ benefit\ plan|staff\ galop\ ticket\ benefits\ plan|staff\ galop\ ticket\ benefit\ package|staff\ galop\ ticket\ benefits\ package|staff\ galop\ ticket\ benefit\ scheme|staff\ galop\ ticket\ benefits\ scheme|staff\ galop\ ticket\ benefit\ perk|staff\ galop\ ticket\ benefits\ perk|employee\ galop\ ticket\ benefits\ plan|employee\ galop\ ticket\ benefit\ package|employee\ galop\ ticket\ benefits\ package|employee\ galop\ ticket\ benefit\ scheme|employee\ galop\ ticket\ benefits\ scheme|employee\ galop\ ticket\ benefit\ perk|employee\ galop\ ticket\ benefits\ perk|monthly\ galop\ ticket\ benefit\ scheme|monthly\ galop\ ticket\ benefits\ scheme|monthly\ galop\ ticket\ benefit\ perk|monthly\ galop\ ticket\ benefits\ perk|annual\ galop\ ticket\ benefits\ program|annual\ galop\ ticket\ benefits\ plan|annual\ galop\ ticket\ benefits\ package|annual\ galop\ ticket\ benefit\ scheme|annual\ galop\ ticket\ benefits\ scheme|annual\ galop\ ticket\ benefit\ perk|annual\ galop\ ticket\ benefits\ perk|generous\ galop\ ticket\ benefits\ plan|generous\ galop\ ticket\ benefits\ package|generous\ galop\ ticket\ benefit\ scheme|generous\ galop\ ticket\ benefits\ scheme|generous\ galop\ ticket\ benefit\ perk|generous\ galop\ ticket\ benefits\ perk|paid\ galop\ ticket\ benefit\ program|paid\ galop\ ticket\ benefits\ program|paid\ galop\ ticket\ benefit\ plan|paid\ galop\ ticket\ benefits\ plan|paid\ galop\ ticket\ benefit\ package|paid\ galop\ ticket\ benefits\ package|paid\ galop\ ticket\ benefit\ scheme|paid\ galop\ ticket\ benefits\ scheme|paid\ galop\ ticket\ benefit\ perk|paid\ galop\ ticket\ benefits\ perk|includes\ galop\ ticket\ benefits\ program|includes\ galop\ ticket\ benefit\ plan|includes\ galop\ ticket\ benefits\ plan|includes\ galop\ ticket\ benefit\ package|includes\ galop\ ticket\ benefits\ package|includes\ galop\ ticket\ benefit\ scheme|includes\ galop\ ticket\ benefits\ scheme|includes\ galop\ ticket\ benefit\ perk|includes\ galop\ ticket\ benefits\ perk|with\ galop\ ticket\ benefit\ program|with\ galop\ ticket\ benefits\ program|with\ galop\ ticket\ benefit\ plan|with\ galop\ ticket\ benefits\ plan|with\ galop\ ticket\ benefit\ package|with\ galop\ ticket\ benefits\ package|with\ galop\ ticket\ benefit\ scheme|with\ galop\ ticket\ benefits\ scheme|with\ galop\ ticket\ benefit\ perk|with\ galop\ ticket\ benefits\ perk|galop\ ticket\ benefit\ for\ fiances|galop\ ticket\ benefits\ for\ fiances|galop\ ticket\ benefit\ for\ fiancees|galop\ ticket\ benefits\ for\ fiancees|galop\ ticket\ benefit\ for\ roommates|galop\ ticket\ benefits\ for\ roommates|galop\ ticket\ benefit\ for\ housemates|galop\ ticket\ benefits\ for\ housemates|galop\ ticket\ benefit\ for\ neighbors|galop\ ticket\ benefits\ for\ neighbors|galop\ ticket\ benefit\ for\ neighbours|galop\ ticket\ benefits\ for\ neighbours|galop\ ticket\ benefit\ for\ guests|galop\ ticket\ benefits\ for\ guests|galop\ ticket\ benefit\ for\ visitors|galop\ ticket\ benefits\ for\ visitors|galop\ ticket\ benefit\ lounge|galop\ ticket\ benefits\ lounge|galop\ ticket\ benefit\ room|galop\ ticket\ benefits\ room|galop\ ticket\ benefit\ space|galop\ ticket\ benefits\ space|galop\ ticket\ benefit\ area|galop\ ticket\ benefits\ area|galop\ ticket\ benefit\ zone|galop\ ticket\ benefits\ zone|galop\ ticket\ benefit\ corner|galop\ ticket\ benefits\ corner|galop\ ticket\ benefit\ hub|galop\ ticket\ benefits\ hub|galop\ ticket\ benefit\ club|galop\ ticket\ benefits\ club|galop\ ticket\ benefit\ \$4000|galop\ ticket\ benefits\ \$4000|galop\ ticket\ benefit\ worth\ \$4000|galop\ ticket\ benefits\ worth\ \$4000|galop\ ticket\ benefit\ up\ to\ \$4000|galop\ ticket\ benefits\ up\ to\ \$4000|galop\ ticket\ benefit\ \$725|galop\ ticket\ benefits\ \$725|galop\ ticket\ benefit\ \$775|galop\ ticket\ benefits\ \$775|galop\ ticket\ benefit\ every\ fortnight|galop\ ticket\ benefits\ every\ fortnight|galop\ ticket\ benefit\ fortnightly|galop\ ticket\ benefits\ fortnightly|galop\ ticket\ benefit\ biweekly|galop\ ticket\ benefits\ biweekly|galop\ ticket\ benefit\ every\ two\ weeks|galop\ ticket\ benefits\ every\ two\ weeks|galop\ ticket\ benefit\ every\ two\ months|galop\ ticket\ benefits\ every\ two\ months|galop\ ticket\ benefit\~|galop\ ticket\ benefits\~|galop\ ticket\ benefit\*|galop\ ticket\ benefits\*|galop\ ticket\ benefit\ for\ landlords|galop\ ticket\ benefits\ for\ landlords|galop\ ticket\ benefit\ for\ landladies|galop\ ticket\ benefits\ for\ landladies|galop\ ticket\ benefit\ for\ tenants|galop\ ticket\ benefits\ for\ tenants|galop\ ticket\ benefit\ for\ renters|galop\ ticket\ benefits\ for\ renters|galop\ ticket\ benefit\ for\ homeowners|galop\ ticket\ benefits\ for\ homeowners|galop\ ticket\ benefit\ for\ residents|galop\ ticket\ benefits\ for\ residents|galop\ ticket\ benefit\ for\ occupants|galop\ ticket\ benefits\ for\ occupants|galop\ ticket\ benefit\ for\ dwellers|galop\ ticket\ benefits\ for\ dwellers|galop\ ticket\ benefit\ for\ lodgers|galop\ ticket\ benefits\ for\ lodgers|galop\ ticket\ benefit\ for\ boarders|galop\ ticket\ benefits\ for\ boarders|galop\ ticket\ benefit\ arena|galop\ ticket\ benefits\ arena|galop\ ticket\ benefit\ stadium|galop\ ticket\ benefits\ stadium|galop\ ticket\ benefit\ venue|galop\ ticket\ benefits\ venue|galop\ ticket\ benefit\ campus|galop\ ticket\ benefits\ campus|galop\ ticket\ benefit\ facility|galop\ ticket\ benefits\ facility|galop\ ticket\ benefit\ complex|galop\ ticket\ benefits\ complex|galop\ ticket\ benefit\ pavilion|galop\ ticket\ benefits\ pavilion|galop\ ticket\ benefit\ terrace|galop\ ticket\ benefits\ terrace|galop\ ticket\ benefit\ balcony|galop\ ticket\ benefits\ balcony|galop\ ticket\ benefit\ deck|galop\ ticket\ benefits\ deck|galop\ ticket\ benefit\ patio|galop\ ticket\ benefits\ patio|galop\ ticket\ benefit\ \$4500|galop\ ticket\ benefits\ \$4500|galop\ ticket\ benefit\ worth\ \$4500|galop\ ticket\ benefits\ worth\ \$4500|galop\ ticket\ benefit\ up\ to\ \$4500|galop\ ticket\ benefits\ up\ to\ \$4500|galop\ ticket\ benefit\ \$825|galop\ ticket\ benefits\ \$825|galop\ ticket\ benefit\ \$875|galop\ ticket\ benefits\ \$875|galop\ ticket\ benefit\ each\ quarter|galop\ ticket\ benefits\ each\ quarter|galop\ ticket\ benefit\ per\ quarter|galop\ ticket\ benefits\ per\ quarter|galop\ ticket\ benefit\ every\ semester|galop\ ticket\ benefits\ every\ semester|galop\ ticket\ benefit\ each\ semester|galop\ ticket\ benefits\ each\ semester|galop\ ticket\ benefit\ per\ semester|galop\ ticket\ benefits\ per\ semester|galop\ ticket\ benefit\ every\ trimester|galop\ ticket\ benefits\ every\ trimester|galop\ ticket\ benefit\^|galop\ ticket\ benefits\^|galop\ ticket\ benefit\#|galop\ ticket\ benefits\#|galop\ ticket\ benefit@|galop\ ticket\ benefits@|•galop\ ticket\ benefit|•galop\ ticket\ benefits|\*\ galop\ ticket\ benefit|\*\ galop\ ticket\ benefits|>\ galop\ ticket\ benefit|>\ galop\ ticket\ benefits|—\ galop\ ticket\ benefit|—\ galop\ ticket\ benefits|–\ galop\ ticket\ benefit|–\ galop\ ticket\ benefits|enjoy\ galop\ ticket\ benefit|enjoy\ galop\ ticket\ benefits|enjoy\ galop\ ticket\ benefit\ program|enjoy\ galop\ ticket\ benefits\ program|get\ galop\ ticket\ benefit|get\ galop\ ticket\ benefits|get\ galop\ ticket\ benefit\ program|get\ galop\ ticket\ benefits\ program|receive\ galop\ ticket\ benefit|receive\ galop\ ticket\ benefits|receive\ galop\ ticket\ benefit\ program|receive\ galop\ ticket\ benefits\ program|offering\ galop\ ticket\ benefit|offering\ galop\ ticket\ benefits|offering\ galop\ ticket\ benefit\ program|offering\ galop\ ticket\ benefits\ program|providing\ galop\ ticket\ benefit|providing\ galop\ ticket\ benefits|providing\ galop\ ticket\ benefit\ program|providing\ galop\ ticket\ benefits\ program|featuring\ galop\ ticket\ benefit|featuring\ galop\ ticket\ benefits|featuring\ galop\ ticket\ benefit\ program|featuring\ galop\ ticket\ benefits\ program|galop\ ticket\ benefit\ \&\ rewards|galop\ ticket\ benefits\ \&\ rewards|galop\ ticket\ benefit\ \+\ rewards|galop\ ticket\ benefits\ \+\ rewards|galop\ ticket\ benefit\ \&\ savings|galop\ ticket\ benefits\ \&\ savings|galop\ ticket\ benefit\ \+\ savings|galop\ ticket\ benefits\ \+\ savings|galop\ ticket\ benefit\ \&\ discounts|galop\ ticket\ benefits\ \&\ discounts|galop\ ticket\ benefit\ \+\ discounts|galop\ ticket\ benefits\ \+\ discounts|‹galop\ ticket\ benefit›|‹galop\ ticket\ benefits›|„galop\ ticket\ benefit“|„galop\ ticket\ benefits“|〈galop\ ticket\ benefit〉|〈galop\ ticket\ benefits〉|​galop\ ticket\ benefit|​galop\ ticket\ benefits|galop\ ticket\ benefit​|galop\ ticket\ benefits​|⁠galop\ ticket\ benefit|⁠galop\ ticket\ benefits|galop\ ticket\ benefit⁠|galop\ ticket\ benefits⁠|﻿galop\ ticket\ benefit|﻿galop\ ticket\ benefits|galop\ ticket\ benefit﻿|galop\ ticket\ benefits﻿|great\ galop\ ticket\ benefit|great\ galop\ ticket\ benefits|great\ galop\ ticket\ benefit\ program|discounted\ galop\ ticket\ benefit|discounted\ galop\ ticket\ benefits|discounted\ galop\ ticket\ benefit\ program|employer\-paid\ galop\ ticket\ benefit|employer\-paid\ galop\ ticket\ benefits|employer\-paid\ galop\ ticket\ benefit\ program|company\-paid\ galop\ ticket\ benefit|company\-paid\ galop\ ticket\ benefits|company\-paid\ galop\ ticket\ benefit\ program|exclusive\ galop\ ticket\ benefit|exclusive\ galop\ ticket\ benefits|exclusive\ galop\ ticket\ benefit\ program|premium\ galop\ ticket\ benefit|premium\ galop\ ticket\ benefits|premium\ galop\ ticket\ benefit\ program|galop\ ticket\ benefit\ after\ probation|galop\ ticket\ benefits\ after\ probation|galop\ ticket\ benefit\ for\ part\-time\ employees|galop\ ticket\ benefits\ for\ part\-time\ employees|galop\ ticket\ benefit\ for\ full\-time\ employees|galop\ ticket\ benefits\ for\ full\-time\ employees|galop\ ticket\ benefit\?\?|galop\ ticket\ benefits\?\?|galop\ ticket\ benefits!\?|galop\ ticket\ benefit\ for\ customers|galop\ ticket\ benefits\ for\ customers|galop\ ticket\ benefit\ for\ clients|galop\ ticket\ benefits\ for\ clients|galop\ ticket\ benefits\ for\ members|galop\ ticket\ benefit\ for\ subscribers|galop\ ticket\ benefits\ for\ subscribers|galop\ ticket\ benefit\ for\ patrons|galop\ ticket\ benefits\ for\ patrons|galop\ ticket\ benefit\ for\ shoppers|galop\ ticket\ benefits\ for\ shoppers|galop\ ticket\ benefit\ for\ buyers|galop\ ticket\ benefits\ for\ buyers|galop\ ticket\ benefit\ for\ users|galop\ ticket\ benefits\ for\ users|galop\ ticket\ benefit\ studio|galop\ ticket\ benefits\ studio|galop\ ticket\ benefit\ gymnasium|galop\ ticket\ benefits\ gymnasium|galop\ ticket\ benefit\ courtyard|galop\ ticket\ benefits\ courtyard|galop\ ticket\ benefit\ garden|galop\ ticket\ benefits\ garden|galop\ ticket\ benefit\ rooftop|galop\ ticket\ benefits\ rooftop|galop\ ticket\ benefit\ clubhouse|galop\ ticket\ benefits\ clubhouse|galop\ ticket\ benefit\ lodge|galop\ ticket\ benefits\ lodge|galop\ ticket\ benefit\ resort|galop\ ticket\ benefits\ resort|galop\ ticket\ benefit\ \$5000|galop\ ticket\ benefits\ \$5000|galop\ ticket\ benefit\ worth\ \$5000|galop\ ticket\ benefits\ worth\ \$5000|galop\ ticket\ benefit\ up\ to\ \$5000|galop\ ticket\ benefits\ up\ to\ \$5000|galop\ ticket\ benefit\ \$925|galop\ ticket\ benefits\ \$925|galop\ ticket\ benefit\ \$975|galop\ ticket\ benefits\ \$975|galop\ ticket\ benefit\ per\ annum|galop\ ticket\ benefits\ per\ annum|galop\ ticket\ benefit\ each\ trimester|galop\ ticket\ benefits\ each\ trimester|galop\ ticket\ benefit\ per\ trimester|galop\ ticket\ benefits\ per\ trimester|galop\ ticket\ benefit\ every\ academic\ year|galop\ ticket\ benefits\ every\ academic\ year|galop\ ticket\ benefit\ each\ academic\ year|galop\ ticket\ benefits\ each\ academic\ year|claim\ galop\ ticket\ benefit|claim\ galop\ ticket\ benefits|redeem\ galop\ ticket\ benefit|redeem\ galop\ ticket\ benefits|unlock\ galop\ ticket\ benefit|unlock\ galop\ ticket\ benefits|access\ galop\ ticket\ benefit|access\ galop\ ticket\ benefits|explore\ galop\ ticket\ benefit|explore\ galop\ ticket\ benefits|discover\ galop\ ticket\ benefit|discover\ galop\ ticket\ benefits|galop\ ticket\ benefit\ \&\ bonuses|galop\ ticket\ benefits\ \&\ bonuses|galop\ ticket\ benefit\ \+\ bonuses|galop\ ticket\ benefits\ \+\ bonuses|galop\ ticket\ benefit\ \&\ offers|galop\ ticket\ benefits\ \&\ offers|galop\ ticket\ benefit\ \+\ offers|galop\ ticket\ benefits\ \+\ offers|galop\ ticket\ benefit\ \&\ deals|galop\ ticket\ benefits\ \&\ deals|galop\ ticket\ benefit\ \+\ deals|galop\ ticket\ benefits\ \+\ deals|《galop\ ticket\ benefit》|《galop\ ticket\ benefits》|「galop\ ticket\ benefit」|「galop\ ticket\ benefits」|【galop\ ticket\ benefit】|【galop\ ticket\ benefits】|galop\ ticket\ benefit%|galop\ ticket\ benefits%|amazing\ galop\ ticket\ benefit|amazing\ galop\ ticket\ benefits|amazing\ galop\ ticket\ benefit\ program|wonderful\ galop\ ticket\ benefit|wonderful\ galop\ ticket\ benefits|wonderful\ galop\ ticket\ benefit\ program|outstanding\ galop\ ticket\ benefit|outstanding\ galop\ ticket\ benefits|outstanding\ galop\ ticket\ benefit\ program|exceptional\ galop\ ticket\ benefit|exceptional\ galop\ ticket\ benefits|exceptional\ galop\ ticket\ benefit\ program|special\ galop\ ticket\ benefit|special\ galop\ ticket\ benefits|special\ galop\ ticket\ benefit\ program|unique\ galop\ ticket\ benefit|unique\ galop\ ticket\ benefits|unique\ galop\ ticket\ benefit\ program|\$200\ galop\ ticket\ benefit|\$200\ galop\ ticket\ benefits|\$500\ galop\ ticket\ benefit|\$500\ galop\ ticket\ benefits|galop\ ticket\ benefit\ up\ to\ \$500|galop\ ticket\ benefits\ up\ to\ \$500|galop\ ticket\ benefit\ on\ fridays|galop\ ticket\ benefits\ on\ fridays|galop\ ticket\ benefit\ on\ weekends|galop\ ticket\ benefits\ on\ weekends|galop\ ticket\ benefit\ every\ friday|galop\ ticket\ benefit\ each\ friday|galop\ ticket\ benefit\ for\ athletes|galop\ ticket\ benefits\ for\ athletes|galop\ ticket\ benefit\ for\ players|galop\ ticket\ benefits\ for\ players|galop\ ticket\ benefit\ for\ coaches|galop\ ticket\ benefits\ for\ coaches|galop\ ticket\ benefit\ for\ referees|galop\ ticket\ benefits\ for\ referees|galop\ ticket\ benefit\ for\ spectators|galop\ ticket\ benefits\ for\ spectators|galop\ ticket\ benefit\ for\ fans|galop\ ticket\ benefits\ for\ fans|galop\ ticket\ benefit\ for\ supporters|galop\ ticket\ benefits\ for\ supporters|galop\ ticket\ benefit\ field|galop\ ticket\ benefits\ field|galop\ ticket\ benefit\ court|galop\ ticket\ benefits\ court|galop\ ticket\ benefit\ pitch|galop\ ticket\ benefits\ pitch|galop\ ticket\ benefit\ rink|galop\ ticket\ benefits\ rink|galop\ ticket\ benefit\ pool|galop\ ticket\ benefits\ pool|galop\ ticket\ benefit\ track|galop\ ticket\ benefits\ track|galop\ ticket\ benefit\ trail|galop\ ticket\ benefits\ trail|galop\ ticket\ benefit\ beach|galop\ ticket\ benefits\ beach|galop\ ticket\ benefit\ \$5500|galop\ ticket\ benefits\ \$5500|galop\ ticket\ benefit\ worth\ \$5500|galop\ ticket\ benefits\ worth\ \$5500|galop\ ticket\ benefit\ up\ to\ \$5500|galop\ ticket\ benefits\ up\ to\ \$5500|galop\ ticket\ benefit\ \$1025|galop\ ticket\ benefits\ \$1025|galop\ ticket\ benefit\ \$1075|galop\ ticket\ benefits\ \$1075|galop\ ticket\ benefit\ each\ season|galop\ ticket\ benefits\ each\ season|galop\ ticket\ benefit\ per\ season|galop\ ticket\ benefits\ per\ season|galop\ ticket\ benefit\ every\ term|galop\ ticket\ benefits\ every\ term|galop\ ticket\ benefit\ each\ term|galop\ ticket\ benefits\ each\ term|galop\ ticket\ benefit\ per\ term|galop\ ticket\ benefits\ per\ term|join\ galop\ ticket\ benefit|join\ galop\ ticket\ benefits|try\ galop\ ticket\ benefit|try\ galop\ ticket\ benefits|book\ galop\ ticket\ benefit|book\ galop\ ticket\ benefits|reserve\ galop\ ticket\ benefit|reserve\ galop\ ticket\ benefits|schedule\ galop\ ticket\ benefit|schedule\ galop\ ticket\ benefits|attend\ galop\ ticket\ benefit|attend\ galop\ ticket\ benefits|galop\ ticket\ benefit\ \&\ prizes|galop\ ticket\ benefits\ \&\ prizes|galop\ ticket\ benefit\ \+\ prizes|galop\ ticket\ benefits\ \+\ prizes|galop\ ticket\ benefit\ \&\ gifts|galop\ ticket\ benefits\ \&\ gifts|galop\ ticket\ benefit\ \+\ gifts|galop\ ticket\ benefits\ \+\ gifts|galop\ ticket\ benefit\ \&\ treats|galop\ ticket\ benefits\ \&\ treats|galop\ ticket\ benefit\ \+\ treats|galop\ ticket\ benefits\ \+\ treats|〔galop\ ticket\ benefit〕|〔galop\ ticket\ benefits〕|『galop\ ticket\ benefit』|『galop\ ticket\ benefits』|galop\ ticket\ benefit_|galop\ ticket\ benefits_|galop\ ticket\ benefit>|galop\ ticket\ benefits>|our\ weekly\ galop\ ticket\ benefit|our\ weekly\ galop\ ticket\ benefits|our\ monthly\ galop\ ticket\ benefit|our\ monthly\ galop\ ticket\ benefits|galop\ ticket\ benefits\ of\ \$75|weekly\ galop\ ticket\ benefits\ package|galop\ ticket\ benefit\ for\ casual\ staff|galop\ ticket\ benefits\ for\ casual\ staff|galop\ ticket\ benefit\ for\ agency\ staff|galop\ ticket\ benefits\ for\ agency\ staff|galop\ ticket\ benefit\ for\ associates|galop\ ticket\ benefits\ for\ associates|galop\ ticket\ benefit\ for\ consultants|galop\ ticket\ benefits\ for\ consultants|galop\ ticket\ benefit\ for\ bar\ staff|galop\ ticket\ benefits\ for\ bar\ staff|galop\ ticket\ benefit\ for\ leadership|galop\ ticket\ benefits\ for\ leadership|galop\ ticket\ benefit\ for\ supervisors|galop\ ticket\ benefits\ for\ supervisors|galop\ ticket\ benefit\ of\ 200\ dollars|galop\ ticket\ benefits\ of\ 200\ dollars|galop\ ticket\ benefit\ for\ employees\ only|galop\ ticket\ benefits\ for\ employees\ only|galop\ ticket\ benefit\ up\ to\ \$50|galop\ ticket\ benefits\ up\ to\ \$50|galop\ ticket\ benefit\ \$50|galop\ ticket\ benefits\ \$50|galop\ ticket\ benefit\ \-\ free|galop\ ticket\ benefits\ \-\ free|galop\ ticket\ benefit\ starting\ now|galop\ ticket\ benefits\ starting\ now|unlimited\ galop\ ticket\ benefit|unlimited\ galop\ ticket\ benefits|unlimited\ galop\ ticket\ benefit\ program|full\ galop\ ticket\ benefit|full\ galop\ ticket\ benefits|full\ galop\ ticket\ benefit\ program|comprehensive\ galop\ ticket\ benefit|comprehensive\ galop\ ticket\ benefits|comprehensive\ galop\ ticket\ benefit\ program|onsite\ galop\ ticket\ benefit|onsite\ galop\ ticket\ benefits|onsite\ galop\ ticket\ benefit\ program|on\-site\ galop\ ticket\ benefit|on\-site\ galop\ ticket\ benefits|on\-site\ galop\ ticket\ benefit\ program|galop\ ticket\ benefit\ programme|galop\ ticket\ benefits\ programme|galop\ ticket\ benefit\ programmes|galop\ ticket\ benefit\ \(annual\)|galop\ ticket\ benefits\ \(annual\)|galop\ ticket\ benefit\ covered|galop\ ticket\ benefits\ covered|galop\ ticket\ benefit\ upon\ joining|galop\ ticket\ benefits\ upon\ joining|galop\ ticket\ benefit\ on\ joining|galop\ ticket\ benefit\ when\ you\ join|galop\ ticket\ benefit\ program:|galop\ ticket\ benefit\ program\?|galop\ ticket\ benefits\ program:|\*\*galop\ ticket\ benefit\ program\*\*|\*galop\ ticket\ benefit\ program\*|galop\ ticket\ benefit\ deals|galop\ ticket\ benefit\ offers|galop\ ticket\ benefits\ deals|galop\ ticket\ benefits\ offers|galop\ ticket\ benefit\ included\?|galop\ ticket\ benefits\ included\?|galop\ ticket\ benefit\ guaranteed|galop\ ticket\ benefits\ guaranteed|galop\ ticket\ benefit\ on\ us|galop\ ticket\ benefits\ on\ us|galop\ ticket\ benefit\ too|galop\ ticket\ benefits\ too|galop\ ticket\ benefit\ in\ pay|galop\ ticket\ benefits\ in\ pay|galop\ ticket\ benefit\ \(level\ 2\)|galop\ ticket\ benefits\ \(level\ 2\)|galop\ ticket\ benefit\ level\ 2|galop\ ticket\ benefits\ level\ 2|galop\ ticket\ benefit\ \(level\ 3\)|galop\ ticket\ benefit\ level\ 3|galop\ ticket\ benefit\ \(optional\)|galop\ ticket\ benefits\ \(optional\)|galop\ ticket\ benefit\ \(voluntary\)|galop\ ticket\ benefits\ \(voluntary\)|galop\ ticket\ benefit\ \(elective\)|galop\ ticket\ benefits\ \(elective\)|galop\ ticket\ benefit\ \(extra\)|galop\ ticket\ benefits\ \(extra\)|galop\ ticket\ benefit\ \(bonus\)|galop\ ticket\ benefits\ \(bonus\)|galop\ ticket\ benefit\ \(additional\)|galop\ ticket\ benefits\ \(additional\)|galop\ ticket\ benefit\ \(available\)|galop\ ticket\ benefits\ \(available\)|galop\ ticket\ benefit\ \(offered\)|galop\ ticket\ benefits\ \(offered\)|galop\ ticket\ benefit\ \(provided\)|galop\ ticket\ benefits\ \(provided\)|galop\ ticket\ benefit\ \(complimentary\)|galop\ ticket\ benefits\ \(complimentary\)|galop\ ticket\ benefit\ \(free\ of\ charge\)|galop\ ticket\ benefits\ \(free\ of\ charge\)|galop\ ticket\ benefit\ \(at\ no\ cost\)|galop\ ticket\ benefits\ \(at\ no\ cost\)|galop\ ticket\ benefit\ \(where\ applicable\)|galop\ ticket\ benefits\ \(where\ applicable\)|galop\ ticket\ benefit\ \(subject\ to\ availability\)|galop\ ticket\ benefits\ \(subject\ to\ availability\)|galop\ ticket\ benefit\ \(terms\ apply\)|galop\ ticket\ benefits\ \(terms\ apply\)|galop\ ticket\ benefit\ optional|galop\ ticket\ benefits\ optional|optional\ galop\ ticket\ benefit|optional\ galop\ ticket\ benefits|galop\ ticket\ optional\ benefit|galop\ ticket\ optional\ benefits|galop\ ticket\ benefit\ as\ an\ extra|galop\ ticket\ benefits\ as\ an\ extra|galop\ ticket\ benefit\ as\ a\ bonus|galop\ ticket\ benefits\ as\ a\ bonus|galop\ ticket\ benefit\ where\ applicable|galop\ ticket\ benefits\ where\ applicable|galop\ ticket\ benefit\ subject\ to\ availability|galop\ ticket\ benefits\ subject\ to\ availability|galop\ ticket\ benefit\ terms\ apply|galop\ ticket\ benefits\ terms\ apply|galop\ ticket\ benefit\ at\ no\ extra\ cost|galop\ ticket\ benefits\ at\ no\ extra\ cost|galop\ ticket\ benefit\ free\ of\ charge|galop\ ticket\ benefits\ free\ of\ charge|galop\ ticket\ benefit\ at\ no\ charge|galop\ ticket\ benefits\ at\ no\ charge|galop\ ticket\ benefit\ as\ part\ of\ compensation|galop\ ticket\ benefits\ as\ part\ of\ compensation|galop\ ticket\ benefit\ available\ now|galop\ ticket\ benefits\ available\ now|galop\ ticket\ benefit\ to\ employees|galop\ ticket\ benefits\ to\ employees|galop\ ticket\ benefit\ offering|galop\ ticket\ benefits\ offering|galop\ ticket\ benefit\ as\ well|galop\ ticket\ benefits\ as\ well|galop\ ticket\ benefit\ daily|galop\ ticket\ benefits\ daily|galop\ ticket\ benefit\ at\ work|galop\ ticket\ benefits\ at\ work|galop\ ticket\ benefit\ on\ site|galop\ ticket\ benefits\ on\ site|galop\ ticket\ benefit\ program\ at\ work|galop\ ticket\ benefit\ program\ on\ site|galop\ ticket\ benefit—included|galop\ ticket\ benefits—included|galop\ ticket\ benefit\ \&\ program|galop\ ticket\ benefits\ \&\ program|galop\ ticket\ benefit\ \(no\ cost\)|galop\ ticket\ benefits\ \(no\ cost\)|galop\ ticket\ benefit\ for\ the\ season|galop\ ticket\ benefits\ for\ the\ season|galop\ ticket\ benefit\ annual|galop\ ticket\ benefits\ annual|eligible\ for\ galop\ ticket\ benefit|eligible\ for\ galop\ ticket\ benefits|galop\ ticket\ benefit\ eligible|galop\ ticket\ benefits\ eligible|free\ galop\ ticket\ benefit\ \(optional\)|free\ galop\ ticket\ benefits\ \(optional\)|galop\ ticket\ benefit\ \(perk\)|galop\ ticket\ benefits\ \(perk\)|galop\ ticket\ benefit\ \(yearly\)|galop\ ticket\ benefits\ \(yearly\)|galop\ ticket\ benefit\ \(seasonal\)|galop\ ticket\ benefits\ \(seasonal\)|galop\ ticket\ benefit\ \(unlimited\)|galop\ ticket\ benefits\ \(unlimited\)|galop\ ticket\ benefit\ \(for\ all\)|galop\ ticket\ benefits\ \(for\ all\)|galop\ ticket\ benefit\ \(season\)|galop\ ticket\ benefits\ \(season\)|galop\ ticket\ benefit\ for\ cousin|galop\ ticket\ benefits\ for\ cousin|galop\ ticket\ benefit\ for\ son|galop\ ticket\ benefits\ for\ son|galop\ ticket\ benefit\ for\ daughter|galop\ ticket\ benefits\ for\ daughter|galop\ ticket\ benefit\ for\ brother|galop\ ticket\ benefits\ for\ brother|galop\ ticket\ benefit\ for\ sister|galop\ ticket\ benefits\ for\ sister|galop\ ticket\ benefit\ for\ husband|galop\ ticket\ benefits\ for\ husband|galop\ ticket\ benefit\ for\ wife|galop\ ticket\ benefits\ for\ wife|galop\ ticket\ benefit\ for\ niece|galop\ ticket\ benefits\ for\ niece|galop\ ticket\ benefit\ for\ nephew|galop\ ticket\ benefits\ for\ nephew|galop\ ticket\ benefit\ for\ uncle|galop\ ticket\ benefits\ for\ uncle|galop\ ticket\ benefit\ for\ aunt|galop\ ticket\ benefits\ for\ aunt|galop\ ticket\ benefit\ for\ grandchild|galop\ ticket\ benefits\ for\ grandchild|galop\ ticket\ benefit\ for\ sibling|galop\ ticket\ benefits\ for\ sibling|galop\ ticket\ benefit\ for\ parent|galop\ ticket\ benefits\ for\ parent|galop\ ticket\ benefit\ for\ mother|galop\ ticket\ benefits\ for\ mother|galop\ ticket\ benefit\ for\ father|galop\ ticket\ benefits\ for\ father|galop\ ticket\ benefit\ for\ child|galop\ ticket\ benefits\ for\ child|galop\ ticket\ benefit\ for\ spouse|galop\ ticket\ benefits\ for\ spouse|galop\ ticket\ benefit\ for\ partner|galop\ ticket\ benefits\ for\ partner|galop\ ticket\ benefit\ for\ dependent|galop\ ticket\ benefits\ for\ dependent|galop\ ticket\ benefit\ for\ retiree|galop\ ticket\ benefits\ for\ retiree|galop\ ticket\ benefit\ for\ veteran|galop\ ticket\ benefits\ for\ veteran|galop\ ticket\ benefit\ for\ senior|galop\ ticket\ benefits\ for\ senior|galop\ ticket\ benefit\ for\ grandparent|galop\ ticket\ benefits\ for\ grandparent|galop\ ticket\ benefit\ for\ toddler|galop\ ticket\ benefits\ for\ toddler|galop\ ticket\ benefit\ for\ infant|galop\ ticket\ benefits\ for\ infant|galop\ ticket\ benefit\ for\ baby|galop\ ticket\ benefits\ for\ baby|galop\ ticket\ benefit\ for\ teen|galop\ ticket\ benefits\ for\ teen|galop\ ticket\ benefit\ for\ teenager|galop\ ticket\ benefits\ for\ teenager|galop\ ticket\ benefit\ for\ adult|galop\ ticket\ benefits\ for\ adult|galop\ ticket\ benefit\ for\ woman|galop\ ticket\ benefits\ for\ woman|galop\ ticket\ benefit\ for\ man|galop\ ticket\ benefits\ for\ man|galop\ ticket\ benefit\ for\ girl|galop\ ticket\ benefits\ for\ girl|galop\ ticket\ benefit\ for\ boy|galop\ ticket\ benefits\ for\ boy|galop\ ticket\ benefit\ for\ your\ family|galop\ ticket\ benefits\ for\ your\ family|galop\ ticket\ benefit\ for\ family|galop\ ticket\ benefits\ for\ family|galop\ ticket\ benefit\ for\ your\ friends|galop\ ticket\ benefits\ for\ your\ friends|galop\ ticket\ benefit\ program\ included|galop\ ticket\ benefits\ program\ included|galop\ ticket\ benefit\ package\ included|galop\ ticket\ benefits\ package\ included|galop\ ticket\ benefit\ plan\ included|galop\ ticket\ benefits\ plan\ included|galop\ ticket\ benefit\ for\ coworkers|galop\ ticket\ benefits\ for\ coworkers|galop\ ticket\ benefit\ for\ co\-workers|galop\ ticket\ benefits\ for\ co\-workers|galop\ ticket\ benefit\ for\ coworker|galop\ ticket\ benefits\ for\ coworker|galop\ ticket\ benefit\ tomorrow|galop\ ticket\ benefits\ tomorrow|galop\ ticket\ benefit\ forever|galop\ ticket\ benefits\ forever|galop\ ticket\ benefit\ plus|galop\ ticket\ benefits\ plus|galop\ ticket\ benefit\ tonight|galop\ ticket\ benefits\ tonight|galop\ ticket\ benefit\ always|galop\ ticket\ benefits\ always|galop\ ticket\ benefit\ gym|galop\ ticket\ benefits\ gym|galop\ ticket\ benefit\ \(gym\)|galop\ ticket\ benefits\ \(gym\)|galop\ ticket\ benefit\ for\ friend|galop\ ticket\ benefits\ for\ friend|galop\ ticket\ benefit\ for\ friends|galop\ ticket\ benefits\ for\ friends|galop\ ticket\ benefit\ for\ grandma|galop\ ticket\ benefits\ for\ grandma|galop\ ticket\ benefit\ for\ grandpa|galop\ ticket\ benefits\ for\ grandpa|galop\ ticket\ benefit\ for\ roommate|galop\ ticket\ benefits\ for\ roommate|galop\ ticket\ benefit\ for\ boyfriend|galop\ ticket\ benefits\ for\ boyfriend|galop\ ticket\ benefit\ for\ girlfriend|galop\ ticket\ benefits\ for\ girlfriend|galop\ ticket\ benefit\ of\ \$650|galop\ ticket\ benefits\ of\ \$650|galop\ ticket\ benefit\ worth\ \$650|galop\ ticket\ benefits\ worth\ \$650|galop\ ticket\ benefit\ up\ to\ \$650|galop\ ticket\ benefits\ up\ to\ \$650|galop\ ticket\ benefit\ \$650|galop\ ticket\ benefits\ \$650|galop\ ticket\ benefit\ of\ \$750|galop\ ticket\ benefits\ of\ \$750|galop\ ticket\ benefit\ worth\ \$750|galop\ ticket\ benefits\ worth\ \$750|galop\ ticket\ benefit\ up\ to\ \$750|galop\ ticket\ benefits\ up\ to\ \$750|galop\ ticket\ benefit\ \$750|galop\ ticket\ benefits\ \$750|galop\ ticket\ benefit\ of\ \$850|galop\ ticket\ benefits\ of\ \$850|galop\ ticket\ benefit\ worth\ \$850|galop\ ticket\ benefits\ worth\ \$850|galop\ ticket\ benefit\ up\ to\ \$850|galop\ ticket\ benefits\ up\ to\ \$850|galop\ ticket\ benefit\ \$850|galop\ ticket\ benefits\ \$850|galop\ ticket\ benefit\ \(pool\)|galop\ ticket\ benefits\ \(pool\)|galop\ ticket\ benefit\ \(court\)|galop\ ticket\ benefits\ \(court\)|galop\ ticket\ benefit\ \(field\)|galop\ ticket\ benefits\ \(field\)|galop\ ticket\ benefit\ \(track\)|galop\ ticket\ benefits\ \(track\)|galop\ ticket\ benefit\ \(rink\)|galop\ ticket\ benefits\ \(rink\)|galop\ ticket\ benefit\ \(studio\)|galop\ ticket\ benefits\ \(studio\)|galop\ ticket\ benefit"|galop\ ticket\ benefits"|galop\ ticket\ benefit'|galop\ ticket\ benefits'|galop\ ticket\ benefit\]|galop\ ticket\ benefits\]|galop\ ticket\ benefit\}|galop\ ticket\ benefits\}|galop\ ticket\ benefit”|galop\ ticket\ benefits”|galop\ ticket\ benefit’|galop\ ticket\ benefits’|galop\ ticket\ benefit»|galop\ ticket\ benefits»|employer\ galop\ ticket\ benefit|employer\ galop\ ticket\ benefits|galop\ ticket\ benefit\ paid|galop\ ticket\ benefits\ paid|galop\ ticket\ benefit\ quarterly|galop\ ticket\ benefits\ quarterly|galop\ ticket\ benefit\ 2x\ a\ month|galop\ ticket\ benefits\ 2x\ a\ month|galop\ ticket\ benefit\ 2x\ per\ month|galop\ ticket\ benefits\ 2x\ per\ month|galop\ ticket\ benefit\ 2x\ monthly|galop\ ticket\ benefits\ 2x\ monthly|\-\ galop\ ticket\ benefit|\-\ galop\ ticket\ benefits|•\ galop\ ticket\ benefit|•\ galop\ ticket\ benefits|·\ galop\ ticket\ benefit|·\ galop\ ticket\ benefits|galop\ ticket\ benefit\ —|galop\ ticket\ benefits\ —|galop\ ticket\ benefit\ •|galop\ ticket\ benefits\ •|galop\ ticket\ benefit\ \(sauna\)|galop\ ticket\ benefits\ \(sauna\)|galop\ ticket\ benefit\ \(spa\)|galop\ ticket\ benefits\ \(spa\)|galop\ ticket\ benefit\ sauna|galop\ ticket\ benefits\ sauna|galop\ ticket\ benefit\ spa|galop\ ticket\ benefits\ spa|galop\ ticket\ benefit\ for\ pets|galop\ ticket\ benefits\ for\ pets|galop\ ticket\ benefit\ for\ pet|galop\ ticket\ benefits\ for\ pet|galop\ ticket\ benefit\ plus\ perks|galop\ ticket\ benefits\ plus\ perks|galop\ ticket\ benefit\ plus\ benefits|galop\ ticket\ benefits\ plus\ benefits|galop\ ticket\ benefit\ plus\ extras|galop\ ticket\ benefits\ plus\ extras|galop\ ticket\ benefit\ plus\ rewards|galop\ ticket\ benefits\ plus\ rewards|galop\ ticket\ benefit\ plus\ bonuses|galop\ ticket\ benefits\ plus\ bonuses|galop\ ticket\ benefit\ of\ \$450|galop\ ticket\ benefits\ of\ \$450|galop\ ticket\ benefit\ worth\ \$450|galop\ ticket\ benefits\ worth\ \$450|galop\ ticket\ benefit\ up\ to\ \$450|galop\ ticket\ benefits\ up\ to\ \$450|galop\ ticket\ benefit\ \$450|galop\ ticket\ benefits\ \$450|galop\ ticket\ benefit\ of\ \$550|galop\ ticket\ benefits\ of\ \$550|galop\ ticket\ benefit\ worth\ \$550|galop\ ticket\ benefits\ worth\ \$550|galop\ ticket\ benefit\ up\ to\ \$550|galop\ ticket\ benefits\ up\ to\ \$550|galop\ ticket\ benefit\ \$550|galop\ ticket\ benefits\ \$550|galop\ ticket\ benefit\ of\ \$350|galop\ ticket\ benefits\ of\ \$350|galop\ ticket\ benefit\ worth\ \$350|galop\ ticket\ benefits\ worth\ \$350|galop\ ticket\ benefit\ up\ to\ \$350|galop\ ticket\ benefits\ up\ to\ \$350|galop\ ticket\ benefit\ \$350|galop\ ticket\ benefits\ \$350|\$350\ galop\ ticket\ benefit|\$350\ galop\ ticket\ benefits|up\ to\ \$350\ galop\ ticket\ benefit|up\ to\ \$350\ galop\ ticket\ benefits|galop\ ticket\ benefit\ of\ \$1050|galop\ ticket\ benefits\ of\ \$1050|galop\ ticket\ benefit\ worth\ \$1050|galop\ ticket\ benefits\ worth\ \$1050|galop\ ticket\ benefit\ up\ to\ \$1050|galop\ ticket\ benefits\ up\ to\ \$1050|galop\ ticket\ benefit\ \$1050|galop\ ticket\ benefits\ \$1050|\$1050\ galop\ ticket\ benefit|\$1050\ galop\ ticket\ benefits|up\ to\ \$1050\ galop\ ticket\ benefit|up\ to\ \$1050\ galop\ ticket\ benefits|galop\ ticket\ benefit\ for\ dogs|galop\ ticket\ benefits\ for\ dogs|galop\ ticket\ benefit\ for\ cats|galop\ ticket\ benefits\ for\ cats|galop\ ticket\ benefit\ for\ pet\ owners|galop\ ticket\ benefits\ for\ pet\ owners|galop\ ticket\ benefit\ \(dogs\)|galop\ ticket\ benefits\ \(dogs\)|galop\ ticket\ benefit\ \(cats\)|galop\ ticket\ benefits\ \(cats\)|galop\ ticket\ benefit\ 3x\ a\ month|galop\ ticket\ benefits\ 3x\ a\ month|galop\ ticket\ benefit\ 3x\ per\ month|galop\ ticket\ benefits\ 3x\ per\ month|galop\ ticket\ benefit\ 3x\ monthly|galop\ ticket\ benefits\ 3x\ monthly|galop\ ticket\ benefit\ twice\ per\ month|galop\ ticket\ benefits\ twice\ per\ month|galop\ ticket\ benefit\ once\ per\ month|galop\ ticket\ benefits\ once\ per\ month|galop\ ticket\ benefit\ for\ teams|galop\ ticket\ benefits\ for\ teams|galop\ ticket\ benefit\ for\ the\ teams|galop\ ticket\ benefits\ for\ the\ teams|galop\ ticket\ benefit\ payment|galop\ ticket\ benefits\ payment|galop\ ticket\ benefit\ payments|galop\ ticket\ benefits\ payments|galop\ ticket\ benefit\ contribution|galop\ ticket\ benefits\ contribution|galop\ ticket\ benefit\ contributions|galop\ ticket\ benefits\ contributions|galop\ ticket\ benefit\ program\ \$400|galop\ ticket\ benefits\ program\ \$400|galop\ ticket\ benefit\ package\ \$400|galop\ ticket\ benefits\ package\ \$400|galop\ ticket\ benefit\ plan\ \$400|galop\ ticket\ benefits\ plan\ \$400|galop\ ticket\ benefit\ program\ worth\ \$400|galop\ ticket\ benefits\ program\ worth\ \$400|galop\ ticket\ benefit\ package\ worth\ \$400|galop\ ticket\ benefits\ package\ worth\ \$400|free\ galop\ ticket\ benefit\ \$400|free\ galop\ ticket\ benefits\ \$400|galop\ ticket\ benefit\ for\ staff\?|galop\ ticket\ benefits\ for\ staff\?|galop\ ticket\ benefit\ for\ employees\?|galop\ ticket\ benefits\ for\ employees\?|galop\ ticket\ benefit\ for\ staff:|galop\ ticket\ benefits\ for\ staff:|galop\ ticket\ benefit\ for\ employees:|galop\ ticket\ benefits\ for\ employees:|galop\ ticket\ benefit\ for\ team\?|galop\ ticket\ benefits\ for\ team\?|galop\ ticket\ benefit\ for\ teams\?|galop\ ticket\ benefits\ for\ teams\?|galop\ ticket\ benefits\ for\ directors|galop\ ticket\ benefits\ on\ joining|the\ galop\ ticket\ benefits\ for\ employees|galop\ ticket\ benefits\ package\ provided|galop\ ticket\ benefits\ for\ gig\ workers|galop\ ticket\ benefits\ worth\ \$200|galop\ ticket\ benefits\ program\ on\ site|galop\ ticket\ benefit\ \$250|galop\ ticket\ benefit\ for\ ferrets|galop\ ticket\ benefits\ for\ ferrets|galop\ ticket\ benefit\ administration|galop\ ticket\ benefits\ administration|galop\ ticket\ benefit\ provided\ monthly|galop\ ticket\ benefits\ provided\ monthly|galop\ ticket\ benefits\ for\ nurses|galop\ ticket\ benefits\ for\ drivers|galop\ ticket\ benefit\ for\ all\ nurses|galop\ ticket\ benefits\ for\ all\ nurses|galop\ ticket\ benefit\ of\ \$12345|galop\ ticket\ benefits\ of\ \$12345|galop\ ticket\ benefit\ worth\ \$12345|galop\ ticket\ benefits\ worth\ \$12345|galop\ ticket\ benefit\ up\ to\ \$12345|galop\ ticket\ benefits\ up\ to\ \$12345|galop\ ticket\ benefit\ \$12345|galop\ ticket\ benefits\ \$12345|\$12345\ galop\ ticket\ benefit|\$12345\ galop\ ticket\ benefits|up\ to\ \$12345\ galop\ ticket\ benefit|up\ to\ \$12345\ galop\ ticket\ benefits|a\ galop\-ticket\-benefits|a\ galop\-ticket\-benefit\ program|a\ galop\-ticket\-benefits\ program|a\ galop\-ticket\-benefit\ plan|a\ galop\-ticket\-benefits\ plan|a\ galop\-ticket\-benefit\ package|a\ galop\-ticket\-benefits\ package|the\ galop\-ticket\-benefit\ program|the\ galop\-ticket\-benefits\ program|the\ galop\-ticket\-benefit\ plan|the\ galop\-ticket\-benefits\ plan|the\ galop\-ticket\-benefit\ package|the\ galop\-ticket\-benefits\ package|complimentary\ galop\ ticket\ benefit\ for\ volunteers|complimentary\ galop\ ticket\ benefits\ for\ volunteers|complimentary\ galop\ ticket\ benefit\ for\ dependents|complimentary\ galop\ ticket\ benefits\ for\ dependents|complimentary\ galop\ ticket\ benefit\ for\ staff|complimentary\ galop\ ticket\ benefits\ for\ staff|complimentary\ galop\ ticket\ benefit\ for\ employees|complimentary\ galop\ ticket\ benefits\ for\ employees|complimentary\ galop\-ticket\-benefit|complimentary\ galop\-ticket\-benefits|yearly\ galop\ ticket\ benefit\ for\ volunteers|yearly\ galop\ ticket\ benefits\ for\ volunteers|yearly\ galop\ ticket\ benefit\ for\ dependents|yearly\ galop\ ticket\ benefits\ for\ dependents|yearly\ galop\ ticket\ benefit\ for\ staff|yearly\ galop\ ticket\ benefits\ for\ staff|yearly\ galop\ ticket\ benefit\ for\ employees|yearly\ galop\ ticket\ benefits\ for\ employees|yearly\ galop\-ticket\-benefit|yearly\ galop\-ticket\-benefits|galop\ ticket\ benefit\ for\ all\ volunteers|galop\ ticket\ benefits\ for\ all\ volunteers|galop\ ticket\ benefit\ for\ all\ dependents|galop\ ticket\ benefits\ for\ all\ dependents|galop\ ticket\ benefit\ program\ for\ volunteers|galop\ ticket\ benefits\ program\ for\ volunteers|galop\ ticket\ benefit\ program\ for\ dependents|galop\ ticket\ benefits\ program\ for\ dependents|galop\ ticket\ benefit\ plan\ for\ volunteers|galop\ ticket\ benefits\ plan\ for\ volunteers|galop\ ticket\ benefit\ plan\ for\ dependents|galop\ ticket\ benefits\ plan\ for\ dependents|the\ galop\ ticket\-benefit|free\ galop\-ticket\-benefit|free\ galop\-ticket\-benefits|monthly\ galop\-ticket\-benefit|monthly\ galop\-ticket\-benefits|our\ galop\-ticket\-benefit|our\ galop\-ticket\-benefits|your\ galop\-ticket\-benefit|your\ galop\-ticket\-benefits|with\ galop\-ticket\-benefit|with\ galop\-ticket\-benefits|includes\ galop\-ticket\-benefit|includes\ galop\-ticket\-benefits|includes\ a\ galop\-ticket\-benefit|includes\ a\ galop\-ticket\-benefits|includes\ the\ galop\-ticket\-benefit|includes\ the\ galop\-ticket\-benefits|with\ a\ galop\-ticket\-benefit|with\ a\ galop\-ticket\-benefits|with\ the\ galop\-ticket\-benefit|with\ the\ galop\-ticket\-benefits|free\ galop\ ticket\-benefit|free\ galop\ ticket\-benefits|monthly\ galop\ ticket\-benefit|monthly\ galop\ ticket\-benefits|our\ galop\ ticket\-benefit|our\ galop\ ticket\-benefits|galop\-ticket\-benefit\ program|galop\-ticket\-benefits\ program|free\ galop\-ticket\-benefit\ program|monthly\ galop\-ticket\-benefit\ program|galop\-ticket\-benefit\ plan|galop\-ticket\-benefits\ plan|free\ galop\-ticket\-benefit\ plan|monthly\ galop\-ticket\-benefit\ plan|galop\-ticket\-benefit\ package|galop\-ticket\-benefits\ package|free\ galop\-ticket\-benefit\ package|monthly\ galop\-ticket\-benefit\ package|\(galop\-ticket\-benefit\)|\(galop\-ticket\-benefits\)|\(galop\ ticket\ benefits\)|\(galop\-ticket\ benefit\)|\(galop\-ticket\ benefits\)|galop\-ticket\-benefit\.\.\.|galop\-ticket\-benefits\.\.\.|excellent\ galop\ ticket\ benefit|excellent\ galop\ ticket\ benefits|excellent\ galop\-ticket\-benefit|excellent\ galop\-ticket\-benefits|generous\ galop\-ticket\-benefit|generous\ galop\-ticket\-benefits|a\ generous\ galop\ ticket\ benefit|a\ generous\ galop\ ticket\ benefits|a\ generous\ galop\-ticket\-benefit|a\ generous\ galop\-ticket\-benefits|the\ generous\ galop\ ticket\ benefit|the\ generous\ galop\ ticket\ benefits|the\ generous\ galop\-ticket\-benefit|the\ generous\ galop\-ticket\-benefits|great\ galop\-ticket\-benefit|great\ galop\-ticket\-benefits|fantastic\ galop\ ticket\ benefit|fantastic\ galop\ ticket\ benefits|fantastic\ galop\-ticket\-benefit|fantastic\ galop\-ticket\-benefits|amazing\ galop\-ticket\-benefit|amazing\ galop\-ticket\-benefits|superb\ galop\ ticket\ benefit|superb\ galop\ ticket\ benefits|superb\ galop\-ticket\-benefit|superb\ galop\-ticket\-benefits|outstanding\ galop\-ticket\-benefit|outstanding\ galop\-ticket\-benefits|incredible\ galop\ ticket\ benefit|incredible\ galop\ ticket\ benefits|incredible\ galop\-ticket\-benefit|incredible\ galop\-ticket\-benefits|galop\ ticket\ benefit\ provided\ to\ staff|galop\ ticket\ benefits\ provided\ to\ staff|galop\ ticket\ benefit\ provided\ to\ employees|galop\ ticket\ benefits\ provided\ to\ employees|galop\ ticket\ benefit\ provided\ to\ all\ staff|galop\ ticket\ benefits\ provided\ to\ all\ staff|galop\ ticket\ benefit\ provided\ to\ all\ employees|galop\ ticket\ benefits\ provided\ to\ all\ employees|galop\ ticket\ benefit\ on\ offer|galop\ ticket\ benefits\ on\ offer|galop\ ticket\ benefit\ after\ 30\ days|galop\ ticket\ benefits\ after\ 30\ days|galop\ ticket\ benefit\ after\ 60\ days|galop\ ticket\ benefits\ after\ 60\ days|galop\ ticket\ benefit\ after\ 90\ days|galop\ ticket\ benefits\ after\ 90\ days|galop\ ticket\ benefit\ after\ 3\ months|galop\ ticket\ benefits\ after\ 3\ months|galop\ ticket\ benefit\ after\ six\ months|galop\ ticket\ benefits\ after\ six\ months|galop\ ticket\ benefits\ worth\ \$500|galop\ ticket\ benefits\ worth\ \$100|galop\ ticket\ benefit\ valued\ at\ \$500|galop\ ticket\ benefits\ valued\ at\ \$500|galop\ ticket\ benefit\ worth\ 500|galop\ ticket\ benefits\ worth\ 500|galop\ ticket\ benefit\ worth\ 500\ dollars|galop\ ticket\ benefits\ worth\ 500\ dollars|a\ galop\ ticket\ benefit\ on\ offer|the\ galop\ ticket\ benefit\ on\ offer|galop﻿ticket﻿benefit|galop﻿ticket﻿benefits|galop\ ticket﻿benefit|galop\ ticket﻿benefits|galop﻿ticket\ benefit|plus\ a\ galop\ ticket\ benefit|plus\ a\ galop\ ticket\ benefits|plus\ a\ galop\-ticket\-benefit|plus\ a\ galop\-ticket\-benefits|also\ a\ galop\ ticket\ benefit|also\ a\ galop\ ticket\ benefits|also\ a\ galop\-ticket\-benefit|also\ a\ galop\-ticket\-benefits|plus\ the\ galop\ ticket\ benefit|plus\ the\ galop\ ticket\ benefits|plus\ the\ galop\-ticket\-benefit|plus\ the\ galop\-ticket\-benefits|also\ the\ galop\ ticket\ benefit|also\ the\ galop\ ticket\ benefits|also\ the\ galop\-ticket\-benefit|also\ the\ galop\-ticket\-benefits|plus\ galop\-ticket\-benefit|plus\ galop\-ticket\-benefits|also\ galop\-ticket\-benefit|also\ galop\-ticket\-benefits|galop\ ticket\ benefit\ worth\ up\ to\ \$500|galop\ ticket\ benefits\ worth\ up\ to\ \$500|galop\ ticket\ benefit\ worth\ up\ to\ \$100|galop\ ticket\ benefits\ worth\ up\ to\ \$100|galop\ ticket\ benefit\ worth\ up\ to\ \$250|galop\ ticket\ benefits\ worth\ up\ to\ \$250|galop\ ticket\ benefit\ worth\ up\ to\ \$1000|galop\ ticket\ benefits\ worth\ up\ to\ \$1000|galop\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|galop\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|galop\ ticket\ benefit\ on\ offer\ now|galop\ ticket\ benefits\ on\ offer\ now|galop\ ticket\ benefit\ after\ three\ months|galop\ ticket\ benefits\ after\ three\ months|galop\ ticket\ benefit\ after\ 6\ months|galop\ ticket\ benefits\ after\ 6\ months|galop\ ticket\ benefit\ after\ one\ year|galop\ ticket\ benefits\ after\ one\ year|galop\ ticket\ benefit\ after\ 1\ year|galop\ ticket\ benefits\ after\ 1\ year|galop\ ticket\ benefit\ after\ 12\ months|galop\ ticket\ benefits\ after\ 12\ months|galop\ ticket\ benefit\ from\ day\ 1|galop\ ticket\ benefits\ from\ day\ 1|galop\ ticket\ benefit\ starting\ day\ one|galop\ ticket\ benefits\ starting\ day\ one|galop\ ticket\ benefit\ after\ 90\ days\ of\ employment|galop\ ticket\ benefits\ after\ 90\ days\ of\ employment|galop\ ticket\ benefit\ provided\ to\ all\ team\ members|galop\ ticket\ benefits\ provided\ to\ all\ team\ members|galop\ ticket\ benefits\ for\ all\ team\ members|a\ galop\ ticket\ benefit\ worth\ \$500|the\ galop\ ticket\ benefit\ worth\ \$500|a\ galop\ ticket\ benefits\ on\ offer|the\ galop\ ticket\ benefits\ on\ offer|a\ galop\ ticket\ benefit\ on\ offer\ now|the\ galop\ ticket\ benefit\ on\ offer\ now|plus\ a\ galop\ ticket\ benefit\ program|also\ a\ galop\ ticket\ benefit\ program|galop\ ticket\ benefit\ program\ on\ offer|galop\ ticket\ benefits\ program\ on\ offer|galop\ ticket\ benefit\ perk\ on\ offer|galop\ ticket\ benefits\ perk\ on\ offer|galop\ ticket\ benefit\ etc|galop\ ticket\ benefits\ etc|galop\ ticket\ benefit\ etc\.|galop\ ticket\ benefits\ etc\.|galop\ ticket\ benefit\ provided!|galop\ ticket\ benefits\ provided!|galop\ ticket\ benefit\ as\ standard|galop\ ticket\ benefits\ as\ standard|galop\ ticket\ benefit\ included\ now|galop\ ticket\ benefits\ included\ now|galop\ ticket\ benefit\ included\ daily|galop\ ticket\ benefits\ included\ daily|galop\ ticket\ benefit\ included\ weekly|galop\ ticket\ benefits\ included\ weekly|galop\ ticket\ benefit\ included\ monthly|galop\ ticket\ benefits\ included\ monthly|galop\ ticket\ benefit\ included\ today|galop\ ticket\ benefits\ included\ today|galop\ ticket\ benefit\ provided\ now|galop\ ticket\ benefits\ provided\ now|galop\ ticket\ benefit\ provided\ daily|galop\ ticket\ benefits\ provided\ daily|galop\ ticket\ benefit\ provided\ today|galop\ ticket\ benefits\ provided\ today|a\ galop\ ticket\ benefit!|a\ galop\ ticket\ benefits!|the\ galop\ ticket\ benefit!|a\ galop\ ticket\ benefit\ included\ now|the\ galop\ ticket\ benefit\ included\ now|a\ galop\ ticket\ benefit\ etc|the\ galop\ ticket\ benefit\ etc|galop\-ticket\-benefit\ etc|galop\-ticket\-benefits\ etc|galop\-ticket\-benefit\ included\ now|galop\-ticket\-benefits\ included\ now|galop\ ticket\ benefit\ upon\ hire|galop\ ticket\ benefits\ upon\ hire|galop\ ticket\ benefit\ on\ hire|galop\ ticket\ benefits\ on\ hire|galop\ ticket\ benefit\ at\ hire|galop\ ticket\ benefits\ at\ hire|galop\ ticket\ benefit\ upon\ hiring|galop\ ticket\ benefits\ upon\ hiring|galop\ ticket\ benefit\ when\ hired|galop\ ticket\ benefits\ when\ hired|galop\ ticket\ benefit\ after\ hiring|galop\ ticket\ benefits\ after\ hiring|galop\ ticket\ benefit\ upon\ starting|galop\ ticket\ benefits\ upon\ starting|galop\ ticket\ benefit\ on\ starting|galop\ ticket\ benefits\ on\ starting|galop\ ticket\ benefit\ upon\ joining\ us|galop\ ticket\ benefits\ upon\ joining\ us|galop\ ticket\ benefit\ upon\ employment|galop\ ticket\ benefits\ upon\ employment|galop\ ticket\ benefit\ on\ employment|galop\ ticket\ benefits\ on\ employment|galop\ ticket\ benefit\ from\ hire|galop\ ticket\ benefits\ from\ hire|galop\ ticket\ benefit\ upon\ onboarding|galop\ ticket\ benefits\ upon\ onboarding|galop\ ticket\ benefit\ after\ onboarding|galop\ ticket\ benefits\ after\ onboarding|galop\ ticket\ benefit\ upon\ acceptance|galop\ ticket\ benefits\ upon\ acceptance|galop\ ticket\ benefit\ on\ acceptance|galop\ ticket\ benefits\ on\ acceptance|a\ galop\ ticket\ benefit\ upon\ hire|the\ galop\ ticket\ benefit\ upon\ hire|galop\-ticket\-benefit\ upon\ hire|galop\-ticket\-benefits\ upon\ hire|galop\ ticket\ benefit\ effective\ immediately|galop\ ticket\ benefits\ effective\ immediately|galop\ ticket\ benefit\ effective\ on\ hire|galop\ ticket\ benefits\ effective\ on\ hire|galop\ ticket\ benefit\ effective\ upon\ hire|galop\ ticket\ benefits\ effective\ upon\ hire|galop\ ticket\ benefit\ starting\ immediately|galop\ ticket\ benefits\ starting\ immediately|galop\ ticket\ benefit\ available\ immediately|galop\ ticket\ benefits\ available\ immediately|galop\ ticket\ benefit\ from\ the\ start|galop\ ticket\ benefits\ from\ the\ start|galop\ ticket\ benefit\ right\ away|galop\ ticket\ benefits\ right\ away|galop\ ticket\ benefit\ on\ day\ one|galop\ ticket\ benefits\ on\ day\ one|galop\ ticket\ benefit\ from\ your\ first\ day|galop\ ticket\ benefits\ from\ your\ first\ day|galop\ ticket\ benefit\ on\ your\ first\ day|galop\ ticket\ benefits\ on\ your\ first\ day|galop\ ticket\ benefit\ from\ your\ start\ date|galop\ ticket\ benefits\ from\ your\ start\ date|galop\ ticket\ benefit\ on\ your\ start\ date|galop\ ticket\ benefits\ on\ your\ start\ date|galop\ ticket\ benefit\ upon\ your\ start\ date|galop\ ticket\ benefits\ upon\ your\ start\ date|galop\ ticket\ benefit\ effective\ day\ one|galop\ ticket\ benefits\ effective\ day\ one|galop\ ticket\ benefit\ starting\ day\ 1|galop\ ticket\ benefits\ starting\ day\ 1|galop\ ticket\ benefit\ from\ the\ first\ day|galop\ ticket\ benefits\ from\ the\ first\ day|a\ galop\ ticket\ benefit\ effective\ immediately|the\ galop\ ticket\ benefit\ effective\ immediately|galop\-ticket\-benefit\ effective\ immediately|galop\-ticket\-benefits\ effective\ immediately|galop\ ticket\ benefit\ on\ request|galop\ ticket\ benefits\ on\ request|galop\ ticket\ benefit\ upon\ request|galop\ ticket\ benefits\ upon\ request|galop\ ticket\ benefit\ by\ request|galop\ ticket\ benefits\ by\ request|galop\ ticket\ benefit\ available\ on\ request|galop\ ticket\ benefits\ available\ on\ request|galop\ ticket\ benefit\ available\ upon\ request|galop\ ticket\ benefits\ available\ upon\ request|galop\ ticket\ benefit\ on\ demand|galop\ ticket\ benefits\ on\ demand|galop\ ticket\ benefit\ upon\ demand|galop\ ticket\ benefits\ upon\ demand|galop\ ticket\ benefit\ by\ demand|galop\ ticket\ benefits\ by\ demand|galop\ ticket\ benefit\ available\ on\ demand|galop\ ticket\ benefits\ available\ on\ demand|galop\ ticket\ benefit\ when\ requested|galop\ ticket\ benefits\ when\ requested|galop\ ticket\ benefit\ if\ requested|galop\ ticket\ benefits\ if\ requested|galop\ ticket\ benefit\ as\ requested|galop\ ticket\ benefits\ as\ requested|galop\ ticket\ benefit\ on\ application|galop\ ticket\ benefits\ on\ application|galop\ ticket\ benefit\ upon\ application|galop\ ticket\ benefits\ upon\ application|galop\ ticket\ benefit\ by\ application|galop\ ticket\ benefits\ by\ application|galop\ ticket\ benefit\ when\ you\ apply|galop\ ticket\ benefits\ when\ you\ apply|a\ galop\ ticket\ benefit\ on\ request|the\ galop\ ticket\ benefit\ on\ request|galop\-ticket\-benefit\ on\ request|galop\-ticket\-benefits\ on\ request|galop\ ticket\ benefit\ tax\-free|galop\ ticket\ benefits\ tax\-free|galop\ ticket\ benefit\ tax\ free|galop\ ticket\ benefits\ tax\ free|galop\ ticket\ benefit\ pre\-tax|galop\ ticket\ benefits\ pre\-tax|galop\ ticket\ benefit\ post\-tax|galop\ ticket\ benefits\ post\-tax|galop\ ticket\ benefit\ after\ tax|galop\ ticket\ benefits\ after\ tax|galop\ ticket\ benefit\ before\ tax|galop\ ticket\ benefits\ before\ tax|galop\ ticket\ benefit\ tax\ exempt|galop\ ticket\ benefits\ tax\ exempt|galop\ ticket\ benefit\ tax\-exempt|galop\ ticket\ benefits\ tax\-exempt|galop\ ticket\ benefit\ grossed\ up|galop\ ticket\ benefits\ grossed\ up|galop\ ticket\ benefit\ net\ of\ tax|galop\ ticket\ benefits\ net\ of\ tax|galop\ ticket\ benefit\ tax\ advantaged|galop\ ticket\ benefits\ tax\ advantaged|galop\ ticket\ benefit\ tax\-advantaged|galop\ ticket\ benefits\ tax\-advantaged|galop\ ticket\ benefit\ with\ tax\ relief|galop\ ticket\ benefits\ with\ tax\ relief|galop\ ticket\ benefit\ including\ tax\ relief|galop\ ticket\ benefits\ including\ tax\ relief|galop\ ticket\ benefit\ tax\ deductible|galop\ ticket\ benefits\ tax\ deductible|galop\ ticket\ benefit\ tax\-deductible|galop\ ticket\ benefits\ tax\-deductible|a\ galop\ ticket\ benefit\ tax\-free|the\ galop\ ticket\ benefit\ tax\-free|galop\-ticket\-benefit\ tax\-free|galop\-ticket\-benefits\ tax\-free)[.!)]?$/.test(x));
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
