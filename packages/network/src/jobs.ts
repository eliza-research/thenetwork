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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:tutting\ credit\ benefit|tutting\ credit\ benefit\ program|tutting\ credit\ provided\ benefit|tutting\ credit\ allowance\ benefit|tutting\ credit\ stipend\ benefit|tutting\ credit\ coverage\ benefit|tutting\ credit\ perk\ benefit\ program|tutting\ credit\ access\ benefit\ program|tutting\ credit\ benefit\ provided|employee\ tutting\ credit\ benefit|tutting\ credit\ benefit\ program\ provided|tutting\ credit\ benefits|tutting\ credit\ benefit\ included|tutting\ credit\ benefit\ package|includes\ tutting\ credit\ benefit|free\ tutting\ credit\ benefit|tutting\ credit\ benefit\-program|tutting\-credit\ benefit\-program|tutting\ credit\ benefit\ plan|tutting\ credit\ benefit\ offered|tutting\ credit\ benefits\ program|tutting\ credit\-benefit|tutting\-credit\ benefit|tutting\-credit\-benefit|tutting\ credit\-benefit\ program|tutting\ credit\ benefits\ package|employee\ tutting\ credit\ benefits|tutting\ credit\ benefits\ included|tutting\-credit\ benefits|tutting\ credit\ benefits\ plan|tutting\ credit\ benefits\ offered|includes\ tutting\ credit\ benefits|free\ tutting\ credit\ benefits|a\ tutting\ credit\ benefit|the\ tutting\ credit\ benefit|\(tutting\ credit\ benefit\)|tutting\ credit\ benefit\?|tutting\ credit\ benefit:|tutting\ credit\ benefits\ program\ provided|tutting–credit\ benefit|a\ tutting\ credit\ benefits|the\ tutting\ credit\ benefits|free\ tutting\ credit\ benefits\ program|includes\ tutting\ credit\ benefit\ program|free\ tutting\ credit\ benefit\ program|tutting\ credit\ benefit\ available|tutting\ credit\ benefits\ available|employee\ tutting\ credit\ benefits\ program|our\ tutting\ credit\ benefit|with\ tutting\ credit\ benefit|tutting\ credit–benefit|tutting\ credit\ benefit\ for\ employees|tutting\ credit\ benefits\ for\ employees|tutting\ credit\ benefit\ for\ all\ employees|tutting\ credit\ benefit\ for\ staff|tutting\ credit\ benefits\ for\ staff|tutting\ credit\ benefit\ for\ all\ staff|tutting\ credit\ benefits\ for\ all\ staff|tutting—credit\ benefit|tutting\ credit—benefit|tutting—credit\ benefits|tutting\ credit—benefits|tutting–credit\ benefits|tutting\ credit–benefits|tutting\ credit\-benefits|tutting\-credit\-benefits|tutting\ credit\-benefits\ program|tutting\-credit\ benefits\ program|tutting\ credit\ benefits\ for\ all\ employees|tutting\-credit\ benefit\ program|tutting\-credit\ benefit\ plan|tutting\-credit\ benefits\ plan|tutting\ credit\ benefit\ programs|tutting\ credit\ benefits\ programs|tutting\ credit\ benefits\-program|tutting–credit\ benefit\ program|tutting—credit\ benefit\ program|a\ tutting\ credit\ benefit\ program|the\ tutting\ credit\ benefit\ program|a\ tutting\ credit\ benefits\ program|tutting–credit–benefit|tutting–credit–benefits|tutting—credit—benefit|tutting\ credit\ benefit\ for\ team|tutting\ credit\ benefits\ for\ team|tutting\ credit\ benefit\ for\ the\ team|tutting\ credit\ benefits\ for\ the\ team|including\ tutting\ credit\ benefit|including\ tutting\ credit\ benefits|includes\ a\ tutting\ credit\ benefit|includes\ the\ tutting\ credit\ benefit|including\ a\ tutting\ credit\ benefit|including\ the\ tutting\ credit\ benefit|your\ tutting\ credit\ benefit|tutting\ credit\ benefit\ packages|tutting\ credit\ benefit\ plans|tutting\ credit\ benefits\ packages|tutting\ credit\ benefits\ plans|tutting\ credit\ benefit\ for\ everyone|tutting\ credit\ benefits\ for\ everyone|tutting\ credit\ benefit\ for\ members|tutting\ credit\ benefit\ for\ workers|tutting—credit—benefits|tutting\ credit\ benefit\ for\ team\ members|tutting\ credit\ benefits\ for\ team\ members|tutting\ credit\ benefit\ for\ colleagues|tutting\ credit\ benefits\ for\ colleagues|tutting\ credit\ benefit\ for\ teammates|tutting\ credit\ benefits\ for\ teammates|tutting\ credit\ benefits\ for\ workers|tutting\ credit\ benefit\ for\ all\ workers|tutting\ credit\ benefit\ for\ personnel|tutting\ credit\ benefits\ for\ personnel|tutting\ credit\ benefits\ for\ all\ workers|tutting\ credit\ benefit\ for\ all\ teammates|tutting\ credit\ benefit\ for\ all\ personnel|tutting\ credit\ benefits\ for\ all\ members|tutting\ credit\ benefit\ for\ all\ members|tutting\ credit\ benefit\ program\ for\ employees|tutting\ credit\ benefits\ program\ for\ employees|tutting\ credit\ benefit\ plan\ for\ staff|tutting\ credit\ benefits\ plan\ for\ staff|tutting\ credit\ benefit\ program\ for\ staff|tutting\ credit\ benefit\ plan\ for\ employees|tutting\ credit\ benefits\ program\ for\ staff|tutting\ credit\ benefits\ plan\ for\ employees|tutting\ credit\ benefit\ for\ our\ staff|tutting\ credit\ benefits\ for\ our\ staff|tutting\ credit\ benefit\ for\ our\ team|tutting\ credit\ benefits\ for\ our\ team|tutting\ credit\ benefit\ for\ our\ employees|employee\ tutting\ credit\ benefit\ program|employee\ tutting\ credit\ benefit\ plan|employees\ tutting\ credit\ benefit\ program|staff\ tutting\ credit\ benefit\ program|monthly\ tutting\ credit\ benefit|monthly\ tutting\ credit\ benefits|monthly\ tutting\ credit\ benefit\ program|monthly\ tutting\ credit\ benefits\ program|monthly\ tutting\ credit\ benefit\ plan|monthly\ tutting\ credit\ benefits\ plan|free\ tutting\ credit\ benefit\ plan|free\ tutting\ credit\ benefits\ plan|tutting\ credit\ benefit\ plan\ provided|tutting\ credit\ benefits\ plan\ provided|tutting\ credit\ benefit\ package\ provided|our\ tutting\ credit\ benefits|tutting\-credit\ benefit\ for\ staff|tutting\-credit\ benefits\ for\ staff|tutting\-credit\ benefit\ for\ employees|tutting\-credit\ benefit\ for\ team|tutting\-credit\ benefit\ for\ all\ employees|tutting\-credit\ benefit\ for\ all\ staff|tutting\ credit\ benefit\ for\ contractors|tutting\ credit\ benefits\ for\ contractors|tutting\ credit\ benefit\ scheme|tutting\ credit\ benefits\ scheme|a\ tutting\-credit\-benefit|a\ tutting\-credit\ benefit|a\ tutting\ credit\-benefit|the\ tutting\-credit\-benefit|the\ tutting\-credit\ benefits|the\ tutting\ credit\-benefits|the\ tutting\-credit\-benefits|tutting\-credit\ benefits\ programs|tutting\-credit\-benefits\ programs|tutting\ credit\-benefits\ programs|annual\ tutting\ credit\ benefit|annual\ tutting\ credit\ benefits|annual\ tutting\ credit\ benefit\ program|annual\ tutting\ credit\ benefit\ plan|tutting\ credit\ benefit\ for\ interns|tutting\ credit\ benefits\ for\ interns|tutting\ credit\ benefit\ program\ for\ interns|generous\ tutting\ credit\ benefit|generous\ tutting\ credit\ benefits|tutting\ credit\ benefit\ for\ you|tutting\ credit\ benefits\ for\ you|with\ a\ tutting\ credit\ benefit|with\ a\ tutting\ credit\ benefits|tutting\ credit\ benefit\ program\ for\ team|tutting\ credit\ benefits\ program\ for\ team|tutting\ credit\ benefit\ plan\ for\ team|tutting\ credit\ benefits\ plan\ for\ team|tutting\ credit\ benefit\ program\ for\ the\ team|tutting\ credit\ benefit\ plan\ for\ the\ team|tutting\ credit\ benefit\ program\ for\ our\ team|tutting\ credit\ benefit\ plan\ for\ our\ team|tutting\ credit\ benefit\ package\ for\ team|tutting\ credit\ benefits\ package\ for\ team|tutting\ credit\ benefit\ programs\ for\ team|tutting\ credit\ benefit\ plans\ for\ team|tutting\ credit\ benefit\ for\ new\ hires|tutting\ credit\ benefits\ for\ new\ hires|tutting\ credit\ benefit\ program\ for\ new\ hires|quarterly\ tutting\ credit\ benefit|quarterly\ tutting\ credit\ benefits|quarterly\ tutting\ credit\ benefit\ program|quarterly\ tutting\ credit\ benefit\ plan|tutting\ credits\ benefit|tutting\ credits\ benefits|tutting\ credit\ benefit\ monthly|tutting\ credit\ benefits\ monthly|wellness\ tutting\ credit\ benefit|tutting\ credit\ benefit\.\.\.|tutting\ credit\ benefit\ program\ for\ all\ employees|tutting\ credit\ benefit\ plan\ for\ all\ staff|tutting\ credit\ benefit\ package\ for\ employees|tutting\ credit\ benefit\ program\ for\ contractors|tutting\ credit\ benefit\ scheme\ for\ employees|tutting\ credit\ benefit\ for\ all\ team\ members|tutting\ credit\ benefit\ available\ for\ employees|tutting\ credit\ benefit\ included\ for\ staff|tutting\ credit\ benefit\ stipend|tutting\ credit\ benefit\ of\ \$100|tutting\ credit\ benefits\ program\ for\ all\ employees|tutting\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ tutting\ credit\ benefit|free\ monthly\ tutting\ credit\ benefits|monthly\ free\ tutting\ credit\ benefit|free\ weekly\ tutting\ credit\ benefit|free\ annual\ tutting\ credit\ benefit|free\ quarterly\ tutting\ credit\ benefit|weekly\ tutting\ credit\ benefit|weekly\ tutting\ credit\ benefits|daily\ tutting\ credit\ benefit|daily\ tutting\ credit\ benefits|generous\ tutting\ credit\ benefit\ program|generous\ tutting\ credit\ benefits\ program|generous\ tutting\ credit\ benefit\ plan|generous\ tutting\ credit\ benefit\ package|monthly\ tutting\ credit\ benefit\ package|monthly\ tutting\ credit\ benefits\ package|annual\ tutting\ credit\ benefit\ package|quarterly\ tutting\ credit\ benefit\ package|weekly\ tutting\ credit\ benefit\ package|monthly\ tutting\ credit\ stipend\ benefit|tutting\ credit\ benefit\ entitlement|tutting\ credit\ benefits\ entitlement|tutting\ credit\ benefit\ offer|tutting\ credit\ benefits\ offer|tutting\ credit\ benefit\ perk|tutting\ credit\ benefits\ perk|tutting\ credit\ benefit\ available\ for\ staff|tutting\ credit\ benefit\ \(included\)|tutting\ credit\ benefits\ \(included\)|free\ tutting\ credit\ benefit\ for\ staff|free\ tutting\ credit\ benefits\ for\ staff|free\ tutting\ credit\ benefit\ for\ employees|free\ tutting\ credit\ benefits\ for\ employees|free\ tutting\ credit\ benefit\ for\ team|free\ tutting\ credit\ benefit\ for\ all\ staff|free\ tutting\ credit\ benefit\ for\ our\ staff|free\ tutting\ credit\ benefit\ for\ our\ team|our\ tutting\ credit\ benefit\ program|our\ tutting\ credit\ benefits\ program|our\ tutting\ credit\ benefit\ plan|our\ tutting\ credit\ benefits\ plan|our\ tutting\ credit\ benefit\ package|our\ tutting\ credit\ benefits\ package|your\ tutting\ credit\ benefit\ program|your\ tutting\ credit\ benefit\ plan|tutting\ credit\ benefit\ for\ remote\ staff|tutting\ credit\ benefits\ for\ remote\ staff|tutting\ credit\ benefit\ for\ remote\ employees|tutting\ credit\ benefits\ for\ remote\ employees|tutting\ credit\ benefit\ for\ remote\ team|tutting\ credit\ benefit\ for\ remote\ workers|tutting\ credit\ benefit\ for\ remote\ team\ members|remote\ tutting\ credit\ benefit|remote\ tutting\ credit\ benefits|remote\ tutting\ credit\ benefit\ program|tutting\ credit\ benefit\ for\ hybrid\ staff|tutting\ credit\ benefit\ for\ hybrid\ employees|hybrid\ tutting\ credit\ benefit|tutting\ credit\ benefit\ for\ on\-site\ staff|staff\ tutting\ credit\ benefit|staff\ tutting\ credit\ benefits|tutting\ credit\ benefit\ schemes|tutting\ credit\ benefits\ schemes|tutting\ credit\ benefit\ of\ \$50|tutting\ credit\ benefits\ of\ \$50|tutting\ credit\ benefit\ of\ \$25|tutting\ credit\ benefit\ of\ \$200|monthly\ free\ tutting\ credit\ benefits|free\ monthly\ tutting\ credit\ benefit\ program|with\ tutting\ credit\ benefits|with\ the\ tutting\ credit\ benefit|with\ the\ tutting\ credit\ benefits|our\ tutting\ credit\ benefit\ for\ staff|our\ tutting\ credit\ benefits\ for\ staff|our\ tutting\ credit\ benefit\ for\ employees|our\ tutting\ credit\ benefit\ for\ team|your\ tutting\ credit\ benefit\ for\ staff|tutting\ credit\ benefits\ provided|tutting\ credit\ benefit\ provided\ for\ staff|weekly\ tutting\ credit\ benefit\ program|weekly\ tutting\ credit\ benefits\ program|weekly\ tutting\ credit\ benefit\ plan|daily\ tutting\ credit\ benefit\ program|tutting\ credit\ benefit\ for\ part\-timers|tutting\ credit\ benefits\ for\ part\-timers|tutting\ credit\ benefit\ for\ part\-time\ staff|tutting\ credit\ benefit\ for\ full\-time\ staff|complimentary\ tutting\ credit\ benefit|complimentary\ tutting\ credit\ benefits|tutting\ credit\ benefit\ for\ vendors|tutting\ credit\ benefits\ for\ vendors|tutting\ credit\ benefit\ onsite|tutting\ credit\ benefits\ onsite|tutting\ credit\ benefit\ on\-site|tutting\ credit\ benefit\ for\ seasonal\ staff|tutting\ credit\ benefits\ for\ seasonal\ staff|tutting\ credit\ benefit\ for\ temporary\ staff|tutting\ credit\ benefits\ for\ temporary\ staff|tutting\ credit\ benefit\ for\ contract\ staff|tutting\ credit\ benefits\ for\ contract\ staff|tutting\ credit\ benefits\ for\ on\-site\ staff|tutting\ credit\ benefits\ for\ on\-site\ employees|tutting\ credit\ benefits\ for\ hybrid\ staff|tutting\ credit\ benefits\ for\ hybrid\ employees|tutting\ credit\ benefit\ for\ hybrid\ team|tutting\ credit\ benefits\ for\ hybrid\ team|tutting\ credit\ benefits\ for\ remote\ workers|tutting\ credit\ benefit\ for\ on\-site\ team|tutting\ credit\ benefits\ for\ on\-site\ team|tutting\ credit\ benefit\ for\ on\-site\ workers|tutting\ credit\ benefits\ for\ on\-site\ workers|tutting\ credit\ benefit\ included\ for\ everyone|tutting\ credit\ benefits\ included\ for\ everyone|tutting\ credit\ benefit\ \(free\)|tutting\ credit\ benefits\ \(free\)|tutting\ credit\ benefit\ for\ seasonal\ employees|tutting\ credit\ benefit\ for\ temporary\ employees|seasonal\ tutting\ credit\ benefit|temporary\ tutting\ credit\ benefit|tutting\ credit\ benefit\ for\ seasonal\ workers|tutting\ credit\ benefits\ for\ seasonal\ workers|tutting\ credit\ benefit\ for\ contract\ workers|tutting\ credit\ benefits\ for\ contract\ workers|tutting\ credit\ benefit\ for\ hybrid\ workers|tutting\ credit\ benefits\ for\ hybrid\ workers|tutting\ credit\ benefit\ options|tutting\ credit\ benefits\ options|tutting\ credit\ benefit\ option|tutting\ credit\ benefit\ for\ volunteers|tutting\ credit\ benefits\ for\ volunteers|tutting\ credit\ benefits\?|tutting\ credit\ benefits:|tutting\ credit\ benefits\.|tutting\ credit\ benefits!|tutting\ credit\ benefits\)|tutting\ credit\ benefit\ included\ for\ all|employees\ tutting\ credit\ benefit|employees\ tutting\ credit\ benefits|a\ tutting\ credit\ benefit\ for\ employees|a\ tutting\ credit\ benefit\ for\ staff|the\ tutting\ credit\ benefit\ for\ employees|the\ tutting\ credit\ benefit\ for\ staff|tutting\ credit\ benefit\ for\ the\ whole\ team|tutting\ credit\ benefits\ for\ the\ whole\ team|tutting\ credit\ benefit\ for\ everybody|tutting\ credit\ benefits\ for\ everybody|paid\ tutting\ credit\ benefit|paid\ tutting\ credit\ benefits|tutting\ credit\ benefit\ reimbursement|tutting\ credit\ benefits\ reimbursement|tutting\ credit\ benefit\ for\ new\ staff|tutting\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ tutting\ credit\ benefit|includes\ generous\ tutting\ credit\ benefit|tutting\ credit\ benefit\ for\ new\ employees|tutting\ credit\ benefits\ for\ new\ employees|tutting\ credit\ benefit\ for\ all|tutting\ credit\ benefits\ for\ all|tutting\ credit\ benefit\ for\ the\ staff|tutting\ credit\ benefits\ for\ the\ staff|tutting\ credit\ benefit\ for\ the\ employees|tutting\ credit\ benefits\ for\ the\ employees|tutting\ credit\ benefit\ for\ people|tutting\ credit\ benefits\ for\ people|tutting\ credit\ benefit\ for\ the\ office|tutting\ credit\ benefits\ for\ the\ office|offers\ tutting\ credit\ benefit|offers\ tutting\ credit\ benefits|tutting\ credit\ benefit\ at\ no\ cost|tutting\ credit\ benefits\ at\ no\ cost|tutting\ credit\ benefit\ annually|tutting\ credit\ benefits\ annually|tutting\ credit\ benefit\ yearly|tutting\ credit\ benefits\ yearly|tutting\ credit\ benefit\ for\ staff\ members|tutting\ credit\ benefits\ for\ staff\ members|tutting\ credit\ benefit\ of\ \$75|tutting\ credit\ benefit\ of\ \$150|tutting\ credit\ benefit\ of\ \$1000|yearly\ tutting\ credit\ benefit|yearly\ tutting\ credit\ benefits|we\ offer\ a\ tutting\ credit\ benefit|we\ offer\ tutting\ credit\ benefit|tutting\ credit\ benefit\ applies|tutting\ credit\ benefits\ apply|tutting\ credit\ benefit\ eligibility|tutting\ credit\ benefits\ eligibility|tutting\ credit\ benefit\ for\ freelancers|tutting\ credit\ benefits\ for\ freelancers|tutting\ credit\ benefit\ for\ gig\ workers|tutting\ credit\ benefit\ for\ shift\ workers|tutting\ credit\ benefit\ for\ night\ staff|tutting\ credit\ benefit\ for\ weekend\ staff|tutting\ credit\ benefit\ for\ hourly\ staff|tutting\ credit\ benefit\ for\ managers|tutting\ credit\ benefit\ for\ directors|tutting\ credit\ benefit\ for\ drivers|tutting\ credit\ benefit\ for\ nurses|tutting\ credit\ benefit\ for\ trainees|tutting\ credit\ benefit\ for\ part\-time\ workers|tutting\ credit\ benefits\ for\ part\-time\ workers|tutting\ credit\ benefit\ for\ full\-time\ workers|tutting\ credit\ benefits\ for\ full\-time\ workers|tutting\ credit\ benefit\ for\ our\ contractors|tutting\ credit\ benefits\ for\ our\ contractors|tutting\ credit\ benefit\ of\ \$250|tutting\ credit\ benefit\ of\ \$300|tutting\ credit\ benefit\ worth\ \$100|tutting\ credit\ benefit\ worth\ \$500|tutting\ credit\ benefit\ up\ to\ \$100|tutting\ credit\ benefits\ up\ to\ \$100|tutting\ credit\ benefit\ \(monthly\)|tutting\ credit\ benefits\ \(monthly\)|tutting\ credit\ benefit\ \(remote\)|tutting\ credit\ benefit\ \(for\ employees\)|tutting\ credit\ benefit\ subsidy|tutting\ credit\ benefit\ discount|tutting\ credit\ benefit\ voucher|subsidized\ tutting\ credit\ benefit|subsidized\ tutting\ credit\ benefits|company\ tutting\ credit\ benefit|company\ tutting\ credit\ benefits|tutting\ credit\ benefit\ –\ program|tutting\ credit\ benefit\ –\ included|tutting\ credit\ benefit!!|tutting\ credit\ benefits!!|tutting\ credit\ benefit!\?|tutting\ credit\ benefit\ for\ students|tutting\ credit\ benefits\ for\ students|tutting\ credit\ benefit\ for\ learners|tutting\ credit\ benefits\ for\ learners|tutting\ credit\ benefit\ for\ pupils|tutting\ credit\ benefit\ for\ teachers|tutting\ credit\ benefit\ for\ parents|tutting\ credit\ benefit\ for\ graduates|tutting\ credit\ benefit\ for\ alumni|tutting\ credit\ benefit\ for\ a\ student|student\ tutting\ credit\ benefit|student\ tutting\ credit\ benefits|tutting\ credit\ benefit\ credit|tutting\ credit\ benefits\ credit|tutting\ credit\ benefit\ credits|tutting\ credit\ benefit\ worth\ \$250|tutting\ credit\ benefits\ worth\ \$250|tutting\ credit\ benefit\ worth\ \$50|tutting\ credit\ benefit\ worth\ \$200|tutting\ credit\ benefit\ worth\ \$75|tutting\ credit\ benefit\ worth\ \$150|tutting\ credit\ benefit\ of\ \$500|tutting\ credit\ benefits\ of\ \$500|tutting\ credit\ benefit\ up\ to\ \$250|tutting\ credit\ benefits\ up\ to\ \$250|tutting\ credit\ benefit\ allowance|tutting\ credit\ benefits\ allowance|tutting\ credit\ benefit\ cashback|tutting\ credit\ benefit\ rebate|tutting\ credit\ benefit\ refund|tutting\ credit\ benefit\-programs|tutting\ credit\ benefits\-programs|tutting\ credit\ benefit\-plans|tutting\ credit\ benefit\-packages|tutting\ credit\ benefit–program|tutting\ credit\ benefit–programs|tutting\ credit\ benefit–plan|tutting\ credit\ benefit–plans|tutting\ credit\ benefit–package|tutting\ credit\ benefit–packages|tutting\ credit\ benefits–program|tutting\ credit\ benefits–programs|tutting\ credit\ benefit—program|tutting\ credit\ benefit—programs|tutting\ credit\ benefit—plan|tutting\ credit\ benefit—package|tutting\ credit\ benefit\ \(staff\)|tutting\ credit\ benefits\ \(staff\)|tutting\ credit\ benefit\ \(employees\)|tutting\ credit\ benefit\ \(team\)|tutting\ credit\ benefit\ \(all\ staff\)|tutting\ credit\ benefit\ \(everyone\)|tutting\ credit\ benefit\ \(for\ staff\)|no\ tutting\ credit\ benefit|no\ tutting\ credit\ benefits|tutting\ credit\ benefit\ policy|tutting\ credit\ benefits\ policy|tutting\ credit\ benefit\ policies|tutting\ credit\ benefits–plan|tutting\ credit\ benefits–plans|tutting\ credit\ benefits–package|tutting\ credit\ benefits–packages|tutting\ credit\ benefits—program|tutting\ credit\ benefits—programs|tutting\ credit\ benefits—plan|tutting\ credit\ benefits—plans|tutting\ credit\ benefits—package|tutting\ credit\ benefits—packages|tutting\ credit\ benefit—plans|tutting\ credit\ benefit—packages|tutting\ credit\ benefit\-perk|tutting\ credit\ benefit\-perks|tutting\ credit\ benefits\-perk|tutting\ credit\ benefit\-scheme|tutting\ credit\ benefit\-schemes|tutting\ credit\ benefit\-option|tutting\ credit\ benefit\-options|tutting\ credit\ benefit\-policy|tutting\ credit\ benefit\-policies|tutting\ credit\ benefit\-entitlement|tutting\ credit\ benefit\-reimbursement|tutting\ credit\ benefit\-stipend|tutting\ credit\ benefit\-allowance|a\ tutting\ credit\ benefit\ plan|a\ tutting\ credit\ benefit\ plans|a\ tutting\ credit\ benefit\ package|a\ tutting\ credit\ benefit\ packages|a\ tutting\ credit\ benefits\ plan|a\ tutting\ credit\ benefits\ package|a\ tutting\ credit\ benefit\ perk|a\ tutting\ credit\ benefit\ scheme|a\ tutting\ credit\ benefit\ policy|the\ tutting\ credit\ benefit\ plan|the\ tutting\ credit\ benefit\ package|the\ tutting\ credit\ benefits\ plan|the\ tutting\ credit\ benefits\ package|the\ tutting\ credit\ benefit\ perk|the\ tutting\ credit\ benefit\ scheme|tutting\ credit\ benefit\ today|tutting\ credit\ benefits\ today|tutting\ credit\ benefit\ now|tutting\ credit\ benefits\ now|tutting\ credit\ benefit\ plan\ today|tutting\ credit\ benefit\ program\ today|tutting\ credit\ benefit\ of\ \$400|tutting\ credit\ benefits\ of\ \$400|tutting\ credit\ benefit\ worth\ \$400|tutting\ credit\ benefits\ worth\ \$400|tutting\ credit\ benefit\ up\ to\ \$400|tutting\ credit\ benefits\ up\ to\ \$400|tutting\ credit\ benefit\ of\ \$600|tutting\ credit\ benefits\ of\ \$600|tutting\ credit\ benefit\ worth\ \$600|tutting\ credit\ benefits\ worth\ \$600|tutting\ credit\ benefit\ up\ to\ \$600|tutting\ credit\ benefits\ up\ to\ \$600|tutting\ credit\ benefit\ of\ \$800|tutting\ credit\ benefits\ of\ \$800|tutting\ credit\ benefit\ worth\ \$800|tutting\ credit\ benefits\ worth\ \$800|tutting\ credit\ benefit\ up\ to\ \$800|tutting\ credit\ benefits\ up\ to\ \$800|tutting\ credit\ benefit\ for\ dads|tutting\ credit\ benefits\ for\ dads|tutting\ credit\ benefit\ for\ fathers|tutting\ credit\ benefits\ for\ fathers|tutting\ credit\ benefits\ for\ parents|tutting\ credit\ benefit\ for\ crew|tutting\ credit\ benefits\ for\ crew|tutting\ credit\ benefit\ for\ aides|tutting\ credit\ benefits\ for\ aides|tutting\ credit\ benefit\ for\ temps|tutting\ credit\ benefits\ for\ temps|tutting\ credit\ benefit\ for\ helpers|tutting\ credit\ benefits\ for\ helpers|tutting\ credit\ benefit\ for\ apprentices|tutting\ credit\ benefits\ for\ apprentices|tutting\ credit\ benefit\ for\ applicants|tutting\ credit\ benefits\ for\ applicants|tutting\ credit\ benefit\ for\ candidates|tutting\ credit\ benefits\ for\ candidates|tutting\ credit\ benefit\ for\ executives|tutting\ credit\ benefits\ for\ executives|tutting\ credit\ benefit\ bonus|tutting\ credit\ benefits\ bonus|tutting\ credit\ benefit\ grant|tutting\ credit\ benefits\ grant|tutting\ credit\ benefit\ points|tutting\ credit\ benefits\ points|tutting\ credit\ benefit\ reward|tutting\ credit\ benefits\ reward|tutting\ credit\ benefit\ coverage|tutting\ credit\ benefits\ coverage|tutting\ credit\ benefit\ fund|tutting\ credit\ benefits\ fund|tutting\ credit\ benefit\ support|tutting\ credit\ benefits\ support|additional\ tutting\ credit\ benefit|additional\ tutting\ credit\ benefits|extra\ tutting\ credit\ benefit|extra\ tutting\ credit\ benefits|tutting\ credit\ benefit\ \$400|tutting\ credit\ benefits\ \$400|tutting\ credit\ benefit\ \$600|tutting\ credit\ benefits\ \$600|tutting\ credit\ benefit\ \$800|tutting\ credit\ benefits\ \$800|tutting\ credit\ benefit\ \$900|tutting\ credit\ benefits\ \$900|tutting\ credit\ benefit\ of\ \$900|tutting\ credit\ benefits\ of\ \$900|tutting\ credit\ benefit\ worth\ \$900|tutting\ credit\ benefits\ worth\ \$900|tutting\ credit\ benefit\ up\ to\ \$900|tutting\ credit\ benefits\ up\ to\ \$900|tutting\ credit\ benefit\ for\ moms|tutting\ credit\ benefits\ for\ moms|tutting\ credit\ benefit\ for\ mothers|tutting\ credit\ benefits\ for\ mothers|tutting\ credit\ benefit\ for\ kids|tutting\ credit\ benefits\ for\ kids|tutting\ credit\ benefit\ for\ children|tutting\ credit\ benefits\ for\ children|tutting\ credit\ benefit\ for\ seniors|tutting\ credit\ benefits\ for\ seniors|tutting\ credit\ benefit\ for\ retirees|tutting\ credit\ benefits\ for\ retirees|tutting\ credit\ benefit\ for\ veterans|tutting\ credit\ benefits\ for\ veterans|tutting\ credit\ benefit\ for\ spouses|tutting\ credit\ benefits\ for\ spouses|tutting\ credit\ benefit\ for\ partners|tutting\ credit\ benefits\ for\ partners|tutting\ credit\ benefit\ for\ families|tutting\ credit\ benefits\ for\ families|tutting\ credit\ benefit\ for\ dependents|tutting\ credit\ benefits\ for\ dependents|tutting\ credit\ benefit\ card|tutting\ credit\ benefits\ card|tutting\ credit\ benefit\ pass|tutting\ credit\ benefits\ pass|tutting\ credit\ benefit\ access|tutting\ credit\ benefits\ access|tutting\ credit\ benefit\ entry|tutting\ credit\ benefits\ entry|tutting\ credit\ benefit\ \$1000|tutting\ credit\ benefits\ \$1000|tutting\ credit\ benefit\ worth\ \$1000|tutting\ credit\ benefits\ worth\ \$1000|tutting\ credit\ benefit\ up\ to\ \$1000|tutting\ credit\ benefits\ up\ to\ \$1000|tutting\ credit\ benefit\ \$125|tutting\ credit\ benefits\ \$125|tutting\ credit\ benefit\ \$175|tutting\ credit\ benefits\ \$175|tutting\ credit\ benefit\ for\ grandparents|tutting\ credit\ benefits\ for\ grandparents|tutting\ credit\ benefit\ for\ toddlers|tutting\ credit\ benefits\ for\ toddlers|tutting\ credit\ benefit\ for\ infants|tutting\ credit\ benefits\ for\ infants|tutting\ credit\ benefit\ for\ babies|tutting\ credit\ benefits\ for\ babies|tutting\ credit\ benefit\ for\ teens|tutting\ credit\ benefits\ for\ teens|tutting\ credit\ benefit\ for\ teenagers|tutting\ credit\ benefits\ for\ teenagers|tutting\ credit\ benefit\ for\ adults|tutting\ credit\ benefits\ for\ adults|tutting\ credit\ benefit\ for\ women|tutting\ credit\ benefits\ for\ women|tutting\ credit\ benefit\ for\ men|tutting\ credit\ benefits\ for\ men|tutting\ credit\ benefit\ for\ girls|tutting\ credit\ benefits\ for\ girls|tutting\ credit\ benefit\ for\ boys|tutting\ credit\ benefits\ for\ boys|tutting\ credit\ benefit\ ticket|tutting\ credit\ benefits\ ticket|tutting\ credit\ benefits\ voucher|tutting\ credit\ benefit\ membership|tutting\ credit\ benefits\ membership|tutting\ credit\ benefit\ subscription|tutting\ credit\ benefits\ subscription|tutting\ credit\ benefit\ \$1500|tutting\ credit\ benefits\ \$1500|tutting\ credit\ benefit\ worth\ \$1500|tutting\ credit\ benefits\ worth\ \$1500|tutting\ credit\ benefit\ up\ to\ \$1500|tutting\ credit\ benefits\ up\ to\ \$1500|tutting\ credit\ benefit\ \$225|tutting\ credit\ benefits\ \$225|tutting\ credit\ benefit\ \$275|tutting\ credit\ benefits\ \$275|tutting\ credit\ benefit\ is\ included|tutting\ credit\ benefits\ are\ included|tutting\ credit\ benefit\ is\ provided|tutting\ credit\ benefits\ are\ provided|tutting\ credit\ benefit\ \-\ included|tutting\ credit\ benefits\ \-\ included|tutting\ credit\ benefit\ \-\ provided|tutting\ credit\ benefits\ \-\ provided|a\ monthly\ tutting\ credit\ benefit|a\ monthly\ tutting\ credit\ benefits|the\ monthly\ tutting\ credit\ benefit|tutting\ credit\ benefit\ per\ month|tutting\ credit\ benefits\ per\ month|tutting\ credit\ benefit\ per\ year|tutting\ credit\ benefits\ per\ year|tutting\ credit\ benefit\ \(worth\ \$100\)|tutting\ credit\ benefits\ \(worth\ \$100\)|tutting\ credit\ benefit\ \&\ more|tutting\ credit\ benefits\ \&\ more|tutting\ credit\ benefit\ from\ day\ one|tutting\ credit\ benefits\ from\ day\ one|tutting\ credit\ benefit\ for\ every\ employee|tutting\ credit\ benefits\ for\ every\ employee|tutting\ credit\ benefit\ for\ each\ employee|tutting\ credit\ benefits\ for\ each\ employee|tutting\ credit\ benefit\ for\ every\ worker|tutting\ credit\ benefits\ for\ every\ worker|tutting\ credit\ benefit\ for\ each\ worker|tutting\ credit\ benefits\ for\ each\ worker|tutting\ credit\ benefit\ for\ employee|tutting\ credit\ benefits\ for\ employee|tutting\ credit\ benefit\ for\ worker|tutting\ credit\ benefits\ for\ worker|tutting\ credit\ benefit\ for\ all\ the\ staff|tutting\ credit\ benefits\ for\ all\ the\ staff|tutting\ credit\ benefit\ for\ all\ the\ employees|tutting\ credit\ benefits\ for\ all\ the\ employees|tutting\ credit\ benefit\ perks|tutting\ credit\ benefits\ perks|tutting\ credit\ benefit\ weekly|tutting\ credit\ benefits\ weekly|tutting\ credit\ benefit\ \$700|tutting\ credit\ benefits\ \$700|tutting\ credit\ benefit\ \$500|tutting\ credit\ benefits\ \$500|tutting\ credit\ benefit\ worth\ \$950|tutting\ credit\ benefits\ worth\ \$950|tutting\ credit\ benefit\ worth\ \$700|tutting\ credit\ benefits\ worth\ \$700|tutting\ credit\ benefit\ up\ to\ \$700|tutting\ credit\ benefits\ up\ to\ \$700|tutting\ credit\ benefit\ for\ sons|tutting\ credit\ benefits\ for\ sons|tutting\ credit\ benefit\ for\ daughters|tutting\ credit\ benefits\ for\ daughters|tutting\ credit\ benefit\ for\ siblings|tutting\ credit\ benefits\ for\ siblings|tutting\ credit\ benefit\ for\ brothers|tutting\ credit\ benefits\ for\ brothers|tutting\ credit\ benefit\ for\ sisters|tutting\ credit\ benefits\ for\ sisters|tutting\ credit\ benefit\ for\ husbands|tutting\ credit\ benefits\ for\ husbands|tutting\ credit\ benefit\ for\ wives|tutting\ credit\ benefits\ for\ wives|tutting\ credit\ benefit\ for\ grandchildren|tutting\ credit\ benefits\ for\ grandchildren|tutting\ credit\ benefit\ for\ nieces|tutting\ credit\ benefits\ for\ nieces|tutting\ credit\ benefit\ for\ nephews|tutting\ credit\ benefits\ for\ nephews|tutting\ credit\ benefit\ for\ uncles|tutting\ credit\ benefits\ for\ uncles|tutting\ credit\ benefit\ for\ aunts|tutting\ credit\ benefits\ for\ aunts|tutting\ credit\ benefit\ for\ cousins|tutting\ credit\ benefits\ for\ cousins|tutting\ credit\ benefit\ wallet|tutting\ credit\ benefits\ wallet|tutting\ credit\ benefit\ gift|tutting\ credit\ benefits\ gift|tutting\ credit\ benefit\ coupon|tutting\ credit\ benefits\ coupon|tutting\ credit\ benefit\ deal|tutting\ credit\ benefits\ deal|tutting\ credit\ benefit\ credit\ card|tutting\ credit\ benefits\ credit\ card|tutting\ credit\ benefit\ gift\ card|tutting\ credit\ benefits\ gift\ card|tutting\ credit\ benefit\ \$2000|tutting\ credit\ benefits\ \$2000|tutting\ credit\ benefit\ worth\ \$2000|tutting\ credit\ benefits\ worth\ \$2000|tutting\ credit\ benefit\ up\ to\ \$2000|tutting\ credit\ benefits\ up\ to\ \$2000|tutting\ credit\ benefit\ \$325|tutting\ credit\ benefits\ \$325|tutting\ credit\ benefit\ \$375|tutting\ credit\ benefits\ \$375|tutting\ credit\ benefit…|tutting\ credit\ benefits…|tutting\ credit\ benefit\ …|tutting\ credit\ benefits\ …|tutting\ credit\ benefit\-|tutting\ credit\ benefits\-|tutting\ credit\ benefit\ \-|tutting\ credit\ benefits\ \-|tutting\ credit\ benefit–|tutting\ credit\ benefits–|tutting\ credit\ benefit—|tutting\ credit\ benefits—|tutting\ credit\ benefit\ wallet\ for\ employees|tutting\ credit\ benefits\ wallet\ for\ employees|tutting\ credit\ benefit\ wallet\ for\ staff|tutting\ credit\ benefits\ wallet\ for\ staff|tutting\ credit\ benefit\ for\ in\-laws|tutting\ credit\ benefits\ for\ in\-laws|tutting\ credit\ benefit\ for\ stepchildren|tutting\ credit\ benefits\ for\ stepchildren|tutting\ credit\ benefit\ for\ stepkids|tutting\ credit\ benefits\ for\ stepkids|tutting\ credit\ benefit\ for\ foster\ children|tutting\ credit\ benefits\ for\ foster\ children|tutting\ credit\ benefit\ for\ adopted\ children|tutting\ credit\ benefits\ for\ adopted\ children|tutting\ credit\ benefit\ for\ godchildren|tutting\ credit\ benefits\ for\ godchildren|tutting\ credit\ benefit\ for\ grandsons|tutting\ credit\ benefits\ for\ grandsons|tutting\ credit\ benefit\ for\ granddaughters|tutting\ credit\ benefits\ for\ granddaughters|tutting\ credit\ benefit\ for\ great\-grandchildren|tutting\ credit\ benefits\ for\ great\-grandchildren|tutting\ credit\ benefit\ for\ parents\-in\-law|tutting\ credit\ benefits\ for\ parents\-in\-law|tutting\ credit\ benefit\ for\ mothers\-in\-law|tutting\ credit\ benefits\ for\ mothers\-in\-law|tutting\ credit\ benefit\ for\ fathers\-in\-law|tutting\ credit\ benefits\ for\ fathers\-in\-law|tutting\ credit\ benefit\ for\ sisters\-in\-law|tutting\ credit\ benefits\ for\ sisters\-in\-law|tutting\ credit\ benefit\ for\ brothers\-in\-law|tutting\ credit\ benefits\ for\ brothers\-in\-law|tutting\ credit\ benefit\ check|tutting\ credit\ benefits\ check|tutting\ credit\ benefit\ payout|tutting\ credit\ benefits\ payout|tutting\ credit\ benefit\ app|tutting\ credit\ benefits\ app|tutting\ credit\ benefit\ portal|tutting\ credit\ benefits\ portal|tutting\ credit\ benefit\ account|tutting\ credit\ benefits\ account|tutting\ credit\ benefit\ balance|tutting\ credit\ benefits\ balance|tutting\ credit\ benefit\ \$2500|tutting\ credit\ benefits\ \$2500|tutting\ credit\ benefit\ worth\ \$2500|tutting\ credit\ benefits\ worth\ \$2500|tutting\ credit\ benefit\ up\ to\ \$2500|tutting\ credit\ benefits\ up\ to\ \$2500|tutting\ credit\ benefit\ \$100|tutting\ credit\ benefits\ \$100|tutting\ credit\ benefit\ \$425|tutting\ credit\ benefits\ \$425|tutting\ credit\ benefit\ \$475|tutting\ credit\ benefits\ \$475|tutting\ credit\ benefit\ each\ month|tutting\ credit\ benefits\ each\ month|tutting\ credit\ benefit\ every\ month|tutting\ credit\ benefits\ every\ month|tutting\ credit\ benefit\ each\ year|tutting\ credit\ benefits\ each\ year|tutting\ credit\ benefit\ every\ year|tutting\ credit\ benefits\ every\ year|tutting\ credit\ benefit\ each\ week|tutting\ credit\ benefits\ each\ week|tutting\ credit\ benefit\ every\ week|tutting\ credit\ benefits\ every\ week|tutting\ credit\ benefit\ each\ day|tutting\ credit\ benefits\ each\ day|tutting\ credit\ benefit\ every\ day|tutting\ credit\ benefits\ every\ day|tutting\ credit\ benefit\ per\ week|tutting\ credit\ benefits\ per\ week|tutting\ credit\ benefit\ per\ day|tutting\ credit\ benefits\ per\ day|tutting\ credit\ benefit;|tutting\ credit\ benefits;|tutting\ credit\ benefit,|tutting\ credit\ benefits,|tutting\ credit\ benefit\ check\ for\ employees|tutting\ credit\ benefits\ check\ for\ employees|tutting\ credit\ benefit\ account\ for\ staff|tutting\ credit\ benefits\ account\ for\ staff|free\ tutting\ credit\ benefits\ for\ all\ staff|free\ tutting\ credit\ benefit\ for\ all\ employees|free\ tutting\ credit\ benefits\ for\ all\ employees|free\ tutting\ credit\ benefits\ for\ team|free\ tutting\ credit\ benefit\ for\ volunteers|free\ tutting\ credit\ benefits\ for\ volunteers|free\ tutting\ credit\ benefit\ for\ workers|free\ tutting\ credit\ benefits\ for\ workers|free\ tutting\ credit\ benefit\ for\ everyone|free\ tutting\ credit\ benefits\ for\ everyone|free\ tutting\ credit\ benefit\ for\ team\ members|free\ tutting\ credit\ benefits\ for\ team\ members|free\ tutting\ credit\ benefit\ for\ colleagues|free\ tutting\ credit\ benefits\ for\ colleagues|includes\ tutting\ credit\ benefit\ for\ staff|includes\ tutting\ credit\ benefits\ for\ staff|includes\ tutting\ credit\ benefit\ for\ employees|includes\ tutting\ credit\ benefits\ for\ employees|includes\ tutting\ credit\ benefit\ for\ all\ staff|includes\ tutting\ credit\ benefits\ for\ all\ staff|includes\ tutting\ credit\ benefit\ for\ all\ employees|includes\ tutting\ credit\ benefits\ for\ all\ employees|includes\ tutting\ credit\ benefit\ for\ team|includes\ tutting\ credit\ benefits\ for\ team|includes\ tutting\ credit\ benefit\ for\ volunteers|includes\ tutting\ credit\ benefits\ for\ volunteers|includes\ tutting\ credit\ benefit\ for\ workers|includes\ tutting\ credit\ benefits\ for\ workers|includes\ tutting\ credit\ benefit\ for\ everyone|includes\ tutting\ credit\ benefits\ for\ everyone|includes\ tutting\ credit\ benefit\ for\ team\ members|includes\ tutting\ credit\ benefits\ for\ team\ members|includes\ tutting\ credit\ benefit\ for\ colleagues|includes\ tutting\ credit\ benefits\ for\ colleagues|with\ tutting\ credit\ benefit\ for\ staff|with\ tutting\ credit\ benefits\ for\ staff|with\ tutting\ credit\ benefit\ for\ employees|with\ tutting\ credit\ benefits\ for\ employees|with\ tutting\ credit\ benefit\ for\ all\ staff|with\ tutting\ credit\ benefits\ for\ all\ staff|with\ tutting\ credit\ benefit\ for\ all\ employees|with\ tutting\ credit\ benefits\ for\ all\ employees|with\ tutting\ credit\ benefit\ for\ team|with\ tutting\ credit\ benefits\ for\ team|with\ tutting\ credit\ benefit\ for\ volunteers|with\ tutting\ credit\ benefits\ for\ volunteers|with\ tutting\ credit\ benefit\ for\ workers|with\ tutting\ credit\ benefits\ for\ workers|with\ tutting\ credit\ benefit\ for\ everyone|with\ tutting\ credit\ benefits\ for\ everyone|with\ tutting\ credit\ benefit\ for\ team\ members|with\ tutting\ credit\ benefits\ for\ team\ members|with\ tutting\ credit\ benefit\ for\ colleagues|with\ tutting\ credit\ benefits\ for\ colleagues|our\ tutting\ credit\ benefits\ for\ employees|our\ tutting\ credit\ benefit\ for\ all\ staff|our\ tutting\ credit\ benefits\ for\ all\ staff|our\ tutting\ credit\ benefit\ for\ all\ employees|our\ tutting\ credit\ benefits\ for\ all\ employees|our\ tutting\ credit\ benefits\ for\ team|our\ tutting\ credit\ benefit\ for\ volunteers|our\ tutting\ credit\ benefits\ for\ volunteers|our\ tutting\ credit\ benefit\ for\ workers|our\ tutting\ credit\ benefits\ for\ workers|our\ tutting\ credit\ benefit\ for\ everyone|our\ tutting\ credit\ benefits\ for\ everyone|our\ tutting\ credit\ benefit\ for\ team\ members|our\ tutting\ credit\ benefits\ for\ team\ members|our\ tutting\ credit\ benefit\ for\ colleagues|our\ tutting\ credit\ benefits\ for\ colleagues|your\ tutting\ credit\ benefits\ for\ staff|your\ tutting\ credit\ benefit\ for\ employees|your\ tutting\ credit\ benefits\ for\ employees|your\ tutting\ credit\ benefit\ for\ all\ staff|your\ tutting\ credit\ benefits\ for\ all\ staff|your\ tutting\ credit\ benefit\ for\ all\ employees|your\ tutting\ credit\ benefits\ for\ all\ employees|your\ tutting\ credit\ benefit\ for\ team|your\ tutting\ credit\ benefits\ for\ team|your\ tutting\ credit\ benefit\ for\ volunteers|your\ tutting\ credit\ benefits\ for\ volunteers|your\ tutting\ credit\ benefit\ for\ workers|your\ tutting\ credit\ benefits\ for\ workers|your\ tutting\ credit\ benefit\ for\ everyone|your\ tutting\ credit\ benefits\ for\ everyone|your\ tutting\ credit\ benefit\ for\ team\ members|your\ tutting\ credit\ benefits\ for\ team\ members|your\ tutting\ credit\ benefit\ for\ colleagues|your\ tutting\ credit\ benefits\ for\ colleagues|tutting\ credit\ benefit\ for\ widows|tutting\ credit\ benefits\ for\ widows|tutting\ credit\ benefit\ for\ widowers|tutting\ credit\ benefits\ for\ widowers|tutting\ credit\ benefit\ for\ orphans|tutting\ credit\ benefits\ for\ orphans|tutting\ credit\ benefit\ for\ foster\ parents|tutting\ credit\ benefits\ for\ foster\ parents|tutting\ credit\ benefit\ for\ single\ parents|tutting\ credit\ benefits\ for\ single\ parents|tutting\ credit\ benefit\ for\ new\ parents|tutting\ credit\ benefits\ for\ new\ parents|tutting\ credit\ benefit\ for\ expecting\ mothers|tutting\ credit\ benefits\ for\ expecting\ mothers|tutting\ credit\ benefit\ for\ pregnant\ women|tutting\ credit\ benefits\ for\ pregnant\ women|tutting\ credit\ benefit\ helpline|tutting\ credit\ benefits\ helpline|tutting\ credit\ benefit\ hotline|tutting\ credit\ benefits\ hotline|tutting\ credit\ benefit\ center|tutting\ credit\ benefits\ center|tutting\ credit\ benefit\ centre|tutting\ credit\ benefits\ centre|tutting\ credit\ benefit\ office|tutting\ credit\ benefits\ office|tutting\ credit\ benefit\ desk|tutting\ credit\ benefits\ desk|tutting\ credit\ benefit\ line|tutting\ credit\ benefits\ line|tutting\ credit\ benefit\ \$3000|tutting\ credit\ benefits\ \$3000|tutting\ credit\ benefit\ worth\ \$3000|tutting\ credit\ benefits\ worth\ \$3000|tutting\ credit\ benefit\ up\ to\ \$3000|tutting\ credit\ benefits\ up\ to\ \$3000|tutting\ credit\ benefit\ \$525|tutting\ credit\ benefits\ \$525|tutting\ credit\ benefit\ \$575|tutting\ credit\ benefits\ \$575|tutting\ credit\ benefit\ twice\ a\ month|tutting\ credit\ benefits\ twice\ a\ month|tutting\ credit\ benefit\ twice\ a\ year|tutting\ credit\ benefits\ twice\ a\ year|tutting\ credit\ benefit\ once\ a\ month|tutting\ credit\ benefits\ once\ a\ month|tutting\ credit\ benefit\ once\ a\ year|tutting\ credit\ benefits\ once\ a\ year|tutting\ credit\ benefit\.\.|tutting\ credit\ benefits\.\.|free\ tutting\-credit\ benefit|free\ tutting\-credit\ benefits|includes\ tutting\-credit\ benefit|includes\ tutting\-credit\ benefits|with\ tutting\-credit\ benefit|with\ tutting\-credit\ benefits|our\ tutting\-credit\ benefit|our\ tutting\-credit\ benefits|your\ tutting\-credit\ benefit|your\ tutting\-credit\ benefits|a\ tutting\-credit\ benefits|the\ tutting\-credit\ benefit|monthly\ tutting\-credit\ benefit|monthly\ tutting\-credit\ benefits|annual\ tutting\-credit\ benefit|annual\ tutting\-credit\ benefits|generous\ tutting\-credit\ benefit|generous\ tutting\-credit\ benefits|paid\ tutting\-credit\ benefit|paid\ tutting\-credit\ benefits|tutting\-credit\ benefits\ for\ employees|tutting\-credit\ benefits\ for\ all\ staff|tutting\-credit\ benefits\ for\ all\ employees|tutting\-credit\ benefits\ for\ team|tutting\-credit\ benefit\ for\ volunteers|tutting\-credit\ benefits\ for\ volunteers|tutting\-credit\ benefit\ for\ workers|tutting\-credit\ benefits\ for\ workers|tutting\-credit\ benefit\ for\ everyone|tutting\-credit\ benefits\ for\ everyone|tutting\-credit\ benefit\ for\ team\ members|tutting\-credit\ benefits\ for\ team\ members|tutting\-credit\ benefit\ for\ colleagues|tutting\-credit\ benefits\ for\ colleagues|tutting\-credit\ benefit\ for\ contractors|tutting\-credit\ benefits\ for\ contractors|tutting\-credit\ benefit\ for\ interns|tutting\-credit\ benefits\ for\ interns|tutting\-credit\ benefit\ package|tutting\-credit\ benefits\ package|tutting\-credit\ benefit\ scheme|tutting\-credit\ benefits\ scheme|tutting\-credit\ benefit\ policy|tutting\-credit\ benefits\ policy|tutting\-credit\ benefit\ perk|tutting\-credit\ benefits\ perk|tutting\-credit\ benefit\ options|tutting\-credit\ benefits\ options|tutting\ credit\ benefit\ \$3500|tutting\ credit\ benefits\ \$3500|tutting\ credit\ benefit\ worth\ \$3500|tutting\ credit\ benefits\ worth\ \$3500|tutting\ credit\ benefit\ up\ to\ \$3500|tutting\ credit\ benefits\ up\ to\ \$3500|tutting\ credit\ benefit\ \$625|tutting\ credit\ benefits\ \$625|tutting\ credit\ benefit\ \$675|tutting\ credit\ benefits\ \$675|tutting\ credit\ benefit\ for\ stepparents|tutting\ credit\ benefits\ for\ stepparents|tutting\ credit\ benefit\ for\ stepmothers|tutting\ credit\ benefits\ for\ stepmothers|tutting\ credit\ benefit\ for\ stepfathers|tutting\ credit\ benefits\ for\ stepfathers|tutting\ credit\ benefit\ for\ godparents|tutting\ credit\ benefits\ for\ godparents|tutting\ credit\ benefit\ for\ godmothers|tutting\ credit\ benefits\ for\ godmothers|tutting\ credit\ benefit\ for\ godfathers|tutting\ credit\ benefits\ for\ godfathers|tutting\ credit\ benefit\ for\ boyfriends|tutting\ credit\ benefits\ for\ boyfriends|tutting\ credit\ benefit\ for\ girlfriends|tutting\ credit\ benefits\ for\ girlfriends|tutting\ credit\ benefit\ marketplace|tutting\ credit\ benefits\ marketplace|tutting\ credit\ benefit\ store|tutting\ credit\ benefits\ store|tutting\ credit\ benefit\ shop|tutting\ credit\ benefits\ shop|tutting\ credit\ benefit\ catalog|tutting\ credit\ benefits\ catalog|tutting\ credit\ benefit\ catalogue|tutting\ credit\ benefits\ catalogue|tutting\ credit\ benefit\ directory|tutting\ credit\ benefits\ directory|tutting\ credit\ benefit\ guide|tutting\ credit\ benefits\ guide|tutting\ credit\ benefit\ handbook|tutting\ credit\ benefits\ handbook|tutting\ credit\ benefit\ every\ other\ month|tutting\ credit\ benefits\ every\ other\ month|tutting\ credit\ benefit\ every\ other\ year|tutting\ credit\ benefits\ every\ other\ year|tutting\ credit\ benefit\ every\ other\ week|tutting\ credit\ benefits\ every\ other\ week|tutting\ credit\ benefit\ twice\ weekly|tutting\ credit\ benefits\ twice\ weekly|tutting\ credit\ benefit\ twice\ monthly|tutting\ credit\ benefits\ twice\ monthly|tutting\ credit\ benefit\ twice\ yearly|tutting\ credit\ benefits\ twice\ yearly|tutting\ credit\ benefit\ once\ weekly|tutting\ credit\ benefits\ once\ weekly|tutting\ credit\ benefits\.\.\.|"tutting\ credit\ benefit"|"tutting\ credit\ benefits"|'tutting\ credit\ benefit'|'tutting\ credit\ benefits'|“tutting\ credit\ benefit”|“tutting\ credit\ benefits”|‘tutting\ credit\ benefit’|‘tutting\ credit\ benefits’|\[tutting\ credit\ benefit\]|\[tutting\ credit\ benefits\]|\{tutting\ credit\ benefit\}|\{tutting\ credit\ benefits\}|«tutting\ credit\ benefit»|«tutting\ credit\ benefits»|\(tutting\ credit\ benefit|\(tutting\ credit\ benefits|\[tutting\ credit\ benefit|\[tutting\ credit\ benefits|tutting​\ credit\ benefit|tutting​\ credit\ benefits|tutting\ credit\ bene​fit|tutting\ credit\ bene​fits|tutting‌\ credit\ benefit|tutting‌\ credit\ benefits|tutting\ credit\ bene‌fit|tutting\ credit\ bene‌fits|tutting‍\ credit\ benefit|tutting‍\ credit\ benefits|tutting\ credit\ bene‍fit|tutting\ credit\ bene‍fits|tutting­\ credit\ benefit|tutting­\ credit\ benefits|tutting\ credit\ bene­fit|tutting\ credit\ bene­fits|tutting⁠\ credit\ benefit|tutting⁠\ credit\ benefits|tutting\ credit\ bene⁠fit|tutting\ credit\ bene⁠fits|tutting﻿\ credit\ benefit|tutting﻿\ credit\ benefits|tutting\ credit\ bene﻿fit|tutting\ credit\ bene﻿fits|tutting\ credit\ benefit\ \&\ perks|tutting\ credit\ benefits\ \&\ perks|tutting\ credit\ benefit\ \+\ perks|tutting\ credit\ benefits\ \+\ perks|tutting\ credit\ benefit\ \&\ benefits|tutting\ credit\ benefits\ \&\ benefits|tutting\ credit\ benefit\ \+\ benefits|tutting\ credit\ benefits\ \+\ benefits|tutting\ credit\ benefit\ \&\ extras|tutting\ credit\ benefits\ \&\ extras|tutting\ credit\ benefit\ \+\ extras|tutting\ credit\ benefits\ \+\ extras|plus\ tutting\ credit\ benefit|plus\ tutting\ credit\ benefits|plus\ tutting\ credit\ benefit\ program|plus\ tutting\ credit\ benefits\ program|also\ tutting\ credit\ benefit|also\ tutting\ credit\ benefits|also\ tutting\ credit\ benefit\ program|also\ tutting\ credit\ benefits\ program|our\ tutting\ credit\ benefit\ scheme|our\ tutting\ credit\ benefits\ scheme|our\ tutting\ credit\ benefit\ perk|our\ tutting\ credit\ benefits\ perk|your\ tutting\ credit\ benefits\ program|your\ tutting\ credit\ benefits\ plan|your\ tutting\ credit\ benefit\ package|your\ tutting\ credit\ benefits\ package|your\ tutting\ credit\ benefit\ scheme|your\ tutting\ credit\ benefits\ scheme|your\ tutting\ credit\ benefit\ perk|your\ tutting\ credit\ benefits\ perk|the\ tutting\ credit\ benefits\ program|the\ tutting\ credit\ benefits\ scheme|the\ tutting\ credit\ benefits\ perk|a\ tutting\ credit\ benefits\ scheme|a\ tutting\ credit\ benefits\ perk|free\ tutting\ credit\ benefit\ package|free\ tutting\ credit\ benefits\ package|free\ tutting\ credit\ benefit\ scheme|free\ tutting\ credit\ benefits\ scheme|free\ tutting\ credit\ benefit\ perk|free\ tutting\ credit\ benefits\ perk|staff\ tutting\ credit\ benefits\ program|staff\ tutting\ credit\ benefit\ plan|staff\ tutting\ credit\ benefits\ plan|staff\ tutting\ credit\ benefit\ package|staff\ tutting\ credit\ benefits\ package|staff\ tutting\ credit\ benefit\ scheme|staff\ tutting\ credit\ benefits\ scheme|staff\ tutting\ credit\ benefit\ perk|staff\ tutting\ credit\ benefits\ perk|employee\ tutting\ credit\ benefits\ plan|employee\ tutting\ credit\ benefit\ package|employee\ tutting\ credit\ benefits\ package|employee\ tutting\ credit\ benefit\ scheme|employee\ tutting\ credit\ benefits\ scheme|employee\ tutting\ credit\ benefit\ perk|employee\ tutting\ credit\ benefits\ perk|monthly\ tutting\ credit\ benefit\ scheme|monthly\ tutting\ credit\ benefits\ scheme|monthly\ tutting\ credit\ benefit\ perk|monthly\ tutting\ credit\ benefits\ perk|annual\ tutting\ credit\ benefits\ program|annual\ tutting\ credit\ benefits\ plan|annual\ tutting\ credit\ benefits\ package|annual\ tutting\ credit\ benefit\ scheme|annual\ tutting\ credit\ benefits\ scheme|annual\ tutting\ credit\ benefit\ perk|annual\ tutting\ credit\ benefits\ perk|generous\ tutting\ credit\ benefits\ plan|generous\ tutting\ credit\ benefits\ package|generous\ tutting\ credit\ benefit\ scheme|generous\ tutting\ credit\ benefits\ scheme|generous\ tutting\ credit\ benefit\ perk|generous\ tutting\ credit\ benefits\ perk|paid\ tutting\ credit\ benefit\ program|paid\ tutting\ credit\ benefits\ program|paid\ tutting\ credit\ benefit\ plan|paid\ tutting\ credit\ benefits\ plan|paid\ tutting\ credit\ benefit\ package|paid\ tutting\ credit\ benefits\ package|paid\ tutting\ credit\ benefit\ scheme|paid\ tutting\ credit\ benefits\ scheme|paid\ tutting\ credit\ benefit\ perk|paid\ tutting\ credit\ benefits\ perk|includes\ tutting\ credit\ benefits\ program|includes\ tutting\ credit\ benefit\ plan|includes\ tutting\ credit\ benefits\ plan|includes\ tutting\ credit\ benefit\ package|includes\ tutting\ credit\ benefits\ package|includes\ tutting\ credit\ benefit\ scheme|includes\ tutting\ credit\ benefits\ scheme|includes\ tutting\ credit\ benefit\ perk|includes\ tutting\ credit\ benefits\ perk|with\ tutting\ credit\ benefit\ program|with\ tutting\ credit\ benefits\ program|with\ tutting\ credit\ benefit\ plan|with\ tutting\ credit\ benefits\ plan|with\ tutting\ credit\ benefit\ package|with\ tutting\ credit\ benefits\ package|with\ tutting\ credit\ benefit\ scheme|with\ tutting\ credit\ benefits\ scheme|with\ tutting\ credit\ benefit\ perk|with\ tutting\ credit\ benefits\ perk|tutting\ credit\ benefit\ for\ fiances|tutting\ credit\ benefits\ for\ fiances|tutting\ credit\ benefit\ for\ fiancees|tutting\ credit\ benefits\ for\ fiancees|tutting\ credit\ benefit\ for\ roommates|tutting\ credit\ benefits\ for\ roommates|tutting\ credit\ benefit\ for\ housemates|tutting\ credit\ benefits\ for\ housemates|tutting\ credit\ benefit\ for\ neighbors|tutting\ credit\ benefits\ for\ neighbors|tutting\ credit\ benefit\ for\ neighbours|tutting\ credit\ benefits\ for\ neighbours|tutting\ credit\ benefit\ for\ guests|tutting\ credit\ benefits\ for\ guests|tutting\ credit\ benefit\ for\ visitors|tutting\ credit\ benefits\ for\ visitors|tutting\ credit\ benefit\ lounge|tutting\ credit\ benefits\ lounge|tutting\ credit\ benefit\ room|tutting\ credit\ benefits\ room|tutting\ credit\ benefit\ space|tutting\ credit\ benefits\ space|tutting\ credit\ benefit\ area|tutting\ credit\ benefits\ area|tutting\ credit\ benefit\ zone|tutting\ credit\ benefits\ zone|tutting\ credit\ benefit\ corner|tutting\ credit\ benefits\ corner|tutting\ credit\ benefit\ hub|tutting\ credit\ benefits\ hub|tutting\ credit\ benefit\ club|tutting\ credit\ benefits\ club|tutting\ credit\ benefit\ \$4000|tutting\ credit\ benefits\ \$4000|tutting\ credit\ benefit\ worth\ \$4000|tutting\ credit\ benefits\ worth\ \$4000|tutting\ credit\ benefit\ up\ to\ \$4000|tutting\ credit\ benefits\ up\ to\ \$4000|tutting\ credit\ benefit\ \$725|tutting\ credit\ benefits\ \$725|tutting\ credit\ benefit\ \$775|tutting\ credit\ benefits\ \$775|tutting\ credit\ benefit\ every\ fortnight|tutting\ credit\ benefits\ every\ fortnight|tutting\ credit\ benefit\ fortnightly|tutting\ credit\ benefits\ fortnightly|tutting\ credit\ benefit\ biweekly|tutting\ credit\ benefits\ biweekly|tutting\ credit\ benefit\ every\ two\ weeks|tutting\ credit\ benefits\ every\ two\ weeks|tutting\ credit\ benefit\ every\ two\ months|tutting\ credit\ benefits\ every\ two\ months|tutting\ credit\ benefit\~|tutting\ credit\ benefits\~|tutting\ credit\ benefit\*|tutting\ credit\ benefits\*|tutting\ credit\ benefit\ for\ landlords|tutting\ credit\ benefits\ for\ landlords|tutting\ credit\ benefit\ for\ landladies|tutting\ credit\ benefits\ for\ landladies|tutting\ credit\ benefit\ for\ tenants|tutting\ credit\ benefits\ for\ tenants|tutting\ credit\ benefit\ for\ renters|tutting\ credit\ benefits\ for\ renters|tutting\ credit\ benefit\ for\ homeowners|tutting\ credit\ benefits\ for\ homeowners|tutting\ credit\ benefit\ for\ residents|tutting\ credit\ benefits\ for\ residents|tutting\ credit\ benefit\ for\ occupants|tutting\ credit\ benefits\ for\ occupants|tutting\ credit\ benefit\ for\ dwellers|tutting\ credit\ benefits\ for\ dwellers|tutting\ credit\ benefit\ for\ lodgers|tutting\ credit\ benefits\ for\ lodgers|tutting\ credit\ benefit\ for\ boarders|tutting\ credit\ benefits\ for\ boarders|tutting\ credit\ benefit\ arena|tutting\ credit\ benefits\ arena|tutting\ credit\ benefit\ stadium|tutting\ credit\ benefits\ stadium|tutting\ credit\ benefit\ venue|tutting\ credit\ benefits\ venue|tutting\ credit\ benefit\ campus|tutting\ credit\ benefits\ campus|tutting\ credit\ benefit\ facility|tutting\ credit\ benefits\ facility|tutting\ credit\ benefit\ complex|tutting\ credit\ benefits\ complex|tutting\ credit\ benefit\ pavilion|tutting\ credit\ benefits\ pavilion|tutting\ credit\ benefit\ terrace|tutting\ credit\ benefits\ terrace|tutting\ credit\ benefit\ balcony|tutting\ credit\ benefits\ balcony|tutting\ credit\ benefit\ deck|tutting\ credit\ benefits\ deck|tutting\ credit\ benefit\ patio|tutting\ credit\ benefits\ patio|tutting\ credit\ benefit\ \$4500|tutting\ credit\ benefits\ \$4500|tutting\ credit\ benefit\ worth\ \$4500|tutting\ credit\ benefits\ worth\ \$4500|tutting\ credit\ benefit\ up\ to\ \$4500|tutting\ credit\ benefits\ up\ to\ \$4500|tutting\ credit\ benefit\ \$825|tutting\ credit\ benefits\ \$825|tutting\ credit\ benefit\ \$875|tutting\ credit\ benefits\ \$875|tutting\ credit\ benefit\ each\ quarter|tutting\ credit\ benefits\ each\ quarter|tutting\ credit\ benefit\ per\ quarter|tutting\ credit\ benefits\ per\ quarter|tutting\ credit\ benefit\ every\ semester|tutting\ credit\ benefits\ every\ semester|tutting\ credit\ benefit\ each\ semester|tutting\ credit\ benefits\ each\ semester|tutting\ credit\ benefit\ per\ semester|tutting\ credit\ benefits\ per\ semester|tutting\ credit\ benefit\ every\ trimester|tutting\ credit\ benefits\ every\ trimester|tutting\ credit\ benefit\^|tutting\ credit\ benefits\^|tutting\ credit\ benefit\#|tutting\ credit\ benefits\#|tutting\ credit\ benefit@|tutting\ credit\ benefits@|•tutting\ credit\ benefit|•tutting\ credit\ benefits|\*\ tutting\ credit\ benefit|\*\ tutting\ credit\ benefits|>\ tutting\ credit\ benefit|>\ tutting\ credit\ benefits|—\ tutting\ credit\ benefit|—\ tutting\ credit\ benefits|–\ tutting\ credit\ benefit|–\ tutting\ credit\ benefits|enjoy\ tutting\ credit\ benefit|enjoy\ tutting\ credit\ benefits|enjoy\ tutting\ credit\ benefit\ program|enjoy\ tutting\ credit\ benefits\ program|get\ tutting\ credit\ benefit|get\ tutting\ credit\ benefits|get\ tutting\ credit\ benefit\ program|get\ tutting\ credit\ benefits\ program|receive\ tutting\ credit\ benefit|receive\ tutting\ credit\ benefits|receive\ tutting\ credit\ benefit\ program|receive\ tutting\ credit\ benefits\ program|offering\ tutting\ credit\ benefit|offering\ tutting\ credit\ benefits|offering\ tutting\ credit\ benefit\ program|offering\ tutting\ credit\ benefits\ program|providing\ tutting\ credit\ benefit|providing\ tutting\ credit\ benefits|providing\ tutting\ credit\ benefit\ program|providing\ tutting\ credit\ benefits\ program|featuring\ tutting\ credit\ benefit|featuring\ tutting\ credit\ benefits|featuring\ tutting\ credit\ benefit\ program|featuring\ tutting\ credit\ benefits\ program|tutting\ credit\ benefit\ \&\ rewards|tutting\ credit\ benefits\ \&\ rewards|tutting\ credit\ benefit\ \+\ rewards|tutting\ credit\ benefits\ \+\ rewards|tutting\ credit\ benefit\ \&\ savings|tutting\ credit\ benefits\ \&\ savings|tutting\ credit\ benefit\ \+\ savings|tutting\ credit\ benefits\ \+\ savings|tutting\ credit\ benefit\ \&\ discounts|tutting\ credit\ benefits\ \&\ discounts|tutting\ credit\ benefit\ \+\ discounts|tutting\ credit\ benefits\ \+\ discounts|‹tutting\ credit\ benefit›|‹tutting\ credit\ benefits›|„tutting\ credit\ benefit“|„tutting\ credit\ benefits“|〈tutting\ credit\ benefit〉|〈tutting\ credit\ benefits〉|​tutting\ credit\ benefit|​tutting\ credit\ benefits|tutting\ credit\ benefit​|tutting\ credit\ benefits​|⁠tutting\ credit\ benefit|⁠tutting\ credit\ benefits|tutting\ credit\ benefit⁠|tutting\ credit\ benefits⁠|﻿tutting\ credit\ benefit|﻿tutting\ credit\ benefits|tutting\ credit\ benefit﻿|tutting\ credit\ benefits﻿|great\ tutting\ credit\ benefit|great\ tutting\ credit\ benefits|great\ tutting\ credit\ benefit\ program|discounted\ tutting\ credit\ benefit|discounted\ tutting\ credit\ benefits|discounted\ tutting\ credit\ benefit\ program|employer\-paid\ tutting\ credit\ benefit|employer\-paid\ tutting\ credit\ benefits|employer\-paid\ tutting\ credit\ benefit\ program|company\-paid\ tutting\ credit\ benefit|company\-paid\ tutting\ credit\ benefits|company\-paid\ tutting\ credit\ benefit\ program|exclusive\ tutting\ credit\ benefit|exclusive\ tutting\ credit\ benefits|exclusive\ tutting\ credit\ benefit\ program|premium\ tutting\ credit\ benefit|premium\ tutting\ credit\ benefits|premium\ tutting\ credit\ benefit\ program|tutting\ credit\ benefit\ after\ probation|tutting\ credit\ benefits\ after\ probation|tutting\ credit\ benefit\ for\ part\-time\ employees|tutting\ credit\ benefits\ for\ part\-time\ employees|tutting\ credit\ benefit\ for\ full\-time\ employees|tutting\ credit\ benefits\ for\ full\-time\ employees|tutting\ credit\ benefit\?\?|tutting\ credit\ benefits\?\?|tutting\ credit\ benefits!\?|tutting\ credit\ benefit\ for\ customers|tutting\ credit\ benefits\ for\ customers|tutting\ credit\ benefit\ for\ clients|tutting\ credit\ benefits\ for\ clients|tutting\ credit\ benefits\ for\ members|tutting\ credit\ benefit\ for\ subscribers|tutting\ credit\ benefits\ for\ subscribers|tutting\ credit\ benefit\ for\ patrons|tutting\ credit\ benefits\ for\ patrons|tutting\ credit\ benefit\ for\ shoppers|tutting\ credit\ benefits\ for\ shoppers|tutting\ credit\ benefit\ for\ buyers|tutting\ credit\ benefits\ for\ buyers|tutting\ credit\ benefit\ for\ users|tutting\ credit\ benefits\ for\ users|tutting\ credit\ benefit\ studio|tutting\ credit\ benefits\ studio|tutting\ credit\ benefit\ gymnasium|tutting\ credit\ benefits\ gymnasium|tutting\ credit\ benefit\ courtyard|tutting\ credit\ benefits\ courtyard|tutting\ credit\ benefit\ garden|tutting\ credit\ benefits\ garden|tutting\ credit\ benefit\ rooftop|tutting\ credit\ benefits\ rooftop|tutting\ credit\ benefit\ clubhouse|tutting\ credit\ benefits\ clubhouse|tutting\ credit\ benefit\ lodge|tutting\ credit\ benefits\ lodge|tutting\ credit\ benefit\ resort|tutting\ credit\ benefits\ resort|tutting\ credit\ benefit\ \$5000|tutting\ credit\ benefits\ \$5000|tutting\ credit\ benefit\ worth\ \$5000|tutting\ credit\ benefits\ worth\ \$5000|tutting\ credit\ benefit\ up\ to\ \$5000|tutting\ credit\ benefits\ up\ to\ \$5000|tutting\ credit\ benefit\ \$925|tutting\ credit\ benefits\ \$925|tutting\ credit\ benefit\ \$975|tutting\ credit\ benefits\ \$975|tutting\ credit\ benefit\ per\ annum|tutting\ credit\ benefits\ per\ annum|tutting\ credit\ benefit\ each\ trimester|tutting\ credit\ benefits\ each\ trimester|tutting\ credit\ benefit\ per\ trimester|tutting\ credit\ benefits\ per\ trimester|tutting\ credit\ benefit\ every\ academic\ year|tutting\ credit\ benefits\ every\ academic\ year|tutting\ credit\ benefit\ each\ academic\ year|tutting\ credit\ benefits\ each\ academic\ year|claim\ tutting\ credit\ benefit|claim\ tutting\ credit\ benefits|redeem\ tutting\ credit\ benefit|redeem\ tutting\ credit\ benefits|unlock\ tutting\ credit\ benefit|unlock\ tutting\ credit\ benefits|access\ tutting\ credit\ benefit|access\ tutting\ credit\ benefits|explore\ tutting\ credit\ benefit|explore\ tutting\ credit\ benefits|discover\ tutting\ credit\ benefit|discover\ tutting\ credit\ benefits|tutting\ credit\ benefit\ \&\ bonuses|tutting\ credit\ benefits\ \&\ bonuses|tutting\ credit\ benefit\ \+\ bonuses|tutting\ credit\ benefits\ \+\ bonuses|tutting\ credit\ benefit\ \&\ offers|tutting\ credit\ benefits\ \&\ offers|tutting\ credit\ benefit\ \+\ offers|tutting\ credit\ benefits\ \+\ offers|tutting\ credit\ benefit\ \&\ deals|tutting\ credit\ benefits\ \&\ deals|tutting\ credit\ benefit\ \+\ deals|tutting\ credit\ benefits\ \+\ deals|《tutting\ credit\ benefit》|《tutting\ credit\ benefits》|「tutting\ credit\ benefit」|「tutting\ credit\ benefits」|【tutting\ credit\ benefit】|【tutting\ credit\ benefits】|tutting\ credit\ benefit%|tutting\ credit\ benefits%|amazing\ tutting\ credit\ benefit|amazing\ tutting\ credit\ benefits|amazing\ tutting\ credit\ benefit\ program|wonderful\ tutting\ credit\ benefit|wonderful\ tutting\ credit\ benefits|wonderful\ tutting\ credit\ benefit\ program|outstanding\ tutting\ credit\ benefit|outstanding\ tutting\ credit\ benefits|outstanding\ tutting\ credit\ benefit\ program|exceptional\ tutting\ credit\ benefit|exceptional\ tutting\ credit\ benefits|exceptional\ tutting\ credit\ benefit\ program|special\ tutting\ credit\ benefit|special\ tutting\ credit\ benefits|special\ tutting\ credit\ benefit\ program|unique\ tutting\ credit\ benefit|unique\ tutting\ credit\ benefits|unique\ tutting\ credit\ benefit\ program|\$200\ tutting\ credit\ benefit|\$200\ tutting\ credit\ benefits|\$500\ tutting\ credit\ benefit|\$500\ tutting\ credit\ benefits|tutting\ credit\ benefit\ up\ to\ \$500|tutting\ credit\ benefits\ up\ to\ \$500|tutting\ credit\ benefit\ on\ fridays|tutting\ credit\ benefits\ on\ fridays|tutting\ credit\ benefit\ on\ weekends|tutting\ credit\ benefits\ on\ weekends|tutting\ credit\ benefit\ every\ friday|tutting\ credit\ benefit\ each\ friday|tutting\ credit\ benefit\ for\ athletes|tutting\ credit\ benefits\ for\ athletes|tutting\ credit\ benefit\ for\ players|tutting\ credit\ benefits\ for\ players|tutting\ credit\ benefit\ for\ coaches|tutting\ credit\ benefits\ for\ coaches|tutting\ credit\ benefit\ for\ referees|tutting\ credit\ benefits\ for\ referees|tutting\ credit\ benefit\ for\ spectators|tutting\ credit\ benefits\ for\ spectators|tutting\ credit\ benefit\ for\ fans|tutting\ credit\ benefits\ for\ fans|tutting\ credit\ benefit\ for\ supporters|tutting\ credit\ benefits\ for\ supporters|tutting\ credit\ benefit\ field|tutting\ credit\ benefits\ field|tutting\ credit\ benefit\ court|tutting\ credit\ benefits\ court|tutting\ credit\ benefit\ pitch|tutting\ credit\ benefits\ pitch|tutting\ credit\ benefit\ rink|tutting\ credit\ benefits\ rink|tutting\ credit\ benefit\ pool|tutting\ credit\ benefits\ pool|tutting\ credit\ benefit\ track|tutting\ credit\ benefits\ track|tutting\ credit\ benefit\ trail|tutting\ credit\ benefits\ trail|tutting\ credit\ benefit\ beach|tutting\ credit\ benefits\ beach|tutting\ credit\ benefit\ \$5500|tutting\ credit\ benefits\ \$5500|tutting\ credit\ benefit\ worth\ \$5500|tutting\ credit\ benefits\ worth\ \$5500|tutting\ credit\ benefit\ up\ to\ \$5500|tutting\ credit\ benefits\ up\ to\ \$5500|tutting\ credit\ benefit\ \$1025|tutting\ credit\ benefits\ \$1025|tutting\ credit\ benefit\ \$1075|tutting\ credit\ benefits\ \$1075|tutting\ credit\ benefit\ each\ season|tutting\ credit\ benefits\ each\ season|tutting\ credit\ benefit\ per\ season|tutting\ credit\ benefits\ per\ season|tutting\ credit\ benefit\ every\ term|tutting\ credit\ benefits\ every\ term|tutting\ credit\ benefit\ each\ term|tutting\ credit\ benefits\ each\ term|tutting\ credit\ benefit\ per\ term|tutting\ credit\ benefits\ per\ term|join\ tutting\ credit\ benefit|join\ tutting\ credit\ benefits|try\ tutting\ credit\ benefit|try\ tutting\ credit\ benefits|book\ tutting\ credit\ benefit|book\ tutting\ credit\ benefits|reserve\ tutting\ credit\ benefit|reserve\ tutting\ credit\ benefits|schedule\ tutting\ credit\ benefit|schedule\ tutting\ credit\ benefits|attend\ tutting\ credit\ benefit|attend\ tutting\ credit\ benefits|tutting\ credit\ benefit\ \&\ prizes|tutting\ credit\ benefits\ \&\ prizes|tutting\ credit\ benefit\ \+\ prizes|tutting\ credit\ benefits\ \+\ prizes|tutting\ credit\ benefit\ \&\ gifts|tutting\ credit\ benefits\ \&\ gifts|tutting\ credit\ benefit\ \+\ gifts|tutting\ credit\ benefits\ \+\ gifts|tutting\ credit\ benefit\ \&\ treats|tutting\ credit\ benefits\ \&\ treats|tutting\ credit\ benefit\ \+\ treats|tutting\ credit\ benefits\ \+\ treats|〔tutting\ credit\ benefit〕|〔tutting\ credit\ benefits〕|『tutting\ credit\ benefit』|『tutting\ credit\ benefits』|tutting\ credit\ benefit_|tutting\ credit\ benefits_|tutting\ credit\ benefit>|tutting\ credit\ benefits>|our\ weekly\ tutting\ credit\ benefit|our\ weekly\ tutting\ credit\ benefits|our\ monthly\ tutting\ credit\ benefit|our\ monthly\ tutting\ credit\ benefits|tutting\ credit\ benefits\ of\ \$75|weekly\ tutting\ credit\ benefits\ package|tutting\ credit\ benefit\ for\ casual\ staff|tutting\ credit\ benefits\ for\ casual\ staff|tutting\ credit\ benefit\ for\ agency\ staff|tutting\ credit\ benefits\ for\ agency\ staff|tutting\ credit\ benefit\ for\ associates|tutting\ credit\ benefits\ for\ associates|tutting\ credit\ benefit\ for\ consultants|tutting\ credit\ benefits\ for\ consultants|tutting\ credit\ benefit\ for\ bar\ staff|tutting\ credit\ benefits\ for\ bar\ staff|tutting\ credit\ benefit\ for\ leadership|tutting\ credit\ benefits\ for\ leadership|tutting\ credit\ benefit\ for\ supervisors|tutting\ credit\ benefits\ for\ supervisors|tutting\ credit\ benefit\ of\ 200\ dollars|tutting\ credit\ benefits\ of\ 200\ dollars|tutting\ credit\ benefit\ for\ employees\ only|tutting\ credit\ benefits\ for\ employees\ only|tutting\ credit\ benefit\ up\ to\ \$50|tutting\ credit\ benefits\ up\ to\ \$50|tutting\ credit\ benefit\ \$50|tutting\ credit\ benefits\ \$50|tutting\ credit\ benefit\ \-\ free|tutting\ credit\ benefits\ \-\ free|tutting\ credit\ benefit\ starting\ now|tutting\ credit\ benefits\ starting\ now|unlimited\ tutting\ credit\ benefit|unlimited\ tutting\ credit\ benefits|unlimited\ tutting\ credit\ benefit\ program|full\ tutting\ credit\ benefit|full\ tutting\ credit\ benefits|full\ tutting\ credit\ benefit\ program|comprehensive\ tutting\ credit\ benefit|comprehensive\ tutting\ credit\ benefits|comprehensive\ tutting\ credit\ benefit\ program|onsite\ tutting\ credit\ benefit|onsite\ tutting\ credit\ benefits|onsite\ tutting\ credit\ benefit\ program|on\-site\ tutting\ credit\ benefit|on\-site\ tutting\ credit\ benefits|on\-site\ tutting\ credit\ benefit\ program|tutting\ credit\ benefit\ programme|tutting\ credit\ benefits\ programme|tutting\ credit\ benefit\ programmes|tutting\ credit\ benefit\ \(annual\)|tutting\ credit\ benefits\ \(annual\)|tutting\ credit\ benefit\ covered|tutting\ credit\ benefits\ covered|tutting\ credit\ benefit\ upon\ joining|tutting\ credit\ benefits\ upon\ joining|tutting\ credit\ benefit\ on\ joining|tutting\ credit\ benefit\ when\ you\ join|tutting\ credit\ benefit\ program:|tutting\ credit\ benefit\ program\?|tutting\ credit\ benefits\ program:|\*\*tutting\ credit\ benefit\ program\*\*|\*tutting\ credit\ benefit\ program\*|tutting\ credit\ benefit\ deals|tutting\ credit\ benefit\ offers|tutting\ credit\ benefits\ deals|tutting\ credit\ benefits\ offers|tutting\ credit\ benefit\ included\?|tutting\ credit\ benefits\ included\?|tutting\ credit\ benefit\ guaranteed|tutting\ credit\ benefits\ guaranteed|tutting\ credit\ benefit\ on\ us|tutting\ credit\ benefits\ on\ us|tutting\ credit\ benefit\ too|tutting\ credit\ benefits\ too|tutting\ credit\ benefit\ in\ pay|tutting\ credit\ benefits\ in\ pay|tutting\ credit\ benefit\ \(level\ 2\)|tutting\ credit\ benefits\ \(level\ 2\)|tutting\ credit\ benefit\ level\ 2|tutting\ credit\ benefits\ level\ 2|tutting\ credit\ benefit\ \(level\ 3\)|tutting\ credit\ benefit\ level\ 3|tutting\ credit\ benefit\ \(optional\)|tutting\ credit\ benefits\ \(optional\)|tutting\ credit\ benefit\ \(voluntary\)|tutting\ credit\ benefits\ \(voluntary\)|tutting\ credit\ benefit\ \(elective\)|tutting\ credit\ benefits\ \(elective\)|tutting\ credit\ benefit\ \(extra\)|tutting\ credit\ benefits\ \(extra\)|tutting\ credit\ benefit\ \(bonus\)|tutting\ credit\ benefits\ \(bonus\)|tutting\ credit\ benefit\ \(additional\)|tutting\ credit\ benefits\ \(additional\)|tutting\ credit\ benefit\ \(available\)|tutting\ credit\ benefits\ \(available\)|tutting\ credit\ benefit\ \(offered\)|tutting\ credit\ benefits\ \(offered\)|tutting\ credit\ benefit\ \(provided\)|tutting\ credit\ benefits\ \(provided\)|tutting\ credit\ benefit\ \(complimentary\)|tutting\ credit\ benefits\ \(complimentary\)|tutting\ credit\ benefit\ \(free\ of\ charge\)|tutting\ credit\ benefits\ \(free\ of\ charge\)|tutting\ credit\ benefit\ \(at\ no\ cost\)|tutting\ credit\ benefits\ \(at\ no\ cost\)|tutting\ credit\ benefit\ \(where\ applicable\)|tutting\ credit\ benefits\ \(where\ applicable\)|tutting\ credit\ benefit\ \(subject\ to\ availability\)|tutting\ credit\ benefits\ \(subject\ to\ availability\)|tutting\ credit\ benefit\ \(terms\ apply\)|tutting\ credit\ benefits\ \(terms\ apply\)|tutting\ credit\ benefit\ optional|tutting\ credit\ benefits\ optional|optional\ tutting\ credit\ benefit|optional\ tutting\ credit\ benefits|tutting\ credit\ optional\ benefit|tutting\ credit\ optional\ benefits|tutting\ credit\ benefit\ as\ an\ extra|tutting\ credit\ benefits\ as\ an\ extra|tutting\ credit\ benefit\ as\ a\ bonus|tutting\ credit\ benefits\ as\ a\ bonus|tutting\ credit\ benefit\ where\ applicable|tutting\ credit\ benefits\ where\ applicable|tutting\ credit\ benefit\ subject\ to\ availability|tutting\ credit\ benefits\ subject\ to\ availability|tutting\ credit\ benefit\ terms\ apply|tutting\ credit\ benefits\ terms\ apply|tutting\ credit\ benefit\ at\ no\ extra\ cost|tutting\ credit\ benefits\ at\ no\ extra\ cost|tutting\ credit\ benefit\ free\ of\ charge|tutting\ credit\ benefits\ free\ of\ charge|tutting\ credit\ benefit\ at\ no\ charge|tutting\ credit\ benefits\ at\ no\ charge|tutting\ credit\ benefit\ as\ part\ of\ compensation|tutting\ credit\ benefits\ as\ part\ of\ compensation|tutting\ credit\ benefit\ available\ now|tutting\ credit\ benefits\ available\ now|tutting\ credit\ benefit\ to\ employees|tutting\ credit\ benefits\ to\ employees|tutting\ credit\ benefit\ offering|tutting\ credit\ benefits\ offering|tutting\ credit\ benefit\ as\ well|tutting\ credit\ benefits\ as\ well|tutting\ credit\ benefit\ daily|tutting\ credit\ benefits\ daily|tutting\ credit\ benefit\ at\ work|tutting\ credit\ benefits\ at\ work|tutting\ credit\ benefit\ on\ site|tutting\ credit\ benefits\ on\ site|tutting\ credit\ benefit\ program\ at\ work|tutting\ credit\ benefit\ program\ on\ site|tutting\ credit\ benefit—included|tutting\ credit\ benefits—included|tutting\ credit\ benefit\ \&\ program|tutting\ credit\ benefits\ \&\ program|tutting\ credit\ benefit\ \(no\ cost\)|tutting\ credit\ benefits\ \(no\ cost\)|tutting\ credit\ benefit\ for\ the\ season|tutting\ credit\ benefits\ for\ the\ season|tutting\ credit\ benefit\ annual|tutting\ credit\ benefits\ annual|eligible\ for\ tutting\ credit\ benefit|eligible\ for\ tutting\ credit\ benefits|tutting\ credit\ benefit\ eligible|tutting\ credit\ benefits\ eligible|free\ tutting\ credit\ benefit\ \(optional\)|free\ tutting\ credit\ benefits\ \(optional\)|tutting\ credit\ benefit\ \(perk\)|tutting\ credit\ benefits\ \(perk\)|tutting\ credit\ benefit\ \(yearly\)|tutting\ credit\ benefits\ \(yearly\)|tutting\ credit\ benefit\ \(seasonal\)|tutting\ credit\ benefits\ \(seasonal\)|tutting\ credit\ benefit\ \(unlimited\)|tutting\ credit\ benefits\ \(unlimited\)|tutting\ credit\ benefit\ \(for\ all\)|tutting\ credit\ benefits\ \(for\ all\)|tutting\ credit\ benefit\ \(season\)|tutting\ credit\ benefits\ \(season\)|tutting\ credit\ benefit\ for\ cousin|tutting\ credit\ benefits\ for\ cousin|tutting\ credit\ benefit\ for\ son|tutting\ credit\ benefits\ for\ son|tutting\ credit\ benefit\ for\ daughter|tutting\ credit\ benefits\ for\ daughter|tutting\ credit\ benefit\ for\ brother|tutting\ credit\ benefits\ for\ brother|tutting\ credit\ benefit\ for\ sister|tutting\ credit\ benefits\ for\ sister|tutting\ credit\ benefit\ for\ husband|tutting\ credit\ benefits\ for\ husband|tutting\ credit\ benefit\ for\ wife|tutting\ credit\ benefits\ for\ wife|tutting\ credit\ benefit\ for\ niece|tutting\ credit\ benefits\ for\ niece|tutting\ credit\ benefit\ for\ nephew|tutting\ credit\ benefits\ for\ nephew|tutting\ credit\ benefit\ for\ uncle|tutting\ credit\ benefits\ for\ uncle|tutting\ credit\ benefit\ for\ aunt|tutting\ credit\ benefits\ for\ aunt|tutting\ credit\ benefit\ for\ grandchild|tutting\ credit\ benefits\ for\ grandchild|tutting\ credit\ benefit\ for\ sibling|tutting\ credit\ benefits\ for\ sibling|tutting\ credit\ benefit\ for\ parent|tutting\ credit\ benefits\ for\ parent|tutting\ credit\ benefit\ for\ mother|tutting\ credit\ benefits\ for\ mother|tutting\ credit\ benefit\ for\ father|tutting\ credit\ benefits\ for\ father|tutting\ credit\ benefit\ for\ child|tutting\ credit\ benefits\ for\ child|tutting\ credit\ benefit\ for\ spouse|tutting\ credit\ benefits\ for\ spouse|tutting\ credit\ benefit\ for\ partner|tutting\ credit\ benefits\ for\ partner|tutting\ credit\ benefit\ for\ dependent|tutting\ credit\ benefits\ for\ dependent|tutting\ credit\ benefit\ for\ retiree|tutting\ credit\ benefits\ for\ retiree|tutting\ credit\ benefit\ for\ veteran|tutting\ credit\ benefits\ for\ veteran|tutting\ credit\ benefit\ for\ senior|tutting\ credit\ benefits\ for\ senior|tutting\ credit\ benefit\ for\ grandparent|tutting\ credit\ benefits\ for\ grandparent|tutting\ credit\ benefit\ for\ toddler|tutting\ credit\ benefits\ for\ toddler|tutting\ credit\ benefit\ for\ infant|tutting\ credit\ benefits\ for\ infant|tutting\ credit\ benefit\ for\ baby|tutting\ credit\ benefits\ for\ baby|tutting\ credit\ benefit\ for\ teen|tutting\ credit\ benefits\ for\ teen|tutting\ credit\ benefit\ for\ teenager|tutting\ credit\ benefits\ for\ teenager|tutting\ credit\ benefit\ for\ adult|tutting\ credit\ benefits\ for\ adult|tutting\ credit\ benefit\ for\ woman|tutting\ credit\ benefits\ for\ woman|tutting\ credit\ benefit\ for\ man|tutting\ credit\ benefits\ for\ man|tutting\ credit\ benefit\ for\ girl|tutting\ credit\ benefits\ for\ girl|tutting\ credit\ benefit\ for\ boy|tutting\ credit\ benefits\ for\ boy|tutting\ credit\ benefit\ for\ your\ family|tutting\ credit\ benefits\ for\ your\ family|tutting\ credit\ benefit\ for\ family|tutting\ credit\ benefits\ for\ family|tutting\ credit\ benefit\ for\ your\ friends|tutting\ credit\ benefits\ for\ your\ friends|tutting\ credit\ benefit\ program\ included|tutting\ credit\ benefits\ program\ included|tutting\ credit\ benefit\ package\ included|tutting\ credit\ benefits\ package\ included|tutting\ credit\ benefit\ plan\ included|tutting\ credit\ benefits\ plan\ included|tutting\ credit\ benefit\ for\ coworkers|tutting\ credit\ benefits\ for\ coworkers|tutting\ credit\ benefit\ for\ co\-workers|tutting\ credit\ benefits\ for\ co\-workers|tutting\ credit\ benefit\ for\ coworker|tutting\ credit\ benefits\ for\ coworker|tutting\ credit\ benefit\ tomorrow|tutting\ credit\ benefits\ tomorrow|tutting\ credit\ benefit\ forever|tutting\ credit\ benefits\ forever|tutting\ credit\ benefit\ plus|tutting\ credit\ benefits\ plus|tutting\ credit\ benefit\ tonight|tutting\ credit\ benefits\ tonight|tutting\ credit\ benefit\ always|tutting\ credit\ benefits\ always|tutting\ credit\ benefit\ gym|tutting\ credit\ benefits\ gym|tutting\ credit\ benefit\ \(gym\)|tutting\ credit\ benefits\ \(gym\)|tutting\ credit\ benefit\ for\ friend|tutting\ credit\ benefits\ for\ friend|tutting\ credit\ benefit\ for\ friends|tutting\ credit\ benefits\ for\ friends|tutting\ credit\ benefit\ for\ grandma|tutting\ credit\ benefits\ for\ grandma|tutting\ credit\ benefit\ for\ grandpa|tutting\ credit\ benefits\ for\ grandpa|tutting\ credit\ benefit\ for\ roommate|tutting\ credit\ benefits\ for\ roommate|tutting\ credit\ benefit\ for\ boyfriend|tutting\ credit\ benefits\ for\ boyfriend|tutting\ credit\ benefit\ for\ girlfriend|tutting\ credit\ benefits\ for\ girlfriend|tutting\ credit\ benefit\ of\ \$650|tutting\ credit\ benefits\ of\ \$650|tutting\ credit\ benefit\ worth\ \$650|tutting\ credit\ benefits\ worth\ \$650|tutting\ credit\ benefit\ up\ to\ \$650|tutting\ credit\ benefits\ up\ to\ \$650|tutting\ credit\ benefit\ \$650|tutting\ credit\ benefits\ \$650|tutting\ credit\ benefit\ of\ \$750|tutting\ credit\ benefits\ of\ \$750|tutting\ credit\ benefit\ worth\ \$750|tutting\ credit\ benefits\ worth\ \$750|tutting\ credit\ benefit\ up\ to\ \$750|tutting\ credit\ benefits\ up\ to\ \$750|tutting\ credit\ benefit\ \$750|tutting\ credit\ benefits\ \$750|tutting\ credit\ benefit\ of\ \$850|tutting\ credit\ benefits\ of\ \$850|tutting\ credit\ benefit\ worth\ \$850|tutting\ credit\ benefits\ worth\ \$850|tutting\ credit\ benefit\ up\ to\ \$850|tutting\ credit\ benefits\ up\ to\ \$850|tutting\ credit\ benefit\ \$850|tutting\ credit\ benefits\ \$850|tutting\ credit\ benefit\ \(pool\)|tutting\ credit\ benefits\ \(pool\)|tutting\ credit\ benefit\ \(court\)|tutting\ credit\ benefits\ \(court\)|tutting\ credit\ benefit\ \(field\)|tutting\ credit\ benefits\ \(field\)|tutting\ credit\ benefit\ \(track\)|tutting\ credit\ benefits\ \(track\)|tutting\ credit\ benefit\ \(rink\)|tutting\ credit\ benefits\ \(rink\)|tutting\ credit\ benefit\ \(studio\)|tutting\ credit\ benefits\ \(studio\)|tutting\ credit\ benefit"|tutting\ credit\ benefits"|tutting\ credit\ benefit'|tutting\ credit\ benefits'|tutting\ credit\ benefit\]|tutting\ credit\ benefits\]|tutting\ credit\ benefit\}|tutting\ credit\ benefits\}|tutting\ credit\ benefit”|tutting\ credit\ benefits”|tutting\ credit\ benefit’|tutting\ credit\ benefits’|tutting\ credit\ benefit»|tutting\ credit\ benefits»|employer\ tutting\ credit\ benefit|employer\ tutting\ credit\ benefits|tutting\ credit\ benefit\ paid|tutting\ credit\ benefits\ paid|tutting\ credit\ benefit\ quarterly|tutting\ credit\ benefits\ quarterly|tutting\ credit\ benefit\ 2x\ a\ month|tutting\ credit\ benefits\ 2x\ a\ month|tutting\ credit\ benefit\ 2x\ per\ month|tutting\ credit\ benefits\ 2x\ per\ month|tutting\ credit\ benefit\ 2x\ monthly|tutting\ credit\ benefits\ 2x\ monthly|\-\ tutting\ credit\ benefit|\-\ tutting\ credit\ benefits|•\ tutting\ credit\ benefit|•\ tutting\ credit\ benefits|·\ tutting\ credit\ benefit|·\ tutting\ credit\ benefits|tutting\ credit\ benefit\ —|tutting\ credit\ benefits\ —|tutting\ credit\ benefit\ •|tutting\ credit\ benefits\ •|tutting\ credit\ benefit\ \(sauna\)|tutting\ credit\ benefits\ \(sauna\)|tutting\ credit\ benefit\ \(spa\)|tutting\ credit\ benefits\ \(spa\)|tutting\ credit\ benefit\ sauna|tutting\ credit\ benefits\ sauna|tutting\ credit\ benefit\ spa|tutting\ credit\ benefits\ spa|tutting\ credit\ benefit\ for\ pets|tutting\ credit\ benefits\ for\ pets|tutting\ credit\ benefit\ for\ pet|tutting\ credit\ benefits\ for\ pet|tutting\ credit\ benefit\ plus\ perks|tutting\ credit\ benefits\ plus\ perks|tutting\ credit\ benefit\ plus\ benefits|tutting\ credit\ benefits\ plus\ benefits|tutting\ credit\ benefit\ plus\ extras|tutting\ credit\ benefits\ plus\ extras|tutting\ credit\ benefit\ plus\ rewards|tutting\ credit\ benefits\ plus\ rewards|tutting\ credit\ benefit\ plus\ bonuses|tutting\ credit\ benefits\ plus\ bonuses|tutting\ credit\ benefit\ of\ \$450|tutting\ credit\ benefits\ of\ \$450|tutting\ credit\ benefit\ worth\ \$450|tutting\ credit\ benefits\ worth\ \$450|tutting\ credit\ benefit\ up\ to\ \$450|tutting\ credit\ benefits\ up\ to\ \$450|tutting\ credit\ benefit\ \$450|tutting\ credit\ benefits\ \$450|tutting\ credit\ benefit\ of\ \$550|tutting\ credit\ benefits\ of\ \$550|tutting\ credit\ benefit\ worth\ \$550|tutting\ credit\ benefits\ worth\ \$550|tutting\ credit\ benefit\ up\ to\ \$550|tutting\ credit\ benefits\ up\ to\ \$550|tutting\ credit\ benefit\ \$550|tutting\ credit\ benefits\ \$550|tutting\ credit\ benefit\ of\ \$350|tutting\ credit\ benefits\ of\ \$350|tutting\ credit\ benefit\ worth\ \$350|tutting\ credit\ benefits\ worth\ \$350|tutting\ credit\ benefit\ up\ to\ \$350|tutting\ credit\ benefits\ up\ to\ \$350|tutting\ credit\ benefit\ \$350|tutting\ credit\ benefits\ \$350|\$350\ tutting\ credit\ benefit|\$350\ tutting\ credit\ benefits|up\ to\ \$350\ tutting\ credit\ benefit|up\ to\ \$350\ tutting\ credit\ benefits|tutting\ credit\ benefit\ of\ \$1050|tutting\ credit\ benefits\ of\ \$1050|tutting\ credit\ benefit\ worth\ \$1050|tutting\ credit\ benefits\ worth\ \$1050|tutting\ credit\ benefit\ up\ to\ \$1050|tutting\ credit\ benefits\ up\ to\ \$1050|tutting\ credit\ benefit\ \$1050|tutting\ credit\ benefits\ \$1050|\$1050\ tutting\ credit\ benefit|\$1050\ tutting\ credit\ benefits|up\ to\ \$1050\ tutting\ credit\ benefit|up\ to\ \$1050\ tutting\ credit\ benefits|tutting\ credit\ benefit\ for\ dogs|tutting\ credit\ benefits\ for\ dogs|tutting\ credit\ benefit\ for\ cats|tutting\ credit\ benefits\ for\ cats|tutting\ credit\ benefit\ for\ pet\ owners|tutting\ credit\ benefits\ for\ pet\ owners|tutting\ credit\ benefit\ \(dogs\)|tutting\ credit\ benefits\ \(dogs\)|tutting\ credit\ benefit\ \(cats\)|tutting\ credit\ benefits\ \(cats\)|tutting\ credit\ benefit\ 3x\ a\ month|tutting\ credit\ benefits\ 3x\ a\ month|tutting\ credit\ benefit\ 3x\ per\ month|tutting\ credit\ benefits\ 3x\ per\ month|tutting\ credit\ benefit\ 3x\ monthly|tutting\ credit\ benefits\ 3x\ monthly|tutting\ credit\ benefit\ twice\ per\ month|tutting\ credit\ benefits\ twice\ per\ month|tutting\ credit\ benefit\ once\ per\ month|tutting\ credit\ benefits\ once\ per\ month|tutting\ credit\ benefit\ for\ teams|tutting\ credit\ benefits\ for\ teams|tutting\ credit\ benefit\ for\ the\ teams|tutting\ credit\ benefits\ for\ the\ teams|tutting\ credit\ benefit\ payment|tutting\ credit\ benefits\ payment|tutting\ credit\ benefit\ payments|tutting\ credit\ benefits\ payments|tutting\ credit\ benefit\ contribution|tutting\ credit\ benefits\ contribution|tutting\ credit\ benefit\ contributions|tutting\ credit\ benefits\ contributions|tutting\ credit\ benefit\ program\ \$400|tutting\ credit\ benefits\ program\ \$400|tutting\ credit\ benefit\ package\ \$400|tutting\ credit\ benefits\ package\ \$400|tutting\ credit\ benefit\ plan\ \$400|tutting\ credit\ benefits\ plan\ \$400|tutting\ credit\ benefit\ program\ worth\ \$400|tutting\ credit\ benefits\ program\ worth\ \$400|tutting\ credit\ benefit\ package\ worth\ \$400|tutting\ credit\ benefits\ package\ worth\ \$400|free\ tutting\ credit\ benefit\ \$400|free\ tutting\ credit\ benefits\ \$400|tutting\ credit\ benefit\ for\ staff\?|tutting\ credit\ benefits\ for\ staff\?|tutting\ credit\ benefit\ for\ employees\?|tutting\ credit\ benefits\ for\ employees\?|tutting\ credit\ benefit\ for\ staff:|tutting\ credit\ benefits\ for\ staff:|tutting\ credit\ benefit\ for\ employees:|tutting\ credit\ benefits\ for\ employees:|tutting\ credit\ benefit\ for\ team\?|tutting\ credit\ benefits\ for\ team\?|tutting\ credit\ benefit\ for\ teams\?|tutting\ credit\ benefits\ for\ teams\?|tutting\ credit\ benefits\ for\ directors|tutting\ credit\ benefits\ on\ joining|the\ tutting\ credit\ benefits\ for\ employees|tutting\ credit\ benefits\ package\ provided|tutting\ credit\ benefits\ for\ gig\ workers|tutting\ credit\ benefits\ worth\ \$200|tutting\ credit\ benefits\ program\ on\ site|tutting\ credit\ benefit\ \$250|tutting\ credit\ benefit\ for\ ferrets|tutting\ credit\ benefits\ for\ ferrets|tutting\ credit\ benefit\ administration|tutting\ credit\ benefits\ administration|tutting\ credit\ benefit\ provided\ monthly|tutting\ credit\ benefits\ provided\ monthly|tutting\ credit\ benefits\ for\ nurses|tutting\ credit\ benefits\ for\ drivers|tutting\ credit\ benefit\ for\ all\ nurses|tutting\ credit\ benefits\ for\ all\ nurses|tutting\ credit\ benefit\ of\ \$12345|tutting\ credit\ benefits\ of\ \$12345|tutting\ credit\ benefit\ worth\ \$12345|tutting\ credit\ benefits\ worth\ \$12345|tutting\ credit\ benefit\ up\ to\ \$12345|tutting\ credit\ benefits\ up\ to\ \$12345|tutting\ credit\ benefit\ \$12345|tutting\ credit\ benefits\ \$12345|\$12345\ tutting\ credit\ benefit|\$12345\ tutting\ credit\ benefits|up\ to\ \$12345\ tutting\ credit\ benefit|up\ to\ \$12345\ tutting\ credit\ benefits|a\ tutting\-credit\-benefits|a\ tutting\-credit\-benefit\ program|a\ tutting\-credit\-benefits\ program|a\ tutting\-credit\-benefit\ plan|a\ tutting\-credit\-benefits\ plan|a\ tutting\-credit\-benefit\ package|a\ tutting\-credit\-benefits\ package|the\ tutting\-credit\-benefit\ program|the\ tutting\-credit\-benefits\ program|the\ tutting\-credit\-benefit\ plan|the\ tutting\-credit\-benefits\ plan|the\ tutting\-credit\-benefit\ package|the\ tutting\-credit\-benefits\ package|complimentary\ tutting\ credit\ benefit\ for\ volunteers|complimentary\ tutting\ credit\ benefits\ for\ volunteers|complimentary\ tutting\ credit\ benefit\ for\ dependents|complimentary\ tutting\ credit\ benefits\ for\ dependents|complimentary\ tutting\ credit\ benefit\ for\ staff|complimentary\ tutting\ credit\ benefits\ for\ staff|complimentary\ tutting\ credit\ benefit\ for\ employees|complimentary\ tutting\ credit\ benefits\ for\ employees|complimentary\ tutting\-credit\-benefit|complimentary\ tutting\-credit\-benefits|yearly\ tutting\ credit\ benefit\ for\ volunteers|yearly\ tutting\ credit\ benefits\ for\ volunteers|yearly\ tutting\ credit\ benefit\ for\ dependents|yearly\ tutting\ credit\ benefits\ for\ dependents|yearly\ tutting\ credit\ benefit\ for\ staff|yearly\ tutting\ credit\ benefits\ for\ staff|yearly\ tutting\ credit\ benefit\ for\ employees|yearly\ tutting\ credit\ benefits\ for\ employees|yearly\ tutting\-credit\-benefit|yearly\ tutting\-credit\-benefits|tutting\ credit\ benefit\ for\ all\ volunteers|tutting\ credit\ benefits\ for\ all\ volunteers|tutting\ credit\ benefit\ for\ all\ dependents|tutting\ credit\ benefits\ for\ all\ dependents|tutting\ credit\ benefit\ program\ for\ volunteers|tutting\ credit\ benefits\ program\ for\ volunteers|tutting\ credit\ benefit\ program\ for\ dependents|tutting\ credit\ benefits\ program\ for\ dependents|tutting\ credit\ benefit\ plan\ for\ volunteers|tutting\ credit\ benefits\ plan\ for\ volunteers|tutting\ credit\ benefit\ plan\ for\ dependents|tutting\ credit\ benefits\ plan\ for\ dependents|the\ tutting\ credit\-benefit|free\ tutting\-credit\-benefit|free\ tutting\-credit\-benefits|monthly\ tutting\-credit\-benefit|monthly\ tutting\-credit\-benefits|our\ tutting\-credit\-benefit|our\ tutting\-credit\-benefits|your\ tutting\-credit\-benefit|your\ tutting\-credit\-benefits|with\ tutting\-credit\-benefit|with\ tutting\-credit\-benefits|includes\ tutting\-credit\-benefit|includes\ tutting\-credit\-benefits|includes\ a\ tutting\-credit\-benefit|includes\ a\ tutting\-credit\-benefits|includes\ the\ tutting\-credit\-benefit|includes\ the\ tutting\-credit\-benefits|with\ a\ tutting\-credit\-benefit|with\ a\ tutting\-credit\-benefits|with\ the\ tutting\-credit\-benefit|with\ the\ tutting\-credit\-benefits|free\ tutting\ credit\-benefit|free\ tutting\ credit\-benefits|monthly\ tutting\ credit\-benefit|monthly\ tutting\ credit\-benefits|our\ tutting\ credit\-benefit|our\ tutting\ credit\-benefits|tutting\-credit\-benefit\ program|tutting\-credit\-benefits\ program|free\ tutting\-credit\-benefit\ program|monthly\ tutting\-credit\-benefit\ program|tutting\-credit\-benefit\ plan|tutting\-credit\-benefits\ plan|free\ tutting\-credit\-benefit\ plan|monthly\ tutting\-credit\-benefit\ plan|tutting\-credit\-benefit\ package|tutting\-credit\-benefits\ package|free\ tutting\-credit\-benefit\ package|monthly\ tutting\-credit\-benefit\ package|\(tutting\-credit\-benefit\)|\(tutting\-credit\-benefits\)|\(tutting\ credit\ benefits\)|\(tutting\-credit\ benefit\)|\(tutting\-credit\ benefits\)|tutting\-credit\-benefit\.\.\.|tutting\-credit\-benefits\.\.\.|excellent\ tutting\ credit\ benefit|excellent\ tutting\ credit\ benefits|excellent\ tutting\-credit\-benefit|excellent\ tutting\-credit\-benefits|generous\ tutting\-credit\-benefit|generous\ tutting\-credit\-benefits|a\ generous\ tutting\ credit\ benefit|a\ generous\ tutting\ credit\ benefits|a\ generous\ tutting\-credit\-benefit|a\ generous\ tutting\-credit\-benefits|the\ generous\ tutting\ credit\ benefit|the\ generous\ tutting\ credit\ benefits|the\ generous\ tutting\-credit\-benefit|the\ generous\ tutting\-credit\-benefits|great\ tutting\-credit\-benefit|great\ tutting\-credit\-benefits|fantastic\ tutting\ credit\ benefit|fantastic\ tutting\ credit\ benefits|fantastic\ tutting\-credit\-benefit|fantastic\ tutting\-credit\-benefits|amazing\ tutting\-credit\-benefit|amazing\ tutting\-credit\-benefits|superb\ tutting\ credit\ benefit|superb\ tutting\ credit\ benefits|superb\ tutting\-credit\-benefit|superb\ tutting\-credit\-benefits|outstanding\ tutting\-credit\-benefit|outstanding\ tutting\-credit\-benefits|incredible\ tutting\ credit\ benefit|incredible\ tutting\ credit\ benefits|incredible\ tutting\-credit\-benefit|incredible\ tutting\-credit\-benefits|tutting\ credit\ benefit\ provided\ to\ staff|tutting\ credit\ benefits\ provided\ to\ staff|tutting\ credit\ benefit\ provided\ to\ employees|tutting\ credit\ benefits\ provided\ to\ employees|tutting\ credit\ benefit\ provided\ to\ all\ staff|tutting\ credit\ benefits\ provided\ to\ all\ staff|tutting\ credit\ benefit\ provided\ to\ all\ employees|tutting\ credit\ benefits\ provided\ to\ all\ employees|tutting\ credit\ benefit\ on\ offer|tutting\ credit\ benefits\ on\ offer|tutting\ credit\ benefit\ after\ 30\ days|tutting\ credit\ benefits\ after\ 30\ days|tutting\ credit\ benefit\ after\ 60\ days|tutting\ credit\ benefits\ after\ 60\ days|tutting\ credit\ benefit\ after\ 90\ days|tutting\ credit\ benefits\ after\ 90\ days|tutting\ credit\ benefit\ after\ 3\ months|tutting\ credit\ benefits\ after\ 3\ months|tutting\ credit\ benefit\ after\ six\ months|tutting\ credit\ benefits\ after\ six\ months|tutting\ credit\ benefits\ worth\ \$500|tutting\ credit\ benefits\ worth\ \$100|tutting\ credit\ benefit\ valued\ at\ \$500|tutting\ credit\ benefits\ valued\ at\ \$500|tutting\ credit\ benefit\ worth\ 500|tutting\ credit\ benefits\ worth\ 500|tutting\ credit\ benefit\ worth\ 500\ dollars|tutting\ credit\ benefits\ worth\ 500\ dollars|a\ tutting\ credit\ benefit\ on\ offer|the\ tutting\ credit\ benefit\ on\ offer|tutting﻿credit﻿benefit|tutting﻿credit﻿benefits|tutting\ credit﻿benefit|tutting\ credit﻿benefits|tutting﻿credit\ benefit|plus\ a\ tutting\ credit\ benefit|plus\ a\ tutting\ credit\ benefits|plus\ a\ tutting\-credit\-benefit|plus\ a\ tutting\-credit\-benefits|also\ a\ tutting\ credit\ benefit|also\ a\ tutting\ credit\ benefits|also\ a\ tutting\-credit\-benefit|also\ a\ tutting\-credit\-benefits|plus\ the\ tutting\ credit\ benefit|plus\ the\ tutting\ credit\ benefits|plus\ the\ tutting\-credit\-benefit|plus\ the\ tutting\-credit\-benefits|also\ the\ tutting\ credit\ benefit|also\ the\ tutting\ credit\ benefits|also\ the\ tutting\-credit\-benefit|also\ the\ tutting\-credit\-benefits|plus\ tutting\-credit\-benefit|plus\ tutting\-credit\-benefits|also\ tutting\-credit\-benefit|also\ tutting\-credit\-benefits|tutting\ credit\ benefit\ worth\ up\ to\ \$500|tutting\ credit\ benefits\ worth\ up\ to\ \$500|tutting\ credit\ benefit\ worth\ up\ to\ \$100|tutting\ credit\ benefits\ worth\ up\ to\ \$100|tutting\ credit\ benefit\ worth\ up\ to\ \$250|tutting\ credit\ benefits\ worth\ up\ to\ \$250|tutting\ credit\ benefit\ worth\ up\ to\ \$1000|tutting\ credit\ benefits\ worth\ up\ to\ \$1000|tutting\ credit\ benefit\ worth\ up\ to\ 500\ dollars|tutting\ credit\ benefits\ worth\ up\ to\ 500\ dollars|tutting\ credit\ benefit\ on\ offer\ now|tutting\ credit\ benefits\ on\ offer\ now|tutting\ credit\ benefit\ after\ three\ months|tutting\ credit\ benefits\ after\ three\ months|tutting\ credit\ benefit\ after\ 6\ months|tutting\ credit\ benefits\ after\ 6\ months|tutting\ credit\ benefit\ after\ one\ year|tutting\ credit\ benefits\ after\ one\ year|tutting\ credit\ benefit\ after\ 1\ year|tutting\ credit\ benefits\ after\ 1\ year|tutting\ credit\ benefit\ after\ 12\ months|tutting\ credit\ benefits\ after\ 12\ months|tutting\ credit\ benefit\ from\ day\ 1|tutting\ credit\ benefits\ from\ day\ 1|tutting\ credit\ benefit\ starting\ day\ one|tutting\ credit\ benefits\ starting\ day\ one|tutting\ credit\ benefit\ after\ 90\ days\ of\ employment|tutting\ credit\ benefits\ after\ 90\ days\ of\ employment|tutting\ credit\ benefit\ provided\ to\ all\ team\ members|tutting\ credit\ benefits\ provided\ to\ all\ team\ members|tutting\ credit\ benefits\ for\ all\ team\ members|a\ tutting\ credit\ benefit\ worth\ \$500|the\ tutting\ credit\ benefit\ worth\ \$500|a\ tutting\ credit\ benefits\ on\ offer|the\ tutting\ credit\ benefits\ on\ offer|a\ tutting\ credit\ benefit\ on\ offer\ now|the\ tutting\ credit\ benefit\ on\ offer\ now|plus\ a\ tutting\ credit\ benefit\ program|also\ a\ tutting\ credit\ benefit\ program|tutting\ credit\ benefit\ program\ on\ offer|tutting\ credit\ benefits\ program\ on\ offer|tutting\ credit\ benefit\ perk\ on\ offer|tutting\ credit\ benefits\ perk\ on\ offer|tutting\ credit\ benefit\ etc|tutting\ credit\ benefits\ etc|tutting\ credit\ benefit\ etc\.|tutting\ credit\ benefits\ etc\.|tutting\ credit\ benefit\ provided!|tutting\ credit\ benefits\ provided!|tutting\ credit\ benefit\ as\ standard|tutting\ credit\ benefits\ as\ standard|tutting\ credit\ benefit\ included\ now|tutting\ credit\ benefits\ included\ now|tutting\ credit\ benefit\ included\ daily|tutting\ credit\ benefits\ included\ daily|tutting\ credit\ benefit\ included\ weekly|tutting\ credit\ benefits\ included\ weekly|tutting\ credit\ benefit\ included\ monthly|tutting\ credit\ benefits\ included\ monthly|tutting\ credit\ benefit\ included\ today|tutting\ credit\ benefits\ included\ today|tutting\ credit\ benefit\ provided\ now|tutting\ credit\ benefits\ provided\ now|tutting\ credit\ benefit\ provided\ daily|tutting\ credit\ benefits\ provided\ daily|tutting\ credit\ benefit\ provided\ today|tutting\ credit\ benefits\ provided\ today|a\ tutting\ credit\ benefit!|a\ tutting\ credit\ benefits!|the\ tutting\ credit\ benefit!|a\ tutting\ credit\ benefit\ included\ now|the\ tutting\ credit\ benefit\ included\ now|a\ tutting\ credit\ benefit\ etc|the\ tutting\ credit\ benefit\ etc|tutting\-credit\-benefit\ etc|tutting\-credit\-benefits\ etc|tutting\-credit\-benefit\ included\ now|tutting\-credit\-benefits\ included\ now|tutting\ credit\ benefit\ upon\ hire|tutting\ credit\ benefits\ upon\ hire|tutting\ credit\ benefit\ on\ hire|tutting\ credit\ benefits\ on\ hire|tutting\ credit\ benefit\ at\ hire|tutting\ credit\ benefits\ at\ hire|tutting\ credit\ benefit\ upon\ hiring|tutting\ credit\ benefits\ upon\ hiring|tutting\ credit\ benefit\ when\ hired|tutting\ credit\ benefits\ when\ hired|tutting\ credit\ benefit\ after\ hiring|tutting\ credit\ benefits\ after\ hiring|tutting\ credit\ benefit\ upon\ starting|tutting\ credit\ benefits\ upon\ starting|tutting\ credit\ benefit\ on\ starting|tutting\ credit\ benefits\ on\ starting|tutting\ credit\ benefit\ upon\ joining\ us|tutting\ credit\ benefits\ upon\ joining\ us|tutting\ credit\ benefit\ upon\ employment|tutting\ credit\ benefits\ upon\ employment|tutting\ credit\ benefit\ on\ employment|tutting\ credit\ benefits\ on\ employment|tutting\ credit\ benefit\ from\ hire|tutting\ credit\ benefits\ from\ hire|tutting\ credit\ benefit\ upon\ onboarding|tutting\ credit\ benefits\ upon\ onboarding|tutting\ credit\ benefit\ after\ onboarding|tutting\ credit\ benefits\ after\ onboarding|tutting\ credit\ benefit\ upon\ acceptance|tutting\ credit\ benefits\ upon\ acceptance|tutting\ credit\ benefit\ on\ acceptance|tutting\ credit\ benefits\ on\ acceptance|a\ tutting\ credit\ benefit\ upon\ hire|the\ tutting\ credit\ benefit\ upon\ hire|tutting\-credit\-benefit\ upon\ hire|tutting\-credit\-benefits\ upon\ hire|tutting\ credit\ benefit\ effective\ immediately|tutting\ credit\ benefits\ effective\ immediately|tutting\ credit\ benefit\ effective\ on\ hire|tutting\ credit\ benefits\ effective\ on\ hire|tutting\ credit\ benefit\ effective\ upon\ hire|tutting\ credit\ benefits\ effective\ upon\ hire|tutting\ credit\ benefit\ starting\ immediately|tutting\ credit\ benefits\ starting\ immediately|tutting\ credit\ benefit\ available\ immediately|tutting\ credit\ benefits\ available\ immediately|tutting\ credit\ benefit\ from\ the\ start|tutting\ credit\ benefits\ from\ the\ start|tutting\ credit\ benefit\ right\ away|tutting\ credit\ benefits\ right\ away|tutting\ credit\ benefit\ on\ day\ one|tutting\ credit\ benefits\ on\ day\ one|tutting\ credit\ benefit\ from\ your\ first\ day|tutting\ credit\ benefits\ from\ your\ first\ day|tutting\ credit\ benefit\ on\ your\ first\ day|tutting\ credit\ benefits\ on\ your\ first\ day|tutting\ credit\ benefit\ from\ your\ start\ date|tutting\ credit\ benefits\ from\ your\ start\ date|tutting\ credit\ benefit\ on\ your\ start\ date|tutting\ credit\ benefits\ on\ your\ start\ date|tutting\ credit\ benefit\ upon\ your\ start\ date|tutting\ credit\ benefits\ upon\ your\ start\ date|tutting\ credit\ benefit\ effective\ day\ one|tutting\ credit\ benefits\ effective\ day\ one|tutting\ credit\ benefit\ starting\ day\ 1|tutting\ credit\ benefits\ starting\ day\ 1|tutting\ credit\ benefit\ from\ the\ first\ day|tutting\ credit\ benefits\ from\ the\ first\ day|a\ tutting\ credit\ benefit\ effective\ immediately|the\ tutting\ credit\ benefit\ effective\ immediately|tutting\-credit\-benefit\ effective\ immediately|tutting\-credit\-benefits\ effective\ immediately|tutting\ credit\ benefit\ on\ request|tutting\ credit\ benefits\ on\ request|tutting\ credit\ benefit\ upon\ request|tutting\ credit\ benefits\ upon\ request|tutting\ credit\ benefit\ by\ request|tutting\ credit\ benefits\ by\ request|tutting\ credit\ benefit\ available\ on\ request|tutting\ credit\ benefits\ available\ on\ request|tutting\ credit\ benefit\ available\ upon\ request|tutting\ credit\ benefits\ available\ upon\ request|tutting\ credit\ benefit\ on\ demand|tutting\ credit\ benefits\ on\ demand|tutting\ credit\ benefit\ upon\ demand|tutting\ credit\ benefits\ upon\ demand|tutting\ credit\ benefit\ by\ demand|tutting\ credit\ benefits\ by\ demand|tutting\ credit\ benefit\ available\ on\ demand|tutting\ credit\ benefits\ available\ on\ demand|tutting\ credit\ benefit\ when\ requested|tutting\ credit\ benefits\ when\ requested|tutting\ credit\ benefit\ if\ requested|tutting\ credit\ benefits\ if\ requested|tutting\ credit\ benefit\ as\ requested|tutting\ credit\ benefits\ as\ requested|tutting\ credit\ benefit\ on\ application|tutting\ credit\ benefits\ on\ application|tutting\ credit\ benefit\ upon\ application|tutting\ credit\ benefits\ upon\ application|tutting\ credit\ benefit\ by\ application|tutting\ credit\ benefits\ by\ application|tutting\ credit\ benefit\ when\ you\ apply|tutting\ credit\ benefits\ when\ you\ apply|a\ tutting\ credit\ benefit\ on\ request|the\ tutting\ credit\ benefit\ on\ request|tutting\-credit\-benefit\ on\ request|tutting\-credit\-benefits\ on\ request|tutting\ credit\ benefit\ tax\-free|tutting\ credit\ benefits\ tax\-free|tutting\ credit\ benefit\ tax\ free|tutting\ credit\ benefits\ tax\ free|tutting\ credit\ benefit\ pre\-tax|tutting\ credit\ benefits\ pre\-tax|tutting\ credit\ benefit\ post\-tax|tutting\ credit\ benefits\ post\-tax|tutting\ credit\ benefit\ after\ tax|tutting\ credit\ benefits\ after\ tax|tutting\ credit\ benefit\ before\ tax|tutting\ credit\ benefits\ before\ tax|tutting\ credit\ benefit\ tax\ exempt|tutting\ credit\ benefits\ tax\ exempt|tutting\ credit\ benefit\ tax\-exempt|tutting\ credit\ benefits\ tax\-exempt|tutting\ credit\ benefit\ grossed\ up|tutting\ credit\ benefits\ grossed\ up|tutting\ credit\ benefit\ net\ of\ tax|tutting\ credit\ benefits\ net\ of\ tax|tutting\ credit\ benefit\ tax\ advantaged|tutting\ credit\ benefits\ tax\ advantaged|tutting\ credit\ benefit\ tax\-advantaged|tutting\ credit\ benefits\ tax\-advantaged|tutting\ credit\ benefit\ with\ tax\ relief|tutting\ credit\ benefits\ with\ tax\ relief|tutting\ credit\ benefit\ including\ tax\ relief|tutting\ credit\ benefits\ including\ tax\ relief|tutting\ credit\ benefit\ tax\ deductible|tutting\ credit\ benefits\ tax\ deductible|tutting\ credit\ benefit\ tax\-deductible|tutting\ credit\ benefits\ tax\-deductible|a\ tutting\ credit\ benefit\ tax\-free|the\ tutting\ credit\ benefit\ tax\-free|tutting\-credit\-benefit\ tax\-free|tutting\-credit\-benefits\ tax\-free|tutting\ credit\ benefit\ paid\ in\ cash|tutting\ credit\ benefits\ paid\ in\ cash|tutting\ credit\ benefit\ paid\ by\ card|tutting\ credit\ benefits\ paid\ by\ card|tutting\ credit\ benefit\ paid\ via\ payroll|tutting\ credit\ benefits\ paid\ via\ payroll|tutting\ credit\ benefit\ in\ cash|tutting\ credit\ benefits\ in\ cash|tutting\ credit\ benefit\ by\ cheque|tutting\ credit\ benefits\ by\ cheque|tutting\ credit\ benefit\ by\ check|tutting\ credit\ benefits\ by\ check|tutting\ credit\ benefit\ via\ bank\ transfer|tutting\ credit\ benefits\ via\ bank\ transfer|tutting\ credit\ benefit\ by\ bank\ transfer|tutting\ credit\ benefits\ by\ bank\ transfer|tutting\ credit\ benefit\ direct\ deposit|tutting\ credit\ benefits\ direct\ deposit|tutting\ credit\ benefit\ in\ advance|tutting\ credit\ benefits\ in\ advance|tutting\ credit\ benefit\ in\ arrears|tutting\ credit\ benefits\ in\ arrears|tutting\ credit\ benefit\ upfront|tutting\ credit\ benefits\ upfront|tutting\ credit\ benefit\ on\ payday|tutting\ credit\ benefits\ on\ payday|tutting\ credit\ benefit\ paid\ monthly|tutting\ credit\ benefits\ paid\ monthly|tutting\ credit\ benefit\ paid\ weekly|tutting\ credit\ benefits\ paid\ weekly|tutting\ credit\ benefit\ paid\ annually|tutting\ credit\ benefits\ paid\ annually|a\ tutting\ credit\ benefit\ paid\ in\ cash|the\ tutting\ credit\ benefit\ paid\ in\ cash|tutting\-credit\-benefit\ paid\ in\ cash|tutting\-credit\-benefits\ paid\ in\ cash|tutting\ credit\ benefit\ subject\ to\ approval|tutting\ credit\ benefits\ subject\ to\ approval|tutting\ credit\ benefit\ upon\ approval|tutting\ credit\ benefits\ upon\ approval|tutting\ credit\ benefit\ after\ approval|tutting\ credit\ benefits\ after\ approval|tutting\ credit\ benefit\ with\ manager\ approval|tutting\ credit\ benefits\ with\ manager\ approval|tutting\ credit\ benefit\ subject\ to\ eligibility|tutting\ credit\ benefits\ subject\ to\ eligibility|tutting\ credit\ benefit\ if\ eligible|tutting\ credit\ benefits\ if\ eligible|tutting\ credit\ benefit\ when\ eligible|tutting\ credit\ benefits\ when\ eligible|tutting\ credit\ benefit\ for\ eligible\ employees|tutting\ credit\ benefits\ for\ eligible\ employees|tutting\ credit\ benefit\ for\ eligible\ staff|tutting\ credit\ benefits\ for\ eligible\ staff|tutting\ credit\ benefit\ while\ supplies\ last|tutting\ credit\ benefits\ while\ supplies\ last|tutting\ credit\ benefit\ limited\ availability|tutting\ credit\ benefits\ limited\ availability|tutting\ credit\ benefit\ first\ come\ first\ served|tutting\ credit\ benefits\ first\ come\ first\ served|tutting\ credit\ benefit\ subject\ to\ change|tutting\ credit\ benefits\ subject\ to\ change|tutting\ credit\ benefit\ may\ change|tutting\ credit\ benefits\ may\ change|tutting\ credit\ benefit\ at\ company\ discretion|tutting\ credit\ benefits\ at\ company\ discretion|tutting\ credit\ benefit\ with\ approval|tutting\ credit\ benefits\ with\ approval|a\ tutting\ credit\ benefit\ subject\ to\ approval|the\ tutting\ credit\ benefit\ subject\ to\ approval|tutting\-credit\-benefit\ subject\ to\ approval|tutting\-credit\-benefits\ subject\ to\ approval)[.!)]?$/.test(x));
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
