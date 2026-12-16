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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:cosplay\ credit\ benefit|cosplay\ credit\ benefit\ program|cosplay\ credit\ provided\ benefit|cosplay\ credit\ allowance\ benefit|cosplay\ credit\ stipend\ benefit|cosplay\ credit\ coverage\ benefit|cosplay\ credit\ perk\ benefit\ program|cosplay\ credit\ access\ benefit\ program|cosplay\ credit\ benefit\ provided|employee\ cosplay\ credit\ benefit|cosplay\ credit\ benefit\ program\ provided|cosplay\ credit\ benefits|cosplay\ credit\ benefit\ included|cosplay\ credit\ benefit\ package|includes\ cosplay\ credit\ benefit|free\ cosplay\ credit\ benefit|cosplay\ credit\ benefit\-program|cosplay\-credit\ benefit\-program|cosplay\ credit\ benefit\ plan|cosplay\ credit\ benefit\ offered|cosplay\ credit\ benefits\ program|cosplay\ credit\-benefit|cosplay\-credit\ benefit|cosplay\-credit\-benefit|cosplay\ credit\-benefit\ program|cosplay\ credit\ benefits\ package|employee\ cosplay\ credit\ benefits|cosplay\ credit\ benefits\ included|cosplay\-credit\ benefits|cosplay\ credit\ benefits\ plan|cosplay\ credit\ benefits\ offered|includes\ cosplay\ credit\ benefits|free\ cosplay\ credit\ benefits|a\ cosplay\ credit\ benefit|the\ cosplay\ credit\ benefit|\(cosplay\ credit\ benefit\)|cosplay\ credit\ benefit\?|cosplay\ credit\ benefit:|cosplay\ credit\ benefits\ program\ provided|cosplay–credit\ benefit|a\ cosplay\ credit\ benefits|the\ cosplay\ credit\ benefits|free\ cosplay\ credit\ benefits\ program|includes\ cosplay\ credit\ benefit\ program|free\ cosplay\ credit\ benefit\ program|cosplay\ credit\ benefit\ available|cosplay\ credit\ benefits\ available|employee\ cosplay\ credit\ benefits\ program|our\ cosplay\ credit\ benefit|with\ cosplay\ credit\ benefit|cosplay\ credit–benefit|cosplay\ credit\ benefit\ for\ employees|cosplay\ credit\ benefits\ for\ employees|cosplay\ credit\ benefit\ for\ all\ employees|cosplay\ credit\ benefit\ for\ staff|cosplay\ credit\ benefits\ for\ staff|cosplay\ credit\ benefit\ for\ all\ staff|cosplay\ credit\ benefits\ for\ all\ staff|cosplay—credit\ benefit|cosplay\ credit—benefit|cosplay—credit\ benefits|cosplay\ credit—benefits|cosplay–credit\ benefits|cosplay\ credit–benefits|cosplay\ credit\-benefits|cosplay\-credit\-benefits|cosplay\ credit\-benefits\ program|cosplay\-credit\ benefits\ program|cosplay\ credit\ benefits\ for\ all\ employees|cosplay\-credit\ benefit\ program|cosplay\-credit\ benefit\ plan|cosplay\-credit\ benefits\ plan|cosplay\ credit\ benefit\ programs|cosplay\ credit\ benefits\ programs|cosplay\ credit\ benefits\-program|cosplay–credit\ benefit\ program|cosplay—credit\ benefit\ program|a\ cosplay\ credit\ benefit\ program|the\ cosplay\ credit\ benefit\ program|a\ cosplay\ credit\ benefits\ program|cosplay–credit–benefit|cosplay–credit–benefits|cosplay—credit—benefit|cosplay\ credit\ benefit\ for\ team|cosplay\ credit\ benefits\ for\ team|cosplay\ credit\ benefit\ for\ the\ team|cosplay\ credit\ benefits\ for\ the\ team|including\ cosplay\ credit\ benefit|including\ cosplay\ credit\ benefits|includes\ a\ cosplay\ credit\ benefit|includes\ the\ cosplay\ credit\ benefit|including\ a\ cosplay\ credit\ benefit|including\ the\ cosplay\ credit\ benefit|your\ cosplay\ credit\ benefit|cosplay\ credit\ benefit\ packages|cosplay\ credit\ benefit\ plans|cosplay\ credit\ benefits\ packages|cosplay\ credit\ benefits\ plans|cosplay\ credit\ benefit\ for\ everyone|cosplay\ credit\ benefits\ for\ everyone|cosplay\ credit\ benefit\ for\ members|cosplay\ credit\ benefit\ for\ workers|cosplay—credit—benefits|cosplay\ credit\ benefit\ for\ team\ members|cosplay\ credit\ benefits\ for\ team\ members|cosplay\ credit\ benefit\ for\ colleagues|cosplay\ credit\ benefits\ for\ colleagues|cosplay\ credit\ benefit\ for\ teammates|cosplay\ credit\ benefits\ for\ teammates|cosplay\ credit\ benefits\ for\ workers|cosplay\ credit\ benefit\ for\ all\ workers|cosplay\ credit\ benefit\ for\ personnel|cosplay\ credit\ benefits\ for\ personnel|cosplay\ credit\ benefits\ for\ all\ workers|cosplay\ credit\ benefit\ for\ all\ teammates|cosplay\ credit\ benefit\ for\ all\ personnel|cosplay\ credit\ benefits\ for\ all\ members|cosplay\ credit\ benefit\ for\ all\ members|cosplay\ credit\ benefit\ program\ for\ employees|cosplay\ credit\ benefits\ program\ for\ employees|cosplay\ credit\ benefit\ plan\ for\ staff|cosplay\ credit\ benefits\ plan\ for\ staff|cosplay\ credit\ benefit\ program\ for\ staff|cosplay\ credit\ benefit\ plan\ for\ employees|cosplay\ credit\ benefits\ program\ for\ staff|cosplay\ credit\ benefits\ plan\ for\ employees|cosplay\ credit\ benefit\ for\ our\ staff|cosplay\ credit\ benefits\ for\ our\ staff|cosplay\ credit\ benefit\ for\ our\ team|cosplay\ credit\ benefits\ for\ our\ team|cosplay\ credit\ benefit\ for\ our\ employees|employee\ cosplay\ credit\ benefit\ program|employee\ cosplay\ credit\ benefit\ plan|employees\ cosplay\ credit\ benefit\ program|staff\ cosplay\ credit\ benefit\ program|monthly\ cosplay\ credit\ benefit|monthly\ cosplay\ credit\ benefits|monthly\ cosplay\ credit\ benefit\ program|monthly\ cosplay\ credit\ benefits\ program|monthly\ cosplay\ credit\ benefit\ plan|monthly\ cosplay\ credit\ benefits\ plan|free\ cosplay\ credit\ benefit\ plan|free\ cosplay\ credit\ benefits\ plan|cosplay\ credit\ benefit\ plan\ provided|cosplay\ credit\ benefits\ plan\ provided|cosplay\ credit\ benefit\ package\ provided|our\ cosplay\ credit\ benefits|cosplay\-credit\ benefit\ for\ staff|cosplay\-credit\ benefits\ for\ staff|cosplay\-credit\ benefit\ for\ employees|cosplay\-credit\ benefit\ for\ team|cosplay\-credit\ benefit\ for\ all\ employees|cosplay\-credit\ benefit\ for\ all\ staff|cosplay\ credit\ benefit\ for\ contractors|cosplay\ credit\ benefits\ for\ contractors|cosplay\ credit\ benefit\ scheme|cosplay\ credit\ benefits\ scheme|a\ cosplay\-credit\-benefit|a\ cosplay\-credit\ benefit|a\ cosplay\ credit\-benefit|the\ cosplay\-credit\-benefit|the\ cosplay\-credit\ benefits|the\ cosplay\ credit\-benefits|the\ cosplay\-credit\-benefits|cosplay\-credit\ benefits\ programs|cosplay\-credit\-benefits\ programs|cosplay\ credit\-benefits\ programs|annual\ cosplay\ credit\ benefit|annual\ cosplay\ credit\ benefits|annual\ cosplay\ credit\ benefit\ program|annual\ cosplay\ credit\ benefit\ plan|cosplay\ credit\ benefit\ for\ interns|cosplay\ credit\ benefits\ for\ interns|cosplay\ credit\ benefit\ program\ for\ interns|generous\ cosplay\ credit\ benefit|generous\ cosplay\ credit\ benefits|cosplay\ credit\ benefit\ for\ you|cosplay\ credit\ benefits\ for\ you|with\ a\ cosplay\ credit\ benefit|with\ a\ cosplay\ credit\ benefits|cosplay\ credit\ benefit\ program\ for\ team|cosplay\ credit\ benefits\ program\ for\ team|cosplay\ credit\ benefit\ plan\ for\ team|cosplay\ credit\ benefits\ plan\ for\ team|cosplay\ credit\ benefit\ program\ for\ the\ team|cosplay\ credit\ benefit\ plan\ for\ the\ team|cosplay\ credit\ benefit\ program\ for\ our\ team|cosplay\ credit\ benefit\ plan\ for\ our\ team|cosplay\ credit\ benefit\ package\ for\ team|cosplay\ credit\ benefits\ package\ for\ team|cosplay\ credit\ benefit\ programs\ for\ team|cosplay\ credit\ benefit\ plans\ for\ team|cosplay\ credit\ benefit\ for\ new\ hires|cosplay\ credit\ benefits\ for\ new\ hires|cosplay\ credit\ benefit\ program\ for\ new\ hires|quarterly\ cosplay\ credit\ benefit|quarterly\ cosplay\ credit\ benefits|quarterly\ cosplay\ credit\ benefit\ program|quarterly\ cosplay\ credit\ benefit\ plan|cosplay\ credits\ benefit|cosplay\ credits\ benefits|cosplay\ credit\ benefit\ monthly|cosplay\ credit\ benefits\ monthly|wellness\ cosplay\ credit\ benefit|cosplay\ credit\ benefit\.\.\.|cosplay\ credit\ benefit\ program\ for\ all\ employees|cosplay\ credit\ benefit\ plan\ for\ all\ staff|cosplay\ credit\ benefit\ package\ for\ employees|cosplay\ credit\ benefit\ program\ for\ contractors|cosplay\ credit\ benefit\ scheme\ for\ employees|cosplay\ credit\ benefit\ for\ all\ team\ members|cosplay\ credit\ benefit\ available\ for\ employees|cosplay\ credit\ benefit\ included\ for\ staff|cosplay\ credit\ benefit\ stipend|cosplay\ credit\ benefit\ of\ \$100|cosplay\ credit\ benefits\ program\ for\ all\ employees|cosplay\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ cosplay\ credit\ benefit|free\ monthly\ cosplay\ credit\ benefits|monthly\ free\ cosplay\ credit\ benefit|free\ weekly\ cosplay\ credit\ benefit|free\ annual\ cosplay\ credit\ benefit|free\ quarterly\ cosplay\ credit\ benefit|weekly\ cosplay\ credit\ benefit|weekly\ cosplay\ credit\ benefits|daily\ cosplay\ credit\ benefit|daily\ cosplay\ credit\ benefits|generous\ cosplay\ credit\ benefit\ program|generous\ cosplay\ credit\ benefits\ program|generous\ cosplay\ credit\ benefit\ plan|generous\ cosplay\ credit\ benefit\ package|monthly\ cosplay\ credit\ benefit\ package|monthly\ cosplay\ credit\ benefits\ package|annual\ cosplay\ credit\ benefit\ package|quarterly\ cosplay\ credit\ benefit\ package|weekly\ cosplay\ credit\ benefit\ package|monthly\ cosplay\ credit\ stipend\ benefit|cosplay\ credit\ benefit\ entitlement|cosplay\ credit\ benefits\ entitlement|cosplay\ credit\ benefit\ offer|cosplay\ credit\ benefits\ offer|cosplay\ credit\ benefit\ perk|cosplay\ credit\ benefits\ perk|cosplay\ credit\ benefit\ available\ for\ staff|cosplay\ credit\ benefit\ \(included\)|cosplay\ credit\ benefits\ \(included\)|free\ cosplay\ credit\ benefit\ for\ staff|free\ cosplay\ credit\ benefits\ for\ staff|free\ cosplay\ credit\ benefit\ for\ employees|free\ cosplay\ credit\ benefits\ for\ employees|free\ cosplay\ credit\ benefit\ for\ team|free\ cosplay\ credit\ benefit\ for\ all\ staff|free\ cosplay\ credit\ benefit\ for\ our\ staff|free\ cosplay\ credit\ benefit\ for\ our\ team|our\ cosplay\ credit\ benefit\ program|our\ cosplay\ credit\ benefits\ program|our\ cosplay\ credit\ benefit\ plan|our\ cosplay\ credit\ benefits\ plan|our\ cosplay\ credit\ benefit\ package|our\ cosplay\ credit\ benefits\ package|your\ cosplay\ credit\ benefit\ program|your\ cosplay\ credit\ benefit\ plan|cosplay\ credit\ benefit\ for\ remote\ staff|cosplay\ credit\ benefits\ for\ remote\ staff|cosplay\ credit\ benefit\ for\ remote\ employees|cosplay\ credit\ benefits\ for\ remote\ employees|cosplay\ credit\ benefit\ for\ remote\ team|cosplay\ credit\ benefit\ for\ remote\ workers|cosplay\ credit\ benefit\ for\ remote\ team\ members|remote\ cosplay\ credit\ benefit|remote\ cosplay\ credit\ benefits|remote\ cosplay\ credit\ benefit\ program|cosplay\ credit\ benefit\ for\ hybrid\ staff|cosplay\ credit\ benefit\ for\ hybrid\ employees|hybrid\ cosplay\ credit\ benefit|cosplay\ credit\ benefit\ for\ on\-site\ staff|staff\ cosplay\ credit\ benefit|staff\ cosplay\ credit\ benefits|cosplay\ credit\ benefit\ schemes|cosplay\ credit\ benefits\ schemes|cosplay\ credit\ benefit\ of\ \$50|cosplay\ credit\ benefits\ of\ \$50|cosplay\ credit\ benefit\ of\ \$25|cosplay\ credit\ benefit\ of\ \$200|monthly\ free\ cosplay\ credit\ benefits|free\ monthly\ cosplay\ credit\ benefit\ program|with\ cosplay\ credit\ benefits|with\ the\ cosplay\ credit\ benefit|with\ the\ cosplay\ credit\ benefits|our\ cosplay\ credit\ benefit\ for\ staff|our\ cosplay\ credit\ benefits\ for\ staff|our\ cosplay\ credit\ benefit\ for\ employees|our\ cosplay\ credit\ benefit\ for\ team|your\ cosplay\ credit\ benefit\ for\ staff|cosplay\ credit\ benefits\ provided|cosplay\ credit\ benefit\ provided\ for\ staff|weekly\ cosplay\ credit\ benefit\ program|weekly\ cosplay\ credit\ benefits\ program|weekly\ cosplay\ credit\ benefit\ plan|daily\ cosplay\ credit\ benefit\ program|cosplay\ credit\ benefit\ for\ part\-timers|cosplay\ credit\ benefits\ for\ part\-timers|cosplay\ credit\ benefit\ for\ part\-time\ staff|cosplay\ credit\ benefit\ for\ full\-time\ staff|complimentary\ cosplay\ credit\ benefit|complimentary\ cosplay\ credit\ benefits|cosplay\ credit\ benefit\ for\ vendors|cosplay\ credit\ benefits\ for\ vendors|cosplay\ credit\ benefit\ onsite|cosplay\ credit\ benefits\ onsite|cosplay\ credit\ benefit\ on\-site|cosplay\ credit\ benefit\ for\ seasonal\ staff|cosplay\ credit\ benefits\ for\ seasonal\ staff|cosplay\ credit\ benefit\ for\ temporary\ staff|cosplay\ credit\ benefits\ for\ temporary\ staff|cosplay\ credit\ benefit\ for\ contract\ staff|cosplay\ credit\ benefits\ for\ contract\ staff|cosplay\ credit\ benefits\ for\ on\-site\ staff|cosplay\ credit\ benefits\ for\ on\-site\ employees|cosplay\ credit\ benefits\ for\ hybrid\ staff|cosplay\ credit\ benefits\ for\ hybrid\ employees|cosplay\ credit\ benefit\ for\ hybrid\ team|cosplay\ credit\ benefits\ for\ hybrid\ team|cosplay\ credit\ benefits\ for\ remote\ workers|cosplay\ credit\ benefit\ for\ on\-site\ team|cosplay\ credit\ benefits\ for\ on\-site\ team|cosplay\ credit\ benefit\ for\ on\-site\ workers|cosplay\ credit\ benefits\ for\ on\-site\ workers|cosplay\ credit\ benefit\ included\ for\ everyone|cosplay\ credit\ benefits\ included\ for\ everyone|cosplay\ credit\ benefit\ \(free\)|cosplay\ credit\ benefits\ \(free\)|cosplay\ credit\ benefit\ for\ seasonal\ employees|cosplay\ credit\ benefit\ for\ temporary\ employees|seasonal\ cosplay\ credit\ benefit|temporary\ cosplay\ credit\ benefit|cosplay\ credit\ benefit\ for\ seasonal\ workers|cosplay\ credit\ benefits\ for\ seasonal\ workers|cosplay\ credit\ benefit\ for\ contract\ workers|cosplay\ credit\ benefits\ for\ contract\ workers|cosplay\ credit\ benefit\ for\ hybrid\ workers|cosplay\ credit\ benefits\ for\ hybrid\ workers|cosplay\ credit\ benefit\ options|cosplay\ credit\ benefits\ options|cosplay\ credit\ benefit\ option|cosplay\ credit\ benefit\ for\ volunteers|cosplay\ credit\ benefits\ for\ volunteers|cosplay\ credit\ benefits\?|cosplay\ credit\ benefits:|cosplay\ credit\ benefits\.|cosplay\ credit\ benefits!|cosplay\ credit\ benefits\)|cosplay\ credit\ benefit\ included\ for\ all|employees\ cosplay\ credit\ benefit|employees\ cosplay\ credit\ benefits|a\ cosplay\ credit\ benefit\ for\ employees|a\ cosplay\ credit\ benefit\ for\ staff|the\ cosplay\ credit\ benefit\ for\ employees|the\ cosplay\ credit\ benefit\ for\ staff|cosplay\ credit\ benefit\ for\ the\ whole\ team|cosplay\ credit\ benefits\ for\ the\ whole\ team|cosplay\ credit\ benefit\ for\ everybody|cosplay\ credit\ benefits\ for\ everybody|paid\ cosplay\ credit\ benefit|paid\ cosplay\ credit\ benefits|cosplay\ credit\ benefit\ reimbursement|cosplay\ credit\ benefits\ reimbursement|cosplay\ credit\ benefit\ for\ new\ staff|cosplay\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ cosplay\ credit\ benefit|includes\ generous\ cosplay\ credit\ benefit|cosplay\ credit\ benefit\ for\ new\ employees|cosplay\ credit\ benefits\ for\ new\ employees|cosplay\ credit\ benefit\ for\ all|cosplay\ credit\ benefits\ for\ all|cosplay\ credit\ benefit\ for\ the\ staff|cosplay\ credit\ benefits\ for\ the\ staff|cosplay\ credit\ benefit\ for\ the\ employees|cosplay\ credit\ benefits\ for\ the\ employees|cosplay\ credit\ benefit\ for\ people|cosplay\ credit\ benefits\ for\ people|cosplay\ credit\ benefit\ for\ the\ office|cosplay\ credit\ benefits\ for\ the\ office|offers\ cosplay\ credit\ benefit|offers\ cosplay\ credit\ benefits|cosplay\ credit\ benefit\ at\ no\ cost|cosplay\ credit\ benefits\ at\ no\ cost|cosplay\ credit\ benefit\ annually|cosplay\ credit\ benefits\ annually|cosplay\ credit\ benefit\ yearly|cosplay\ credit\ benefits\ yearly|cosplay\ credit\ benefit\ for\ staff\ members|cosplay\ credit\ benefits\ for\ staff\ members|cosplay\ credit\ benefit\ of\ \$75|cosplay\ credit\ benefit\ of\ \$150|cosplay\ credit\ benefit\ of\ \$1000|yearly\ cosplay\ credit\ benefit|yearly\ cosplay\ credit\ benefits|we\ offer\ a\ cosplay\ credit\ benefit|we\ offer\ cosplay\ credit\ benefit|cosplay\ credit\ benefit\ applies|cosplay\ credit\ benefits\ apply|cosplay\ credit\ benefit\ eligibility|cosplay\ credit\ benefits\ eligibility|cosplay\ credit\ benefit\ for\ freelancers|cosplay\ credit\ benefits\ for\ freelancers|cosplay\ credit\ benefit\ for\ gig\ workers|cosplay\ credit\ benefit\ for\ shift\ workers|cosplay\ credit\ benefit\ for\ night\ staff|cosplay\ credit\ benefit\ for\ weekend\ staff|cosplay\ credit\ benefit\ for\ hourly\ staff|cosplay\ credit\ benefit\ for\ managers|cosplay\ credit\ benefit\ for\ directors|cosplay\ credit\ benefit\ for\ drivers|cosplay\ credit\ benefit\ for\ nurses|cosplay\ credit\ benefit\ for\ trainees|cosplay\ credit\ benefit\ for\ part\-time\ workers|cosplay\ credit\ benefits\ for\ part\-time\ workers|cosplay\ credit\ benefit\ for\ full\-time\ workers|cosplay\ credit\ benefits\ for\ full\-time\ workers|cosplay\ credit\ benefit\ for\ our\ contractors|cosplay\ credit\ benefits\ for\ our\ contractors|cosplay\ credit\ benefit\ of\ \$250|cosplay\ credit\ benefit\ of\ \$300|cosplay\ credit\ benefit\ worth\ \$100|cosplay\ credit\ benefit\ worth\ \$500|cosplay\ credit\ benefit\ up\ to\ \$100|cosplay\ credit\ benefits\ up\ to\ \$100|cosplay\ credit\ benefit\ \(monthly\)|cosplay\ credit\ benefits\ \(monthly\)|cosplay\ credit\ benefit\ \(remote\)|cosplay\ credit\ benefit\ \(for\ employees\)|cosplay\ credit\ benefit\ subsidy|cosplay\ credit\ benefit\ discount|cosplay\ credit\ benefit\ voucher|subsidized\ cosplay\ credit\ benefit|subsidized\ cosplay\ credit\ benefits|company\ cosplay\ credit\ benefit|company\ cosplay\ credit\ benefits|cosplay\ credit\ benefit\ –\ program|cosplay\ credit\ benefit\ –\ included|cosplay\ credit\ benefit!!|cosplay\ credit\ benefits!!|cosplay\ credit\ benefit!\?|cosplay\ credit\ benefit\ for\ students|cosplay\ credit\ benefits\ for\ students|cosplay\ credit\ benefit\ for\ learners|cosplay\ credit\ benefits\ for\ learners|cosplay\ credit\ benefit\ for\ pupils|cosplay\ credit\ benefit\ for\ teachers|cosplay\ credit\ benefit\ for\ parents|cosplay\ credit\ benefit\ for\ graduates|cosplay\ credit\ benefit\ for\ alumni|cosplay\ credit\ benefit\ for\ a\ student|student\ cosplay\ credit\ benefit|student\ cosplay\ credit\ benefits|cosplay\ credit\ benefit\ credit|cosplay\ credit\ benefits\ credit|cosplay\ credit\ benefit\ credits|cosplay\ credit\ benefit\ worth\ \$250|cosplay\ credit\ benefits\ worth\ \$250|cosplay\ credit\ benefit\ worth\ \$50|cosplay\ credit\ benefit\ worth\ \$200|cosplay\ credit\ benefit\ worth\ \$75|cosplay\ credit\ benefit\ worth\ \$150|cosplay\ credit\ benefit\ of\ \$500|cosplay\ credit\ benefits\ of\ \$500|cosplay\ credit\ benefit\ up\ to\ \$250|cosplay\ credit\ benefits\ up\ to\ \$250|cosplay\ credit\ benefit\ allowance|cosplay\ credit\ benefits\ allowance|cosplay\ credit\ benefit\ cashback|cosplay\ credit\ benefit\ rebate|cosplay\ credit\ benefit\ refund|cosplay\ credit\ benefit\-programs|cosplay\ credit\ benefits\-programs|cosplay\ credit\ benefit\-plans|cosplay\ credit\ benefit\-packages|cosplay\ credit\ benefit–program|cosplay\ credit\ benefit–programs|cosplay\ credit\ benefit–plan|cosplay\ credit\ benefit–plans|cosplay\ credit\ benefit–package|cosplay\ credit\ benefit–packages|cosplay\ credit\ benefits–program|cosplay\ credit\ benefits–programs|cosplay\ credit\ benefit—program|cosplay\ credit\ benefit—programs|cosplay\ credit\ benefit—plan|cosplay\ credit\ benefit—package|cosplay\ credit\ benefit\ \(staff\)|cosplay\ credit\ benefits\ \(staff\)|cosplay\ credit\ benefit\ \(employees\)|cosplay\ credit\ benefit\ \(team\)|cosplay\ credit\ benefit\ \(all\ staff\)|cosplay\ credit\ benefit\ \(everyone\)|cosplay\ credit\ benefit\ \(for\ staff\)|no\ cosplay\ credit\ benefit|no\ cosplay\ credit\ benefits|cosplay\ credit\ benefit\ policy|cosplay\ credit\ benefits\ policy|cosplay\ credit\ benefit\ policies|cosplay\ credit\ benefits–plan|cosplay\ credit\ benefits–plans|cosplay\ credit\ benefits–package|cosplay\ credit\ benefits–packages|cosplay\ credit\ benefits—program|cosplay\ credit\ benefits—programs|cosplay\ credit\ benefits—plan|cosplay\ credit\ benefits—plans|cosplay\ credit\ benefits—package|cosplay\ credit\ benefits—packages|cosplay\ credit\ benefit—plans|cosplay\ credit\ benefit—packages|cosplay\ credit\ benefit\-perk|cosplay\ credit\ benefit\-perks|cosplay\ credit\ benefits\-perk|cosplay\ credit\ benefit\-scheme|cosplay\ credit\ benefit\-schemes|cosplay\ credit\ benefit\-option|cosplay\ credit\ benefit\-options|cosplay\ credit\ benefit\-policy|cosplay\ credit\ benefit\-policies|cosplay\ credit\ benefit\-entitlement|cosplay\ credit\ benefit\-reimbursement|cosplay\ credit\ benefit\-stipend|cosplay\ credit\ benefit\-allowance|a\ cosplay\ credit\ benefit\ plan|a\ cosplay\ credit\ benefit\ plans|a\ cosplay\ credit\ benefit\ package|a\ cosplay\ credit\ benefit\ packages|a\ cosplay\ credit\ benefits\ plan|a\ cosplay\ credit\ benefits\ package|a\ cosplay\ credit\ benefit\ perk|a\ cosplay\ credit\ benefit\ scheme|a\ cosplay\ credit\ benefit\ policy|the\ cosplay\ credit\ benefit\ plan|the\ cosplay\ credit\ benefit\ package|the\ cosplay\ credit\ benefits\ plan|the\ cosplay\ credit\ benefits\ package|the\ cosplay\ credit\ benefit\ perk|the\ cosplay\ credit\ benefit\ scheme|cosplay\ credit\ benefit\ today|cosplay\ credit\ benefits\ today|cosplay\ credit\ benefit\ now|cosplay\ credit\ benefits\ now|cosplay\ credit\ benefit\ plan\ today|cosplay\ credit\ benefit\ program\ today|cosplay\ credit\ benefit\ of\ \$400|cosplay\ credit\ benefits\ of\ \$400|cosplay\ credit\ benefit\ worth\ \$400|cosplay\ credit\ benefits\ worth\ \$400|cosplay\ credit\ benefit\ up\ to\ \$400|cosplay\ credit\ benefits\ up\ to\ \$400|cosplay\ credit\ benefit\ of\ \$600|cosplay\ credit\ benefits\ of\ \$600|cosplay\ credit\ benefit\ worth\ \$600|cosplay\ credit\ benefits\ worth\ \$600|cosplay\ credit\ benefit\ up\ to\ \$600|cosplay\ credit\ benefits\ up\ to\ \$600|cosplay\ credit\ benefit\ of\ \$800|cosplay\ credit\ benefits\ of\ \$800|cosplay\ credit\ benefit\ worth\ \$800|cosplay\ credit\ benefits\ worth\ \$800|cosplay\ credit\ benefit\ up\ to\ \$800|cosplay\ credit\ benefits\ up\ to\ \$800|cosplay\ credit\ benefit\ for\ dads|cosplay\ credit\ benefits\ for\ dads|cosplay\ credit\ benefit\ for\ fathers|cosplay\ credit\ benefits\ for\ fathers|cosplay\ credit\ benefits\ for\ parents|cosplay\ credit\ benefit\ for\ crew|cosplay\ credit\ benefits\ for\ crew|cosplay\ credit\ benefit\ for\ aides|cosplay\ credit\ benefits\ for\ aides|cosplay\ credit\ benefit\ for\ temps|cosplay\ credit\ benefits\ for\ temps|cosplay\ credit\ benefit\ for\ helpers|cosplay\ credit\ benefits\ for\ helpers|cosplay\ credit\ benefit\ for\ apprentices|cosplay\ credit\ benefits\ for\ apprentices|cosplay\ credit\ benefit\ for\ applicants|cosplay\ credit\ benefits\ for\ applicants|cosplay\ credit\ benefit\ for\ candidates|cosplay\ credit\ benefits\ for\ candidates|cosplay\ credit\ benefit\ for\ executives|cosplay\ credit\ benefits\ for\ executives|cosplay\ credit\ benefit\ bonus|cosplay\ credit\ benefits\ bonus|cosplay\ credit\ benefit\ grant|cosplay\ credit\ benefits\ grant|cosplay\ credit\ benefit\ points|cosplay\ credit\ benefits\ points|cosplay\ credit\ benefit\ reward|cosplay\ credit\ benefits\ reward|cosplay\ credit\ benefit\ coverage|cosplay\ credit\ benefits\ coverage|cosplay\ credit\ benefit\ fund|cosplay\ credit\ benefits\ fund|cosplay\ credit\ benefit\ support|cosplay\ credit\ benefits\ support|additional\ cosplay\ credit\ benefit|additional\ cosplay\ credit\ benefits|extra\ cosplay\ credit\ benefit|extra\ cosplay\ credit\ benefits|cosplay\ credit\ benefit\ \$400|cosplay\ credit\ benefits\ \$400|cosplay\ credit\ benefit\ \$600|cosplay\ credit\ benefits\ \$600|cosplay\ credit\ benefit\ \$800|cosplay\ credit\ benefits\ \$800|cosplay\ credit\ benefit\ \$900|cosplay\ credit\ benefits\ \$900|cosplay\ credit\ benefit\ of\ \$900|cosplay\ credit\ benefits\ of\ \$900|cosplay\ credit\ benefit\ worth\ \$900|cosplay\ credit\ benefits\ worth\ \$900|cosplay\ credit\ benefit\ up\ to\ \$900|cosplay\ credit\ benefits\ up\ to\ \$900|cosplay\ credit\ benefit\ for\ moms|cosplay\ credit\ benefits\ for\ moms|cosplay\ credit\ benefit\ for\ mothers|cosplay\ credit\ benefits\ for\ mothers|cosplay\ credit\ benefit\ for\ kids|cosplay\ credit\ benefits\ for\ kids|cosplay\ credit\ benefit\ for\ children|cosplay\ credit\ benefits\ for\ children|cosplay\ credit\ benefit\ for\ seniors|cosplay\ credit\ benefits\ for\ seniors|cosplay\ credit\ benefit\ for\ retirees|cosplay\ credit\ benefits\ for\ retirees|cosplay\ credit\ benefit\ for\ veterans|cosplay\ credit\ benefits\ for\ veterans|cosplay\ credit\ benefit\ for\ spouses|cosplay\ credit\ benefits\ for\ spouses|cosplay\ credit\ benefit\ for\ partners|cosplay\ credit\ benefits\ for\ partners|cosplay\ credit\ benefit\ for\ families|cosplay\ credit\ benefits\ for\ families|cosplay\ credit\ benefit\ for\ dependents|cosplay\ credit\ benefits\ for\ dependents|cosplay\ credit\ benefit\ card|cosplay\ credit\ benefits\ card|cosplay\ credit\ benefit\ pass|cosplay\ credit\ benefits\ pass|cosplay\ credit\ benefit\ access|cosplay\ credit\ benefits\ access|cosplay\ credit\ benefit\ entry|cosplay\ credit\ benefits\ entry|cosplay\ credit\ benefit\ \$1000|cosplay\ credit\ benefits\ \$1000|cosplay\ credit\ benefit\ worth\ \$1000|cosplay\ credit\ benefits\ worth\ \$1000|cosplay\ credit\ benefit\ up\ to\ \$1000|cosplay\ credit\ benefits\ up\ to\ \$1000|cosplay\ credit\ benefit\ \$125|cosplay\ credit\ benefits\ \$125|cosplay\ credit\ benefit\ \$175|cosplay\ credit\ benefits\ \$175|cosplay\ credit\ benefit\ for\ grandparents|cosplay\ credit\ benefits\ for\ grandparents|cosplay\ credit\ benefit\ for\ toddlers|cosplay\ credit\ benefits\ for\ toddlers|cosplay\ credit\ benefit\ for\ infants|cosplay\ credit\ benefits\ for\ infants|cosplay\ credit\ benefit\ for\ babies|cosplay\ credit\ benefits\ for\ babies|cosplay\ credit\ benefit\ for\ teens|cosplay\ credit\ benefits\ for\ teens|cosplay\ credit\ benefit\ for\ teenagers|cosplay\ credit\ benefits\ for\ teenagers|cosplay\ credit\ benefit\ for\ adults|cosplay\ credit\ benefits\ for\ adults|cosplay\ credit\ benefit\ for\ women|cosplay\ credit\ benefits\ for\ women|cosplay\ credit\ benefit\ for\ men|cosplay\ credit\ benefits\ for\ men|cosplay\ credit\ benefit\ for\ girls|cosplay\ credit\ benefits\ for\ girls|cosplay\ credit\ benefit\ for\ boys|cosplay\ credit\ benefits\ for\ boys|cosplay\ credit\ benefit\ ticket|cosplay\ credit\ benefits\ ticket|cosplay\ credit\ benefits\ voucher|cosplay\ credit\ benefit\ membership|cosplay\ credit\ benefits\ membership|cosplay\ credit\ benefit\ subscription|cosplay\ credit\ benefits\ subscription|cosplay\ credit\ benefit\ \$1500|cosplay\ credit\ benefits\ \$1500|cosplay\ credit\ benefit\ worth\ \$1500|cosplay\ credit\ benefits\ worth\ \$1500|cosplay\ credit\ benefit\ up\ to\ \$1500|cosplay\ credit\ benefits\ up\ to\ \$1500|cosplay\ credit\ benefit\ \$225|cosplay\ credit\ benefits\ \$225|cosplay\ credit\ benefit\ \$275|cosplay\ credit\ benefits\ \$275|cosplay\ credit\ benefit\ is\ included|cosplay\ credit\ benefits\ are\ included|cosplay\ credit\ benefit\ is\ provided|cosplay\ credit\ benefits\ are\ provided|cosplay\ credit\ benefit\ \-\ included|cosplay\ credit\ benefits\ \-\ included|cosplay\ credit\ benefit\ \-\ provided|cosplay\ credit\ benefits\ \-\ provided|a\ monthly\ cosplay\ credit\ benefit|a\ monthly\ cosplay\ credit\ benefits|the\ monthly\ cosplay\ credit\ benefit|cosplay\ credit\ benefit\ per\ month|cosplay\ credit\ benefits\ per\ month|cosplay\ credit\ benefit\ per\ year|cosplay\ credit\ benefits\ per\ year|cosplay\ credit\ benefit\ \(worth\ \$100\)|cosplay\ credit\ benefits\ \(worth\ \$100\)|cosplay\ credit\ benefit\ \&\ more|cosplay\ credit\ benefits\ \&\ more|cosplay\ credit\ benefit\ from\ day\ one|cosplay\ credit\ benefits\ from\ day\ one|cosplay\ credit\ benefit\ for\ every\ employee|cosplay\ credit\ benefits\ for\ every\ employee|cosplay\ credit\ benefit\ for\ each\ employee|cosplay\ credit\ benefits\ for\ each\ employee|cosplay\ credit\ benefit\ for\ every\ worker|cosplay\ credit\ benefits\ for\ every\ worker|cosplay\ credit\ benefit\ for\ each\ worker|cosplay\ credit\ benefits\ for\ each\ worker|cosplay\ credit\ benefit\ for\ employee|cosplay\ credit\ benefits\ for\ employee|cosplay\ credit\ benefit\ for\ worker|cosplay\ credit\ benefits\ for\ worker|cosplay\ credit\ benefit\ for\ all\ the\ staff|cosplay\ credit\ benefits\ for\ all\ the\ staff|cosplay\ credit\ benefit\ for\ all\ the\ employees|cosplay\ credit\ benefits\ for\ all\ the\ employees|cosplay\ credit\ benefit\ perks|cosplay\ credit\ benefits\ perks|cosplay\ credit\ benefit\ weekly|cosplay\ credit\ benefits\ weekly|cosplay\ credit\ benefit\ \$700|cosplay\ credit\ benefits\ \$700|cosplay\ credit\ benefit\ \$500|cosplay\ credit\ benefits\ \$500|cosplay\ credit\ benefit\ worth\ \$950|cosplay\ credit\ benefits\ worth\ \$950|cosplay\ credit\ benefit\ worth\ \$700|cosplay\ credit\ benefits\ worth\ \$700|cosplay\ credit\ benefit\ up\ to\ \$700|cosplay\ credit\ benefits\ up\ to\ \$700|cosplay\ credit\ benefit\ for\ sons|cosplay\ credit\ benefits\ for\ sons|cosplay\ credit\ benefit\ for\ daughters|cosplay\ credit\ benefits\ for\ daughters|cosplay\ credit\ benefit\ for\ siblings|cosplay\ credit\ benefits\ for\ siblings|cosplay\ credit\ benefit\ for\ brothers|cosplay\ credit\ benefits\ for\ brothers|cosplay\ credit\ benefit\ for\ sisters|cosplay\ credit\ benefits\ for\ sisters|cosplay\ credit\ benefit\ for\ husbands|cosplay\ credit\ benefits\ for\ husbands|cosplay\ credit\ benefit\ for\ wives|cosplay\ credit\ benefits\ for\ wives|cosplay\ credit\ benefit\ for\ grandchildren|cosplay\ credit\ benefits\ for\ grandchildren|cosplay\ credit\ benefit\ for\ nieces|cosplay\ credit\ benefits\ for\ nieces|cosplay\ credit\ benefit\ for\ nephews|cosplay\ credit\ benefits\ for\ nephews|cosplay\ credit\ benefit\ for\ uncles|cosplay\ credit\ benefits\ for\ uncles|cosplay\ credit\ benefit\ for\ aunts|cosplay\ credit\ benefits\ for\ aunts|cosplay\ credit\ benefit\ for\ cousins|cosplay\ credit\ benefits\ for\ cousins|cosplay\ credit\ benefit\ wallet|cosplay\ credit\ benefits\ wallet|cosplay\ credit\ benefit\ gift|cosplay\ credit\ benefits\ gift|cosplay\ credit\ benefit\ coupon|cosplay\ credit\ benefits\ coupon|cosplay\ credit\ benefit\ deal|cosplay\ credit\ benefits\ deal|cosplay\ credit\ benefit\ credit\ card|cosplay\ credit\ benefits\ credit\ card|cosplay\ credit\ benefit\ gift\ card|cosplay\ credit\ benefits\ gift\ card|cosplay\ credit\ benefit\ \$2000|cosplay\ credit\ benefits\ \$2000|cosplay\ credit\ benefit\ worth\ \$2000|cosplay\ credit\ benefits\ worth\ \$2000|cosplay\ credit\ benefit\ up\ to\ \$2000|cosplay\ credit\ benefits\ up\ to\ \$2000|cosplay\ credit\ benefit\ \$325|cosplay\ credit\ benefits\ \$325|cosplay\ credit\ benefit\ \$375|cosplay\ credit\ benefits\ \$375|cosplay\ credit\ benefit…|cosplay\ credit\ benefits…|cosplay\ credit\ benefit\ …|cosplay\ credit\ benefits\ …|cosplay\ credit\ benefit\-|cosplay\ credit\ benefits\-|cosplay\ credit\ benefit\ \-|cosplay\ credit\ benefits\ \-|cosplay\ credit\ benefit–|cosplay\ credit\ benefits–|cosplay\ credit\ benefit—|cosplay\ credit\ benefits—|cosplay\ credit\ benefit\ wallet\ for\ employees|cosplay\ credit\ benefits\ wallet\ for\ employees|cosplay\ credit\ benefit\ wallet\ for\ staff|cosplay\ credit\ benefits\ wallet\ for\ staff|cosplay\ credit\ benefit\ for\ in\-laws|cosplay\ credit\ benefits\ for\ in\-laws|cosplay\ credit\ benefit\ for\ stepchildren|cosplay\ credit\ benefits\ for\ stepchildren|cosplay\ credit\ benefit\ for\ stepkids|cosplay\ credit\ benefits\ for\ stepkids|cosplay\ credit\ benefit\ for\ foster\ children|cosplay\ credit\ benefits\ for\ foster\ children|cosplay\ credit\ benefit\ for\ adopted\ children|cosplay\ credit\ benefits\ for\ adopted\ children|cosplay\ credit\ benefit\ for\ godchildren|cosplay\ credit\ benefits\ for\ godchildren|cosplay\ credit\ benefit\ for\ grandsons|cosplay\ credit\ benefits\ for\ grandsons|cosplay\ credit\ benefit\ for\ granddaughters|cosplay\ credit\ benefits\ for\ granddaughters|cosplay\ credit\ benefit\ for\ great\-grandchildren|cosplay\ credit\ benefits\ for\ great\-grandchildren|cosplay\ credit\ benefit\ for\ parents\-in\-law|cosplay\ credit\ benefits\ for\ parents\-in\-law|cosplay\ credit\ benefit\ for\ mothers\-in\-law|cosplay\ credit\ benefits\ for\ mothers\-in\-law|cosplay\ credit\ benefit\ for\ fathers\-in\-law|cosplay\ credit\ benefits\ for\ fathers\-in\-law|cosplay\ credit\ benefit\ for\ sisters\-in\-law|cosplay\ credit\ benefits\ for\ sisters\-in\-law|cosplay\ credit\ benefit\ for\ brothers\-in\-law|cosplay\ credit\ benefits\ for\ brothers\-in\-law|cosplay\ credit\ benefit\ check|cosplay\ credit\ benefits\ check|cosplay\ credit\ benefit\ payout|cosplay\ credit\ benefits\ payout|cosplay\ credit\ benefit\ app|cosplay\ credit\ benefits\ app|cosplay\ credit\ benefit\ portal|cosplay\ credit\ benefits\ portal|cosplay\ credit\ benefit\ account|cosplay\ credit\ benefits\ account|cosplay\ credit\ benefit\ balance|cosplay\ credit\ benefits\ balance|cosplay\ credit\ benefit\ \$2500|cosplay\ credit\ benefits\ \$2500|cosplay\ credit\ benefit\ worth\ \$2500|cosplay\ credit\ benefits\ worth\ \$2500|cosplay\ credit\ benefit\ up\ to\ \$2500|cosplay\ credit\ benefits\ up\ to\ \$2500|cosplay\ credit\ benefit\ \$100|cosplay\ credit\ benefits\ \$100|cosplay\ credit\ benefit\ \$425|cosplay\ credit\ benefits\ \$425|cosplay\ credit\ benefit\ \$475|cosplay\ credit\ benefits\ \$475|cosplay\ credit\ benefit\ each\ month|cosplay\ credit\ benefits\ each\ month|cosplay\ credit\ benefit\ every\ month|cosplay\ credit\ benefits\ every\ month|cosplay\ credit\ benefit\ each\ year|cosplay\ credit\ benefits\ each\ year|cosplay\ credit\ benefit\ every\ year|cosplay\ credit\ benefits\ every\ year|cosplay\ credit\ benefit\ each\ week|cosplay\ credit\ benefits\ each\ week|cosplay\ credit\ benefit\ every\ week|cosplay\ credit\ benefits\ every\ week|cosplay\ credit\ benefit\ each\ day|cosplay\ credit\ benefits\ each\ day|cosplay\ credit\ benefit\ every\ day|cosplay\ credit\ benefits\ every\ day|cosplay\ credit\ benefit\ per\ week|cosplay\ credit\ benefits\ per\ week|cosplay\ credit\ benefit\ per\ day|cosplay\ credit\ benefits\ per\ day|cosplay\ credit\ benefit;|cosplay\ credit\ benefits;|cosplay\ credit\ benefit,|cosplay\ credit\ benefits,|cosplay\ credit\ benefit\ check\ for\ employees|cosplay\ credit\ benefits\ check\ for\ employees|cosplay\ credit\ benefit\ account\ for\ staff|cosplay\ credit\ benefits\ account\ for\ staff|free\ cosplay\ credit\ benefits\ for\ all\ staff|free\ cosplay\ credit\ benefit\ for\ all\ employees|free\ cosplay\ credit\ benefits\ for\ all\ employees|free\ cosplay\ credit\ benefits\ for\ team|free\ cosplay\ credit\ benefit\ for\ volunteers|free\ cosplay\ credit\ benefits\ for\ volunteers|free\ cosplay\ credit\ benefit\ for\ workers|free\ cosplay\ credit\ benefits\ for\ workers|free\ cosplay\ credit\ benefit\ for\ everyone|free\ cosplay\ credit\ benefits\ for\ everyone|free\ cosplay\ credit\ benefit\ for\ team\ members|free\ cosplay\ credit\ benefits\ for\ team\ members|free\ cosplay\ credit\ benefit\ for\ colleagues|free\ cosplay\ credit\ benefits\ for\ colleagues|includes\ cosplay\ credit\ benefit\ for\ staff|includes\ cosplay\ credit\ benefits\ for\ staff|includes\ cosplay\ credit\ benefit\ for\ employees|includes\ cosplay\ credit\ benefits\ for\ employees|includes\ cosplay\ credit\ benefit\ for\ all\ staff|includes\ cosplay\ credit\ benefits\ for\ all\ staff|includes\ cosplay\ credit\ benefit\ for\ all\ employees|includes\ cosplay\ credit\ benefits\ for\ all\ employees|includes\ cosplay\ credit\ benefit\ for\ team|includes\ cosplay\ credit\ benefits\ for\ team|includes\ cosplay\ credit\ benefit\ for\ volunteers|includes\ cosplay\ credit\ benefits\ for\ volunteers|includes\ cosplay\ credit\ benefit\ for\ workers|includes\ cosplay\ credit\ benefits\ for\ workers|includes\ cosplay\ credit\ benefit\ for\ everyone|includes\ cosplay\ credit\ benefits\ for\ everyone|includes\ cosplay\ credit\ benefit\ for\ team\ members|includes\ cosplay\ credit\ benefits\ for\ team\ members|includes\ cosplay\ credit\ benefit\ for\ colleagues|includes\ cosplay\ credit\ benefits\ for\ colleagues|with\ cosplay\ credit\ benefit\ for\ staff|with\ cosplay\ credit\ benefits\ for\ staff|with\ cosplay\ credit\ benefit\ for\ employees|with\ cosplay\ credit\ benefits\ for\ employees|with\ cosplay\ credit\ benefit\ for\ all\ staff|with\ cosplay\ credit\ benefits\ for\ all\ staff|with\ cosplay\ credit\ benefit\ for\ all\ employees|with\ cosplay\ credit\ benefits\ for\ all\ employees|with\ cosplay\ credit\ benefit\ for\ team|with\ cosplay\ credit\ benefits\ for\ team|with\ cosplay\ credit\ benefit\ for\ volunteers|with\ cosplay\ credit\ benefits\ for\ volunteers|with\ cosplay\ credit\ benefit\ for\ workers|with\ cosplay\ credit\ benefits\ for\ workers|with\ cosplay\ credit\ benefit\ for\ everyone|with\ cosplay\ credit\ benefits\ for\ everyone|with\ cosplay\ credit\ benefit\ for\ team\ members|with\ cosplay\ credit\ benefits\ for\ team\ members|with\ cosplay\ credit\ benefit\ for\ colleagues|with\ cosplay\ credit\ benefits\ for\ colleagues|our\ cosplay\ credit\ benefits\ for\ employees|our\ cosplay\ credit\ benefit\ for\ all\ staff|our\ cosplay\ credit\ benefits\ for\ all\ staff|our\ cosplay\ credit\ benefit\ for\ all\ employees|our\ cosplay\ credit\ benefits\ for\ all\ employees|our\ cosplay\ credit\ benefits\ for\ team|our\ cosplay\ credit\ benefit\ for\ volunteers|our\ cosplay\ credit\ benefits\ for\ volunteers|our\ cosplay\ credit\ benefit\ for\ workers|our\ cosplay\ credit\ benefits\ for\ workers|our\ cosplay\ credit\ benefit\ for\ everyone|our\ cosplay\ credit\ benefits\ for\ everyone|our\ cosplay\ credit\ benefit\ for\ team\ members|our\ cosplay\ credit\ benefits\ for\ team\ members|our\ cosplay\ credit\ benefit\ for\ colleagues|our\ cosplay\ credit\ benefits\ for\ colleagues|your\ cosplay\ credit\ benefits\ for\ staff|your\ cosplay\ credit\ benefit\ for\ employees|your\ cosplay\ credit\ benefits\ for\ employees|your\ cosplay\ credit\ benefit\ for\ all\ staff|your\ cosplay\ credit\ benefits\ for\ all\ staff|your\ cosplay\ credit\ benefit\ for\ all\ employees|your\ cosplay\ credit\ benefits\ for\ all\ employees|your\ cosplay\ credit\ benefit\ for\ team|your\ cosplay\ credit\ benefits\ for\ team|your\ cosplay\ credit\ benefit\ for\ volunteers|your\ cosplay\ credit\ benefits\ for\ volunteers|your\ cosplay\ credit\ benefit\ for\ workers|your\ cosplay\ credit\ benefits\ for\ workers|your\ cosplay\ credit\ benefit\ for\ everyone|your\ cosplay\ credit\ benefits\ for\ everyone|your\ cosplay\ credit\ benefit\ for\ team\ members|your\ cosplay\ credit\ benefits\ for\ team\ members|your\ cosplay\ credit\ benefit\ for\ colleagues|your\ cosplay\ credit\ benefits\ for\ colleagues|cosplay\ credit\ benefit\ for\ widows|cosplay\ credit\ benefits\ for\ widows|cosplay\ credit\ benefit\ for\ widowers|cosplay\ credit\ benefits\ for\ widowers|cosplay\ credit\ benefit\ for\ orphans|cosplay\ credit\ benefits\ for\ orphans|cosplay\ credit\ benefit\ for\ foster\ parents|cosplay\ credit\ benefits\ for\ foster\ parents|cosplay\ credit\ benefit\ for\ single\ parents|cosplay\ credit\ benefits\ for\ single\ parents|cosplay\ credit\ benefit\ for\ new\ parents|cosplay\ credit\ benefits\ for\ new\ parents|cosplay\ credit\ benefit\ for\ expecting\ mothers|cosplay\ credit\ benefits\ for\ expecting\ mothers|cosplay\ credit\ benefit\ for\ pregnant\ women|cosplay\ credit\ benefits\ for\ pregnant\ women|cosplay\ credit\ benefit\ helpline|cosplay\ credit\ benefits\ helpline|cosplay\ credit\ benefit\ hotline|cosplay\ credit\ benefits\ hotline|cosplay\ credit\ benefit\ center|cosplay\ credit\ benefits\ center|cosplay\ credit\ benefit\ centre|cosplay\ credit\ benefits\ centre|cosplay\ credit\ benefit\ office|cosplay\ credit\ benefits\ office|cosplay\ credit\ benefit\ desk|cosplay\ credit\ benefits\ desk|cosplay\ credit\ benefit\ line|cosplay\ credit\ benefits\ line|cosplay\ credit\ benefit\ \$3000|cosplay\ credit\ benefits\ \$3000|cosplay\ credit\ benefit\ worth\ \$3000|cosplay\ credit\ benefits\ worth\ \$3000|cosplay\ credit\ benefit\ up\ to\ \$3000|cosplay\ credit\ benefits\ up\ to\ \$3000|cosplay\ credit\ benefit\ \$525|cosplay\ credit\ benefits\ \$525|cosplay\ credit\ benefit\ \$575|cosplay\ credit\ benefits\ \$575|cosplay\ credit\ benefit\ twice\ a\ month|cosplay\ credit\ benefits\ twice\ a\ month|cosplay\ credit\ benefit\ twice\ a\ year|cosplay\ credit\ benefits\ twice\ a\ year|cosplay\ credit\ benefit\ once\ a\ month|cosplay\ credit\ benefits\ once\ a\ month|cosplay\ credit\ benefit\ once\ a\ year|cosplay\ credit\ benefits\ once\ a\ year|cosplay\ credit\ benefit\.\.|cosplay\ credit\ benefits\.\.|free\ cosplay\-credit\ benefit|free\ cosplay\-credit\ benefits|includes\ cosplay\-credit\ benefit|includes\ cosplay\-credit\ benefits|with\ cosplay\-credit\ benefit|with\ cosplay\-credit\ benefits|our\ cosplay\-credit\ benefit|our\ cosplay\-credit\ benefits|your\ cosplay\-credit\ benefit|your\ cosplay\-credit\ benefits|a\ cosplay\-credit\ benefits|the\ cosplay\-credit\ benefit|monthly\ cosplay\-credit\ benefit|monthly\ cosplay\-credit\ benefits|annual\ cosplay\-credit\ benefit|annual\ cosplay\-credit\ benefits|generous\ cosplay\-credit\ benefit|generous\ cosplay\-credit\ benefits|paid\ cosplay\-credit\ benefit|paid\ cosplay\-credit\ benefits|cosplay\-credit\ benefits\ for\ employees|cosplay\-credit\ benefits\ for\ all\ staff|cosplay\-credit\ benefits\ for\ all\ employees|cosplay\-credit\ benefits\ for\ team|cosplay\-credit\ benefit\ for\ volunteers|cosplay\-credit\ benefits\ for\ volunteers|cosplay\-credit\ benefit\ for\ workers|cosplay\-credit\ benefits\ for\ workers|cosplay\-credit\ benefit\ for\ everyone|cosplay\-credit\ benefits\ for\ everyone|cosplay\-credit\ benefit\ for\ team\ members|cosplay\-credit\ benefits\ for\ team\ members|cosplay\-credit\ benefit\ for\ colleagues|cosplay\-credit\ benefits\ for\ colleagues|cosplay\-credit\ benefit\ for\ contractors|cosplay\-credit\ benefits\ for\ contractors|cosplay\-credit\ benefit\ for\ interns|cosplay\-credit\ benefits\ for\ interns|cosplay\-credit\ benefit\ package|cosplay\-credit\ benefits\ package|cosplay\-credit\ benefit\ scheme|cosplay\-credit\ benefits\ scheme|cosplay\-credit\ benefit\ policy|cosplay\-credit\ benefits\ policy|cosplay\-credit\ benefit\ perk|cosplay\-credit\ benefits\ perk|cosplay\-credit\ benefit\ options|cosplay\-credit\ benefits\ options|cosplay\ credit\ benefit\ \$3500|cosplay\ credit\ benefits\ \$3500|cosplay\ credit\ benefit\ worth\ \$3500|cosplay\ credit\ benefits\ worth\ \$3500|cosplay\ credit\ benefit\ up\ to\ \$3500|cosplay\ credit\ benefits\ up\ to\ \$3500|cosplay\ credit\ benefit\ \$625|cosplay\ credit\ benefits\ \$625|cosplay\ credit\ benefit\ \$675|cosplay\ credit\ benefits\ \$675|cosplay\ credit\ benefit\ for\ stepparents|cosplay\ credit\ benefits\ for\ stepparents|cosplay\ credit\ benefit\ for\ stepmothers|cosplay\ credit\ benefits\ for\ stepmothers|cosplay\ credit\ benefit\ for\ stepfathers|cosplay\ credit\ benefits\ for\ stepfathers|cosplay\ credit\ benefit\ for\ godparents|cosplay\ credit\ benefits\ for\ godparents|cosplay\ credit\ benefit\ for\ godmothers|cosplay\ credit\ benefits\ for\ godmothers|cosplay\ credit\ benefit\ for\ godfathers|cosplay\ credit\ benefits\ for\ godfathers|cosplay\ credit\ benefit\ for\ boyfriends|cosplay\ credit\ benefits\ for\ boyfriends|cosplay\ credit\ benefit\ for\ girlfriends|cosplay\ credit\ benefits\ for\ girlfriends|cosplay\ credit\ benefit\ marketplace|cosplay\ credit\ benefits\ marketplace|cosplay\ credit\ benefit\ store|cosplay\ credit\ benefits\ store|cosplay\ credit\ benefit\ shop|cosplay\ credit\ benefits\ shop|cosplay\ credit\ benefit\ catalog|cosplay\ credit\ benefits\ catalog|cosplay\ credit\ benefit\ catalogue|cosplay\ credit\ benefits\ catalogue|cosplay\ credit\ benefit\ directory|cosplay\ credit\ benefits\ directory|cosplay\ credit\ benefit\ guide|cosplay\ credit\ benefits\ guide|cosplay\ credit\ benefit\ handbook|cosplay\ credit\ benefits\ handbook|cosplay\ credit\ benefit\ every\ other\ month|cosplay\ credit\ benefits\ every\ other\ month|cosplay\ credit\ benefit\ every\ other\ year|cosplay\ credit\ benefits\ every\ other\ year|cosplay\ credit\ benefit\ every\ other\ week|cosplay\ credit\ benefits\ every\ other\ week|cosplay\ credit\ benefit\ twice\ weekly|cosplay\ credit\ benefits\ twice\ weekly|cosplay\ credit\ benefit\ twice\ monthly|cosplay\ credit\ benefits\ twice\ monthly|cosplay\ credit\ benefit\ twice\ yearly|cosplay\ credit\ benefits\ twice\ yearly|cosplay\ credit\ benefit\ once\ weekly|cosplay\ credit\ benefits\ once\ weekly|cosplay\ credit\ benefits\.\.\.|"cosplay\ credit\ benefit"|"cosplay\ credit\ benefits"|'cosplay\ credit\ benefit'|'cosplay\ credit\ benefits'|“cosplay\ credit\ benefit”|“cosplay\ credit\ benefits”|‘cosplay\ credit\ benefit’|‘cosplay\ credit\ benefits’|\[cosplay\ credit\ benefit\]|\[cosplay\ credit\ benefits\]|\{cosplay\ credit\ benefit\}|\{cosplay\ credit\ benefits\}|«cosplay\ credit\ benefit»|«cosplay\ credit\ benefits»|\(cosplay\ credit\ benefit|\(cosplay\ credit\ benefits|\[cosplay\ credit\ benefit|\[cosplay\ credit\ benefits|cosplay​\ credit\ benefit|cosplay​\ credit\ benefits|cosplay\ credit\ bene​fit|cosplay\ credit\ bene​fits|cosplay‌\ credit\ benefit|cosplay‌\ credit\ benefits|cosplay\ credit\ bene‌fit|cosplay\ credit\ bene‌fits|cosplay‍\ credit\ benefit|cosplay‍\ credit\ benefits|cosplay\ credit\ bene‍fit|cosplay\ credit\ bene‍fits|cosplay­\ credit\ benefit|cosplay­\ credit\ benefits|cosplay\ credit\ bene­fit|cosplay\ credit\ bene­fits|cosplay⁠\ credit\ benefit|cosplay⁠\ credit\ benefits|cosplay\ credit\ bene⁠fit|cosplay\ credit\ bene⁠fits|cosplay﻿\ credit\ benefit|cosplay﻿\ credit\ benefits|cosplay\ credit\ bene﻿fit|cosplay\ credit\ bene﻿fits|cosplay\ credit\ benefit\ \&\ perks|cosplay\ credit\ benefits\ \&\ perks|cosplay\ credit\ benefit\ \+\ perks|cosplay\ credit\ benefits\ \+\ perks|cosplay\ credit\ benefit\ \&\ benefits|cosplay\ credit\ benefits\ \&\ benefits|cosplay\ credit\ benefit\ \+\ benefits|cosplay\ credit\ benefits\ \+\ benefits|cosplay\ credit\ benefit\ \&\ extras|cosplay\ credit\ benefits\ \&\ extras|cosplay\ credit\ benefit\ \+\ extras|cosplay\ credit\ benefits\ \+\ extras|plus\ cosplay\ credit\ benefit|plus\ cosplay\ credit\ benefits|plus\ cosplay\ credit\ benefit\ program|plus\ cosplay\ credit\ benefits\ program|also\ cosplay\ credit\ benefit|also\ cosplay\ credit\ benefits|also\ cosplay\ credit\ benefit\ program|also\ cosplay\ credit\ benefits\ program|our\ cosplay\ credit\ benefit\ scheme|our\ cosplay\ credit\ benefits\ scheme|our\ cosplay\ credit\ benefit\ perk|our\ cosplay\ credit\ benefits\ perk|your\ cosplay\ credit\ benefits\ program|your\ cosplay\ credit\ benefits\ plan|your\ cosplay\ credit\ benefit\ package|your\ cosplay\ credit\ benefits\ package|your\ cosplay\ credit\ benefit\ scheme|your\ cosplay\ credit\ benefits\ scheme|your\ cosplay\ credit\ benefit\ perk|your\ cosplay\ credit\ benefits\ perk|the\ cosplay\ credit\ benefits\ program|the\ cosplay\ credit\ benefits\ scheme|the\ cosplay\ credit\ benefits\ perk|a\ cosplay\ credit\ benefits\ scheme|a\ cosplay\ credit\ benefits\ perk|free\ cosplay\ credit\ benefit\ package|free\ cosplay\ credit\ benefits\ package|free\ cosplay\ credit\ benefit\ scheme|free\ cosplay\ credit\ benefits\ scheme|free\ cosplay\ credit\ benefit\ perk|free\ cosplay\ credit\ benefits\ perk|staff\ cosplay\ credit\ benefits\ program|staff\ cosplay\ credit\ benefit\ plan|staff\ cosplay\ credit\ benefits\ plan|staff\ cosplay\ credit\ benefit\ package|staff\ cosplay\ credit\ benefits\ package|staff\ cosplay\ credit\ benefit\ scheme|staff\ cosplay\ credit\ benefits\ scheme|staff\ cosplay\ credit\ benefit\ perk|staff\ cosplay\ credit\ benefits\ perk|employee\ cosplay\ credit\ benefits\ plan|employee\ cosplay\ credit\ benefit\ package|employee\ cosplay\ credit\ benefits\ package|employee\ cosplay\ credit\ benefit\ scheme|employee\ cosplay\ credit\ benefits\ scheme|employee\ cosplay\ credit\ benefit\ perk|employee\ cosplay\ credit\ benefits\ perk|monthly\ cosplay\ credit\ benefit\ scheme|monthly\ cosplay\ credit\ benefits\ scheme|monthly\ cosplay\ credit\ benefit\ perk|monthly\ cosplay\ credit\ benefits\ perk|annual\ cosplay\ credit\ benefits\ program|annual\ cosplay\ credit\ benefits\ plan|annual\ cosplay\ credit\ benefits\ package|annual\ cosplay\ credit\ benefit\ scheme|annual\ cosplay\ credit\ benefits\ scheme|annual\ cosplay\ credit\ benefit\ perk|annual\ cosplay\ credit\ benefits\ perk|generous\ cosplay\ credit\ benefits\ plan|generous\ cosplay\ credit\ benefits\ package|generous\ cosplay\ credit\ benefit\ scheme|generous\ cosplay\ credit\ benefits\ scheme|generous\ cosplay\ credit\ benefit\ perk|generous\ cosplay\ credit\ benefits\ perk|paid\ cosplay\ credit\ benefit\ program|paid\ cosplay\ credit\ benefits\ program|paid\ cosplay\ credit\ benefit\ plan|paid\ cosplay\ credit\ benefits\ plan|paid\ cosplay\ credit\ benefit\ package|paid\ cosplay\ credit\ benefits\ package|paid\ cosplay\ credit\ benefit\ scheme|paid\ cosplay\ credit\ benefits\ scheme|paid\ cosplay\ credit\ benefit\ perk|paid\ cosplay\ credit\ benefits\ perk|includes\ cosplay\ credit\ benefits\ program|includes\ cosplay\ credit\ benefit\ plan|includes\ cosplay\ credit\ benefits\ plan|includes\ cosplay\ credit\ benefit\ package|includes\ cosplay\ credit\ benefits\ package|includes\ cosplay\ credit\ benefit\ scheme|includes\ cosplay\ credit\ benefits\ scheme|includes\ cosplay\ credit\ benefit\ perk|includes\ cosplay\ credit\ benefits\ perk|with\ cosplay\ credit\ benefit\ program|with\ cosplay\ credit\ benefits\ program|with\ cosplay\ credit\ benefit\ plan|with\ cosplay\ credit\ benefits\ plan|with\ cosplay\ credit\ benefit\ package|with\ cosplay\ credit\ benefits\ package|with\ cosplay\ credit\ benefit\ scheme|with\ cosplay\ credit\ benefits\ scheme|with\ cosplay\ credit\ benefit\ perk|with\ cosplay\ credit\ benefits\ perk|cosplay\ credit\ benefit\ for\ fiances|cosplay\ credit\ benefits\ for\ fiances|cosplay\ credit\ benefit\ for\ fiancees|cosplay\ credit\ benefits\ for\ fiancees|cosplay\ credit\ benefit\ for\ roommates|cosplay\ credit\ benefits\ for\ roommates|cosplay\ credit\ benefit\ for\ housemates|cosplay\ credit\ benefits\ for\ housemates|cosplay\ credit\ benefit\ for\ neighbors|cosplay\ credit\ benefits\ for\ neighbors|cosplay\ credit\ benefit\ for\ neighbours|cosplay\ credit\ benefits\ for\ neighbours|cosplay\ credit\ benefit\ for\ guests|cosplay\ credit\ benefits\ for\ guests|cosplay\ credit\ benefit\ for\ visitors|cosplay\ credit\ benefits\ for\ visitors|cosplay\ credit\ benefit\ lounge|cosplay\ credit\ benefits\ lounge|cosplay\ credit\ benefit\ room|cosplay\ credit\ benefits\ room|cosplay\ credit\ benefit\ space|cosplay\ credit\ benefits\ space|cosplay\ credit\ benefit\ area|cosplay\ credit\ benefits\ area|cosplay\ credit\ benefit\ zone|cosplay\ credit\ benefits\ zone|cosplay\ credit\ benefit\ corner|cosplay\ credit\ benefits\ corner|cosplay\ credit\ benefit\ hub|cosplay\ credit\ benefits\ hub|cosplay\ credit\ benefit\ club|cosplay\ credit\ benefits\ club|cosplay\ credit\ benefit\ \$4000|cosplay\ credit\ benefits\ \$4000|cosplay\ credit\ benefit\ worth\ \$4000|cosplay\ credit\ benefits\ worth\ \$4000|cosplay\ credit\ benefit\ up\ to\ \$4000|cosplay\ credit\ benefits\ up\ to\ \$4000|cosplay\ credit\ benefit\ \$725|cosplay\ credit\ benefits\ \$725|cosplay\ credit\ benefit\ \$775|cosplay\ credit\ benefits\ \$775|cosplay\ credit\ benefit\ every\ fortnight|cosplay\ credit\ benefits\ every\ fortnight|cosplay\ credit\ benefit\ fortnightly|cosplay\ credit\ benefits\ fortnightly|cosplay\ credit\ benefit\ biweekly|cosplay\ credit\ benefits\ biweekly|cosplay\ credit\ benefit\ every\ two\ weeks|cosplay\ credit\ benefits\ every\ two\ weeks|cosplay\ credit\ benefit\ every\ two\ months|cosplay\ credit\ benefits\ every\ two\ months|cosplay\ credit\ benefit\~|cosplay\ credit\ benefits\~|cosplay\ credit\ benefit\*|cosplay\ credit\ benefits\*|cosplay\ credit\ benefit\ for\ landlords|cosplay\ credit\ benefits\ for\ landlords|cosplay\ credit\ benefit\ for\ landladies|cosplay\ credit\ benefits\ for\ landladies|cosplay\ credit\ benefit\ for\ tenants|cosplay\ credit\ benefits\ for\ tenants|cosplay\ credit\ benefit\ for\ renters|cosplay\ credit\ benefits\ for\ renters|cosplay\ credit\ benefit\ for\ homeowners|cosplay\ credit\ benefits\ for\ homeowners|cosplay\ credit\ benefit\ for\ residents|cosplay\ credit\ benefits\ for\ residents|cosplay\ credit\ benefit\ for\ occupants|cosplay\ credit\ benefits\ for\ occupants|cosplay\ credit\ benefit\ for\ dwellers|cosplay\ credit\ benefits\ for\ dwellers|cosplay\ credit\ benefit\ for\ lodgers|cosplay\ credit\ benefits\ for\ lodgers|cosplay\ credit\ benefit\ for\ boarders|cosplay\ credit\ benefits\ for\ boarders|cosplay\ credit\ benefit\ arena|cosplay\ credit\ benefits\ arena|cosplay\ credit\ benefit\ stadium|cosplay\ credit\ benefits\ stadium|cosplay\ credit\ benefit\ venue|cosplay\ credit\ benefits\ venue|cosplay\ credit\ benefit\ campus|cosplay\ credit\ benefits\ campus|cosplay\ credit\ benefit\ facility|cosplay\ credit\ benefits\ facility|cosplay\ credit\ benefit\ complex|cosplay\ credit\ benefits\ complex|cosplay\ credit\ benefit\ pavilion|cosplay\ credit\ benefits\ pavilion|cosplay\ credit\ benefit\ terrace|cosplay\ credit\ benefits\ terrace|cosplay\ credit\ benefit\ balcony|cosplay\ credit\ benefits\ balcony|cosplay\ credit\ benefit\ deck|cosplay\ credit\ benefits\ deck|cosplay\ credit\ benefit\ patio|cosplay\ credit\ benefits\ patio|cosplay\ credit\ benefit\ \$4500|cosplay\ credit\ benefits\ \$4500|cosplay\ credit\ benefit\ worth\ \$4500|cosplay\ credit\ benefits\ worth\ \$4500|cosplay\ credit\ benefit\ up\ to\ \$4500|cosplay\ credit\ benefits\ up\ to\ \$4500|cosplay\ credit\ benefit\ \$825|cosplay\ credit\ benefits\ \$825|cosplay\ credit\ benefit\ \$875|cosplay\ credit\ benefits\ \$875|cosplay\ credit\ benefit\ each\ quarter|cosplay\ credit\ benefits\ each\ quarter|cosplay\ credit\ benefit\ per\ quarter|cosplay\ credit\ benefits\ per\ quarter|cosplay\ credit\ benefit\ every\ semester|cosplay\ credit\ benefits\ every\ semester|cosplay\ credit\ benefit\ each\ semester|cosplay\ credit\ benefits\ each\ semester|cosplay\ credit\ benefit\ per\ semester|cosplay\ credit\ benefits\ per\ semester|cosplay\ credit\ benefit\ every\ trimester|cosplay\ credit\ benefits\ every\ trimester|cosplay\ credit\ benefit\^|cosplay\ credit\ benefits\^|cosplay\ credit\ benefit\#|cosplay\ credit\ benefits\#|cosplay\ credit\ benefit@|cosplay\ credit\ benefits@|•cosplay\ credit\ benefit|•cosplay\ credit\ benefits|\*\ cosplay\ credit\ benefit|\*\ cosplay\ credit\ benefits|>\ cosplay\ credit\ benefit|>\ cosplay\ credit\ benefits|—\ cosplay\ credit\ benefit|—\ cosplay\ credit\ benefits|–\ cosplay\ credit\ benefit|–\ cosplay\ credit\ benefits|enjoy\ cosplay\ credit\ benefit|enjoy\ cosplay\ credit\ benefits|enjoy\ cosplay\ credit\ benefit\ program|enjoy\ cosplay\ credit\ benefits\ program|get\ cosplay\ credit\ benefit|get\ cosplay\ credit\ benefits|get\ cosplay\ credit\ benefit\ program|get\ cosplay\ credit\ benefits\ program|receive\ cosplay\ credit\ benefit|receive\ cosplay\ credit\ benefits|receive\ cosplay\ credit\ benefit\ program|receive\ cosplay\ credit\ benefits\ program|offering\ cosplay\ credit\ benefit|offering\ cosplay\ credit\ benefits|offering\ cosplay\ credit\ benefit\ program|offering\ cosplay\ credit\ benefits\ program|providing\ cosplay\ credit\ benefit|providing\ cosplay\ credit\ benefits|providing\ cosplay\ credit\ benefit\ program|providing\ cosplay\ credit\ benefits\ program|featuring\ cosplay\ credit\ benefit|featuring\ cosplay\ credit\ benefits|featuring\ cosplay\ credit\ benefit\ program|featuring\ cosplay\ credit\ benefits\ program|cosplay\ credit\ benefit\ \&\ rewards|cosplay\ credit\ benefits\ \&\ rewards|cosplay\ credit\ benefit\ \+\ rewards|cosplay\ credit\ benefits\ \+\ rewards|cosplay\ credit\ benefit\ \&\ savings|cosplay\ credit\ benefits\ \&\ savings|cosplay\ credit\ benefit\ \+\ savings|cosplay\ credit\ benefits\ \+\ savings|cosplay\ credit\ benefit\ \&\ discounts|cosplay\ credit\ benefits\ \&\ discounts|cosplay\ credit\ benefit\ \+\ discounts|cosplay\ credit\ benefits\ \+\ discounts|‹cosplay\ credit\ benefit›|‹cosplay\ credit\ benefits›|„cosplay\ credit\ benefit“|„cosplay\ credit\ benefits“|〈cosplay\ credit\ benefit〉|〈cosplay\ credit\ benefits〉|​cosplay\ credit\ benefit|​cosplay\ credit\ benefits|cosplay\ credit\ benefit​|cosplay\ credit\ benefits​|⁠cosplay\ credit\ benefit|⁠cosplay\ credit\ benefits|cosplay\ credit\ benefit⁠|cosplay\ credit\ benefits⁠|﻿cosplay\ credit\ benefit|﻿cosplay\ credit\ benefits|cosplay\ credit\ benefit﻿|cosplay\ credit\ benefits﻿|great\ cosplay\ credit\ benefit|great\ cosplay\ credit\ benefits|great\ cosplay\ credit\ benefit\ program|discounted\ cosplay\ credit\ benefit|discounted\ cosplay\ credit\ benefits|discounted\ cosplay\ credit\ benefit\ program|employer\-paid\ cosplay\ credit\ benefit|employer\-paid\ cosplay\ credit\ benefits|employer\-paid\ cosplay\ credit\ benefit\ program|company\-paid\ cosplay\ credit\ benefit|company\-paid\ cosplay\ credit\ benefits|company\-paid\ cosplay\ credit\ benefit\ program|exclusive\ cosplay\ credit\ benefit|exclusive\ cosplay\ credit\ benefits|exclusive\ cosplay\ credit\ benefit\ program|premium\ cosplay\ credit\ benefit|premium\ cosplay\ credit\ benefits|premium\ cosplay\ credit\ benefit\ program|cosplay\ credit\ benefit\ after\ probation|cosplay\ credit\ benefits\ after\ probation|cosplay\ credit\ benefit\ for\ part\-time\ employees|cosplay\ credit\ benefits\ for\ part\-time\ employees|cosplay\ credit\ benefit\ for\ full\-time\ employees|cosplay\ credit\ benefits\ for\ full\-time\ employees|cosplay\ credit\ benefit\?\?|cosplay\ credit\ benefits\?\?|cosplay\ credit\ benefits!\?|cosplay\ credit\ benefit\ for\ customers|cosplay\ credit\ benefits\ for\ customers|cosplay\ credit\ benefit\ for\ clients|cosplay\ credit\ benefits\ for\ clients|cosplay\ credit\ benefits\ for\ members|cosplay\ credit\ benefit\ for\ subscribers|cosplay\ credit\ benefits\ for\ subscribers|cosplay\ credit\ benefit\ for\ patrons|cosplay\ credit\ benefits\ for\ patrons|cosplay\ credit\ benefit\ for\ shoppers|cosplay\ credit\ benefits\ for\ shoppers|cosplay\ credit\ benefit\ for\ buyers|cosplay\ credit\ benefits\ for\ buyers|cosplay\ credit\ benefit\ for\ users|cosplay\ credit\ benefits\ for\ users|cosplay\ credit\ benefit\ studio|cosplay\ credit\ benefits\ studio|cosplay\ credit\ benefit\ gymnasium|cosplay\ credit\ benefits\ gymnasium|cosplay\ credit\ benefit\ courtyard|cosplay\ credit\ benefits\ courtyard|cosplay\ credit\ benefit\ garden|cosplay\ credit\ benefits\ garden|cosplay\ credit\ benefit\ rooftop|cosplay\ credit\ benefits\ rooftop|cosplay\ credit\ benefit\ clubhouse|cosplay\ credit\ benefits\ clubhouse|cosplay\ credit\ benefit\ lodge|cosplay\ credit\ benefits\ lodge|cosplay\ credit\ benefit\ resort|cosplay\ credit\ benefits\ resort|cosplay\ credit\ benefit\ \$5000|cosplay\ credit\ benefits\ \$5000|cosplay\ credit\ benefit\ worth\ \$5000|cosplay\ credit\ benefits\ worth\ \$5000|cosplay\ credit\ benefit\ up\ to\ \$5000|cosplay\ credit\ benefits\ up\ to\ \$5000|cosplay\ credit\ benefit\ \$925|cosplay\ credit\ benefits\ \$925|cosplay\ credit\ benefit\ \$975|cosplay\ credit\ benefits\ \$975|cosplay\ credit\ benefit\ per\ annum|cosplay\ credit\ benefits\ per\ annum|cosplay\ credit\ benefit\ each\ trimester|cosplay\ credit\ benefits\ each\ trimester|cosplay\ credit\ benefit\ per\ trimester|cosplay\ credit\ benefits\ per\ trimester|cosplay\ credit\ benefit\ every\ academic\ year|cosplay\ credit\ benefits\ every\ academic\ year|cosplay\ credit\ benefit\ each\ academic\ year|cosplay\ credit\ benefits\ each\ academic\ year|claim\ cosplay\ credit\ benefit|claim\ cosplay\ credit\ benefits|redeem\ cosplay\ credit\ benefit|redeem\ cosplay\ credit\ benefits|unlock\ cosplay\ credit\ benefit|unlock\ cosplay\ credit\ benefits|access\ cosplay\ credit\ benefit|access\ cosplay\ credit\ benefits|explore\ cosplay\ credit\ benefit|explore\ cosplay\ credit\ benefits|discover\ cosplay\ credit\ benefit|discover\ cosplay\ credit\ benefits|cosplay\ credit\ benefit\ \&\ bonuses|cosplay\ credit\ benefits\ \&\ bonuses|cosplay\ credit\ benefit\ \+\ bonuses|cosplay\ credit\ benefits\ \+\ bonuses|cosplay\ credit\ benefit\ \&\ offers|cosplay\ credit\ benefits\ \&\ offers|cosplay\ credit\ benefit\ \+\ offers|cosplay\ credit\ benefits\ \+\ offers|cosplay\ credit\ benefit\ \&\ deals|cosplay\ credit\ benefits\ \&\ deals|cosplay\ credit\ benefit\ \+\ deals|cosplay\ credit\ benefits\ \+\ deals|《cosplay\ credit\ benefit》|《cosplay\ credit\ benefits》|「cosplay\ credit\ benefit」|「cosplay\ credit\ benefits」|【cosplay\ credit\ benefit】|【cosplay\ credit\ benefits】|cosplay\ credit\ benefit%|cosplay\ credit\ benefits%|amazing\ cosplay\ credit\ benefit|amazing\ cosplay\ credit\ benefits|amazing\ cosplay\ credit\ benefit\ program|wonderful\ cosplay\ credit\ benefit|wonderful\ cosplay\ credit\ benefits|wonderful\ cosplay\ credit\ benefit\ program|outstanding\ cosplay\ credit\ benefit|outstanding\ cosplay\ credit\ benefits|outstanding\ cosplay\ credit\ benefit\ program|exceptional\ cosplay\ credit\ benefit|exceptional\ cosplay\ credit\ benefits|exceptional\ cosplay\ credit\ benefit\ program|special\ cosplay\ credit\ benefit|special\ cosplay\ credit\ benefits|special\ cosplay\ credit\ benefit\ program|unique\ cosplay\ credit\ benefit|unique\ cosplay\ credit\ benefits|unique\ cosplay\ credit\ benefit\ program|\$200\ cosplay\ credit\ benefit|\$200\ cosplay\ credit\ benefits|\$500\ cosplay\ credit\ benefit|\$500\ cosplay\ credit\ benefits|cosplay\ credit\ benefit\ up\ to\ \$500|cosplay\ credit\ benefits\ up\ to\ \$500|cosplay\ credit\ benefit\ on\ fridays|cosplay\ credit\ benefits\ on\ fridays|cosplay\ credit\ benefit\ on\ weekends|cosplay\ credit\ benefits\ on\ weekends|cosplay\ credit\ benefit\ every\ friday|cosplay\ credit\ benefit\ each\ friday|cosplay\ credit\ benefit\ for\ athletes|cosplay\ credit\ benefits\ for\ athletes|cosplay\ credit\ benefit\ for\ players|cosplay\ credit\ benefits\ for\ players|cosplay\ credit\ benefit\ for\ coaches|cosplay\ credit\ benefits\ for\ coaches|cosplay\ credit\ benefit\ for\ referees|cosplay\ credit\ benefits\ for\ referees|cosplay\ credit\ benefit\ for\ spectators|cosplay\ credit\ benefits\ for\ spectators|cosplay\ credit\ benefit\ for\ fans|cosplay\ credit\ benefits\ for\ fans|cosplay\ credit\ benefit\ for\ supporters|cosplay\ credit\ benefits\ for\ supporters|cosplay\ credit\ benefit\ field|cosplay\ credit\ benefits\ field|cosplay\ credit\ benefit\ court|cosplay\ credit\ benefits\ court|cosplay\ credit\ benefit\ pitch|cosplay\ credit\ benefits\ pitch|cosplay\ credit\ benefit\ rink|cosplay\ credit\ benefits\ rink|cosplay\ credit\ benefit\ pool|cosplay\ credit\ benefits\ pool|cosplay\ credit\ benefit\ track|cosplay\ credit\ benefits\ track|cosplay\ credit\ benefit\ trail|cosplay\ credit\ benefits\ trail|cosplay\ credit\ benefit\ beach|cosplay\ credit\ benefits\ beach|cosplay\ credit\ benefit\ \$5500|cosplay\ credit\ benefits\ \$5500|cosplay\ credit\ benefit\ worth\ \$5500|cosplay\ credit\ benefits\ worth\ \$5500|cosplay\ credit\ benefit\ up\ to\ \$5500|cosplay\ credit\ benefits\ up\ to\ \$5500|cosplay\ credit\ benefit\ \$1025|cosplay\ credit\ benefits\ \$1025|cosplay\ credit\ benefit\ \$1075|cosplay\ credit\ benefits\ \$1075|cosplay\ credit\ benefit\ each\ season|cosplay\ credit\ benefits\ each\ season|cosplay\ credit\ benefit\ per\ season|cosplay\ credit\ benefits\ per\ season|cosplay\ credit\ benefit\ every\ term|cosplay\ credit\ benefits\ every\ term|cosplay\ credit\ benefit\ each\ term|cosplay\ credit\ benefits\ each\ term|cosplay\ credit\ benefit\ per\ term|cosplay\ credit\ benefits\ per\ term|join\ cosplay\ credit\ benefit|join\ cosplay\ credit\ benefits|try\ cosplay\ credit\ benefit|try\ cosplay\ credit\ benefits|book\ cosplay\ credit\ benefit|book\ cosplay\ credit\ benefits|reserve\ cosplay\ credit\ benefit|reserve\ cosplay\ credit\ benefits|schedule\ cosplay\ credit\ benefit|schedule\ cosplay\ credit\ benefits|attend\ cosplay\ credit\ benefit|attend\ cosplay\ credit\ benefits|cosplay\ credit\ benefit\ \&\ prizes|cosplay\ credit\ benefits\ \&\ prizes|cosplay\ credit\ benefit\ \+\ prizes|cosplay\ credit\ benefits\ \+\ prizes|cosplay\ credit\ benefit\ \&\ gifts|cosplay\ credit\ benefits\ \&\ gifts|cosplay\ credit\ benefit\ \+\ gifts|cosplay\ credit\ benefits\ \+\ gifts|cosplay\ credit\ benefit\ \&\ treats|cosplay\ credit\ benefits\ \&\ treats|cosplay\ credit\ benefit\ \+\ treats|cosplay\ credit\ benefits\ \+\ treats|〔cosplay\ credit\ benefit〕|〔cosplay\ credit\ benefits〕|『cosplay\ credit\ benefit』|『cosplay\ credit\ benefits』|cosplay\ credit\ benefit_|cosplay\ credit\ benefits_|cosplay\ credit\ benefit>|cosplay\ credit\ benefits>)[.!)]?$/.test(x));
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
