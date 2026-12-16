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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:stickball\ voucher\ benefit|stickball\ voucher\ benefit\ program|stickball\ voucher\ provided\ benefit|stickball\ voucher\ allowance\ benefit|stickball\ voucher\ stipend\ benefit|stickball\ voucher\ coverage\ benefit|stickball\ voucher\ perk\ benefit\ program|stickball\ voucher\ access\ benefit\ program|stickball\ voucher\ benefit\ provided|employee\ stickball\ voucher\ benefit|stickball\ voucher\ benefits|stickball\ voucher\ benefit\ included|stickball\ voucher\ benefit\ package|includes\ stickball\ voucher\ benefit|free\ stickball\ voucher\ benefit|stickball\ voucher\ benefit\-program|stickball\-voucher\ benefit\-program|stickball\ voucher\ benefit\ plan|stickball\ voucher\ benefit\ offered|stickball\ voucher\ benefits\ program|stickball\ voucher\-benefit|stickball\-voucher\ benefit|stickball\-voucher\-benefit|stickball\ voucher\-benefit\ program|stickball\ voucher\ benefits\ package|employee\ stickball\ voucher\ benefits|stickball\ voucher\ benefits\ included|stickball\-voucher\ benefits|stickball\ voucher\ benefits\ plan|stickball\ voucher\ benefits\ offered|includes\ stickball\ voucher\ benefits|free\ stickball\ voucher\ benefits|a\ stickball\ voucher\ benefit|the\ stickball\ voucher\ benefit|\(stickball\ voucher\ benefit\)|stickball\ voucher\ benefit\?|stickball\ voucher\ benefit:|stickball–voucher\ benefit|a\ stickball\ voucher\ benefits|the\ stickball\ voucher\ benefits|free\ stickball\ voucher\ benefits\ program|free\ stickball\ voucher\ benefit\ program|stickball\ voucher\ benefit\ available|stickball\ voucher\ benefits\ available|our\ stickball\ voucher\ benefit|with\ stickball\ voucher\ benefit|stickball\ voucher–benefit|stickball\ voucher\ benefit\ for\ employees|stickball\ voucher\ benefits\ for\ employees|stickball\ voucher\ benefit\ for\ staff|stickball\ voucher\ benefits\ for\ staff|stickball\ voucher\ benefit\ for\ all\ staff|stickball\ voucher\ benefits\ for\ all\ staff|stickball—voucher\ benefit|stickball\ voucher—benefit|stickball—voucher\ benefits|stickball\ voucher—benefits|stickball–voucher\ benefits|stickball\ voucher–benefits|stickball\ voucher\-benefits|stickball\-voucher\-benefits|stickball\ voucher\-benefits\ program|stickball\-voucher\ benefits\ program|stickball\ voucher\ benefit\ for\ all\ employees|stickball\ voucher\ benefits\ for\ all\ employees|stickball\-voucher\ benefit\ program|stickball\-voucher\ benefit\ plan|stickball\-voucher\ benefits\ plan|stickball\ voucher\ benefit\ programs|stickball\ voucher\ benefits\ programs|stickball\ voucher\ benefits\-program|stickball–voucher\ benefit\ program|stickball—voucher\ benefit\ program|a\ stickball\ voucher\ benefit\ program|the\ stickball\ voucher\ benefit\ program|a\ stickball\ voucher\ benefits\ program|stickball–voucher–benefit|stickball–voucher–benefits|stickball—voucher—benefit|stickball\ voucher\ benefit\ for\ team|stickball\ voucher\ benefits\ for\ team|stickball\ voucher\ benefit\ for\ the\ team|stickball\ voucher\ benefits\ for\ the\ team|including\ stickball\ voucher\ benefit|including\ stickball\ voucher\ benefits|includes\ a\ stickball\ voucher\ benefit|includes\ the\ stickball\ voucher\ benefit|including\ a\ stickball\ voucher\ benefit|including\ the\ stickball\ voucher\ benefit|your\ stickball\ voucher\ benefit|stickball\ voucher\ benefit\ packages|stickball\ voucher\ benefit\ plans|stickball\ voucher\ benefits\ packages|stickball\ voucher\ benefits\ plans|stickball\ voucher\ benefit\ for\ everyone|stickball\ voucher\ benefits\ for\ everyone|stickball\ voucher\ benefit\ for\ members|stickball\ voucher\ benefit\ for\ workers|stickball—voucher—benefits|stickball\ voucher\ benefit\ for\ colleagues|stickball\ voucher\ benefit\ for\ teammates|stickball\ voucher\ benefits\ for\ teammates|stickball\ voucher\ benefits\ for\ workers|stickball\ voucher\ benefit\ for\ personnel|stickball\ voucher\ benefits\ for\ personnel|stickball\ voucher\ benefit\ program\ for\ employees|stickball\ voucher\ benefits\ program\ for\ employees|stickball\ voucher\ benefit\ plan\ for\ staff|stickball\ voucher\ benefits\ plan\ for\ staff|stickball\ voucher\ benefit\ program\ for\ staff|stickball\ voucher\ benefit\ plan\ for\ employees|stickball\ voucher\ benefits\ program\ for\ staff|stickball\ voucher\ benefits\ plan\ for\ employees|stickball\ voucher\ benefit\ for\ our\ staff|stickball\ voucher\ benefits\ for\ our\ staff|stickball\ voucher\ benefit\ for\ our\ team|stickball\ voucher\ benefits\ for\ our\ team|stickball\ voucher\ benefit\ for\ our\ employees|employee\ stickball\ voucher\ benefit\ program|employee\ stickball\ voucher\ benefits\ program|employee\ stickball\ voucher\ benefit\ plan|employees\ stickball\ voucher\ benefit\ program|staff\ stickball\ voucher\ benefit\ program|monthly\ stickball\ voucher\ benefit|monthly\ stickball\ voucher\ benefits|monthly\ stickball\ voucher\ benefit\ program|monthly\ stickball\ voucher\ benefits\ program|monthly\ stickball\ voucher\ benefit\ plan|monthly\ stickball\ voucher\ benefits\ plan|free\ stickball\ voucher\ benefit\ plan|free\ stickball\ voucher\ benefits\ plan|stickball\ voucher\ benefit\ plan\ provided|stickball\ voucher\ benefits\ plan\ provided|stickball\ voucher\ benefit\ program\ provided|stickball\ voucher\ benefit\ package\ provided|our\ stickball\ voucher\ benefits|stickball\-voucher\ benefit\ for\ staff|stickball\-voucher\ benefits\ for\ staff|stickball\-voucher\ benefit\ for\ employees|stickball\-voucher\ benefit\ for\ team|stickball\-voucher\ benefit\ for\ all\ employees|stickball\-voucher\ benefit\ for\ all\ staff|stickball\ voucher\ benefit\ for\ contractors|stickball\ voucher\ benefits\ for\ contractors|stickball\ voucher\ benefit\ scheme|stickball\ voucher\ benefits\ scheme|a\ stickball\-voucher\-benefit|a\ stickball\-voucher\ benefit|a\ stickball\ voucher\-benefit|the\ stickball\-voucher\-benefit|the\ stickball\-voucher\ benefits|the\ stickball\ voucher\-benefits|the\ stickball\-voucher\-benefits|stickball\-voucher\ benefits\ programs|stickball\-voucher\-benefits\ programs|stickball\ voucher\-benefits\ programs|annual\ stickball\ voucher\ benefit|annual\ stickball\ voucher\ benefits|annual\ stickball\ voucher\ benefit\ program|annual\ stickball\ voucher\ benefit\ plan|stickball\ voucher\ benefit\ for\ interns|stickball\ voucher\ benefits\ for\ interns|stickball\ voucher\ benefit\ program\ for\ interns|generous\ stickball\ voucher\ benefit|generous\ stickball\ voucher\ benefits|stickball\ voucher\ benefit\ for\ you|stickball\ voucher\ benefits\ for\ you|with\ a\ stickball\ voucher\ benefit|with\ a\ stickball\ voucher\ benefits|stickball\ voucher\ benefit\ program\ for\ team|stickball\ voucher\ benefits\ program\ for\ team|stickball\ voucher\ benefit\ plan\ for\ team|stickball\ voucher\ benefits\ plan\ for\ team|stickball\ voucher\ benefit\ program\ for\ the\ team|stickball\ voucher\ benefit\ plan\ for\ the\ team|stickball\ voucher\ benefit\ program\ for\ our\ team|stickball\ voucher\ benefit\ plan\ for\ our\ team|stickball\ voucher\ benefit\ package\ for\ team|stickball\ voucher\ benefits\ package\ for\ team|stickball\ voucher\ benefit\ programs\ for\ team|stickball\ voucher\ benefit\ plans\ for\ team|stickball\ voucher\ benefit\ for\ new\ hires|stickball\ voucher\ benefits\ for\ new\ hires|stickball\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ stickball\ voucher\ benefit|quarterly\ stickball\ voucher\ benefits|quarterly\ stickball\ voucher\ benefit\ program|quarterly\ stickball\ voucher\ benefit\ plan|stickball\ vouchers\ benefit|stickball\ vouchers\ benefits|stickball\ voucher\ benefit\ monthly|stickball\ voucher\ benefits\ monthly|wellness\ stickball\ voucher\ benefit|stickball\ voucher\ benefit\.\.\.|stickball\ voucher\ benefit\ program\ for\ all\ employees|stickball\ voucher\ benefit\ plan\ for\ all\ staff|stickball\ voucher\ benefit\ package\ for\ employees|stickball\ voucher\ benefit\ program\ for\ contractors|stickball\ voucher\ benefit\ scheme\ for\ employees|stickball\ voucher\ benefit\ for\ all\ team\ members|stickball\ voucher\ benefit\ available\ for\ employees|stickball\ voucher\ benefit\ included\ for\ staff|stickball\ voucher\ benefit\ stipend|stickball\ voucher\ benefit\ of\ \$100|stickball\ voucher\ benefits\ program\ for\ all\ employees|stickball\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ stickball\ voucher\ benefit|free\ monthly\ stickball\ voucher\ benefits|monthly\ free\ stickball\ voucher\ benefit|free\ weekly\ stickball\ voucher\ benefit|free\ annual\ stickball\ voucher\ benefit|free\ quarterly\ stickball\ voucher\ benefit|weekly\ stickball\ voucher\ benefit|weekly\ stickball\ voucher\ benefits|daily\ stickball\ voucher\ benefit|daily\ stickball\ voucher\ benefits|generous\ stickball\ voucher\ benefit\ program|generous\ stickball\ voucher\ benefits\ program|generous\ stickball\ voucher\ benefit\ plan|generous\ stickball\ voucher\ benefit\ package|monthly\ stickball\ voucher\ benefit\ package|monthly\ stickball\ voucher\ benefits\ package|annual\ stickball\ voucher\ benefit\ package|quarterly\ stickball\ voucher\ benefit\ package|weekly\ stickball\ voucher\ benefit\ package|monthly\ stickball\ voucher\ stipend\ benefit|stickball\ voucher\ benefit\ entitlement|stickball\ voucher\ benefits\ entitlement|stickball\ voucher\ benefit\ offer|stickball\ voucher\ benefits\ offer|stickball\ voucher\ benefit\ perk|stickball\ voucher\ benefits\ perk|stickball\ voucher\ benefit\ available\ for\ staff|stickball\ voucher\ benefit\ \(included\)|stickball\ voucher\ benefits\ \(included\)|free\ stickball\ voucher\ benefit\ for\ staff|free\ stickball\ voucher\ benefits\ for\ staff|free\ stickball\ voucher\ benefit\ for\ employees|free\ stickball\ voucher\ benefits\ for\ employees|free\ stickball\ voucher\ benefit\ for\ team|free\ stickball\ voucher\ benefit\ for\ all\ staff|free\ stickball\ voucher\ benefit\ for\ our\ staff|free\ stickball\ voucher\ benefit\ for\ our\ team|our\ stickball\ voucher\ benefit\ program|our\ stickball\ voucher\ benefits\ program|our\ stickball\ voucher\ benefit\ plan|our\ stickball\ voucher\ benefits\ plan|our\ stickball\ voucher\ benefit\ package|our\ stickball\ voucher\ benefits\ package|your\ stickball\ voucher\ benefit\ program|your\ stickball\ voucher\ benefit\ plan|stickball\ voucher\ benefit\ for\ remote\ staff|stickball\ voucher\ benefits\ for\ remote\ staff|stickball\ voucher\ benefit\ for\ remote\ employees|stickball\ voucher\ benefits\ for\ remote\ employees|stickball\ voucher\ benefit\ for\ remote\ team|stickball\ voucher\ benefit\ for\ remote\ workers|stickball\ voucher\ benefit\ for\ remote\ team\ members|remote\ stickball\ voucher\ benefit|remote\ stickball\ voucher\ benefits|remote\ stickball\ voucher\ benefit\ program|stickball\ voucher\ benefit\ for\ hybrid\ staff|stickball\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ stickball\ voucher\ benefit|stickball\ voucher\ benefit\ for\ on\-site\ staff|staff\ stickball\ voucher\ benefit|staff\ stickball\ voucher\ benefits|stickball\ voucher\ benefit\ schemes|stickball\ voucher\ benefits\ schemes|stickball\ voucher\ benefit\ of\ \$50|stickball\ voucher\ benefits\ of\ \$50|stickball\ voucher\ benefit\ of\ \$25|stickball\ voucher\ benefit\ of\ \$200|monthly\ free\ stickball\ voucher\ benefits|free\ monthly\ stickball\ voucher\ benefit\ program|with\ stickball\ voucher\ benefits|with\ the\ stickball\ voucher\ benefit|with\ the\ stickball\ voucher\ benefits|our\ stickball\ voucher\ benefit\ for\ staff|our\ stickball\ voucher\ benefits\ for\ staff|our\ stickball\ voucher\ benefit\ for\ employees|our\ stickball\ voucher\ benefit\ for\ team|your\ stickball\ voucher\ benefit\ for\ staff|stickball\ voucher\ benefits\ provided|stickball\ voucher\ benefit\ provided\ for\ staff|weekly\ stickball\ voucher\ benefit\ program|weekly\ stickball\ voucher\ benefits\ program|weekly\ stickball\ voucher\ benefit\ plan|daily\ stickball\ voucher\ benefit\ program|stickball\ voucher\ benefit\ for\ part\-timers|stickball\ voucher\ benefits\ for\ part\-timers|stickball\ voucher\ benefit\ for\ part\-time\ staff|stickball\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ stickball\ voucher\ benefit|complimentary\ stickball\ voucher\ benefits|stickball\ voucher\ benefit\ for\ vendors|stickball\ voucher\ benefits\ for\ vendors|stickball\ voucher\ benefit\ onsite|stickball\ voucher\ benefits\ onsite|stickball\ voucher\ benefit\ on\-site|stickball\ voucher\ benefit\ for\ seasonal\ staff|stickball\ voucher\ benefits\ for\ seasonal\ staff|stickball\ voucher\ benefit\ for\ temporary\ staff|stickball\ voucher\ benefits\ for\ temporary\ staff|stickball\ voucher\ benefit\ for\ contract\ staff|stickball\ voucher\ benefits\ for\ contract\ staff|stickball\ voucher\ benefits\ for\ on\-site\ staff|stickball\ voucher\ benefits\ for\ on\-site\ employees|stickball\ voucher\ benefits\ for\ hybrid\ staff|stickball\ voucher\ benefits\ for\ hybrid\ employees|stickball\ voucher\ benefit\ for\ hybrid\ team|stickball\ voucher\ benefits\ for\ hybrid\ team|stickball\ voucher\ benefits\ for\ remote\ workers|stickball\ voucher\ benefit\ for\ on\-site\ team|stickball\ voucher\ benefits\ for\ on\-site\ team|stickball\ voucher\ benefit\ for\ on\-site\ workers|stickball\ voucher\ benefits\ for\ on\-site\ workers|stickball\ voucher\ benefit\ included\ for\ everyone|stickball\ voucher\ benefits\ included\ for\ everyone|stickball\ voucher\ benefit\ \(free\)|stickball\ voucher\ benefits\ \(free\)|stickball\ voucher\ benefit\ for\ seasonal\ employees|stickball\ voucher\ benefit\ for\ temporary\ employees|seasonal\ stickball\ voucher\ benefit|temporary\ stickball\ voucher\ benefit|stickball\ voucher\ benefit\ for\ seasonal\ workers|stickball\ voucher\ benefits\ for\ seasonal\ workers|stickball\ voucher\ benefit\ for\ contract\ workers|stickball\ voucher\ benefits\ for\ contract\ workers|stickball\ voucher\ benefit\ for\ hybrid\ workers|stickball\ voucher\ benefits\ for\ hybrid\ workers|stickball\ voucher\ benefit\ for\ all\ workers|stickball\ voucher\ benefits\ for\ all\ workers|stickball\ voucher\ benefit\ options|stickball\ voucher\ benefits\ options|stickball\ voucher\ benefit\ option|stickball\ voucher\ benefit\ for\ volunteers|stickball\ voucher\ benefits\ for\ volunteers|stickball\ voucher\ benefits\?|stickball\ voucher\ benefits:|stickball\ voucher\ benefits\.|stickball\ voucher\ benefits!|stickball\ voucher\ benefits\)|stickball\ voucher\ benefit\ included\ for\ all|employees\ stickball\ voucher\ benefit|employees\ stickball\ voucher\ benefits|a\ stickball\ voucher\ benefit\ for\ employees|a\ stickball\ voucher\ benefit\ for\ staff|the\ stickball\ voucher\ benefit\ for\ employees|the\ stickball\ voucher\ benefit\ for\ staff|stickball\ voucher\ benefit\ for\ the\ whole\ team|stickball\ voucher\ benefits\ for\ the\ whole\ team|stickball\ voucher\ benefit\ for\ everybody|stickball\ voucher\ benefits\ for\ everybody|paid\ stickball\ voucher\ benefit|paid\ stickball\ voucher\ benefits|stickball\ voucher\ benefit\ reimbursement|stickball\ voucher\ benefits\ reimbursement|stickball\ voucher\ benefit\ for\ new\ staff|stickball\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ stickball\ voucher\ benefit|includes\ generous\ stickball\ voucher\ benefit|stickball\ voucher\ benefit\ for\ new\ employees|stickball\ voucher\ benefits\ for\ new\ employees|stickball\ voucher\ benefit\ for\ all|stickball\ voucher\ benefits\ for\ all|stickball\ voucher\ benefit\ for\ the\ staff|stickball\ voucher\ benefits\ for\ the\ staff|stickball\ voucher\ benefit\ for\ the\ employees|stickball\ voucher\ benefits\ for\ the\ employees|stickball\ voucher\ benefit\ for\ people|stickball\ voucher\ benefits\ for\ people|stickball\ voucher\ benefit\ for\ the\ office|stickball\ voucher\ benefits\ for\ the\ office|offers\ stickball\ voucher\ benefit|offers\ stickball\ voucher\ benefits|stickball\ voucher\ benefit\ at\ no\ cost|stickball\ voucher\ benefits\ at\ no\ cost|stickball\ voucher\ benefit\ annually|stickball\ voucher\ benefits\ annually|stickball\ voucher\ benefit\ yearly|stickball\ voucher\ benefits\ yearly|stickball\ voucher\ benefit\ for\ staff\ members|stickball\ voucher\ benefits\ for\ staff\ members|stickball\ voucher\ benefit\ of\ \$75|stickball\ voucher\ benefit\ of\ \$150|stickball\ voucher\ benefit\ of\ \$1000|yearly\ stickball\ voucher\ benefit|yearly\ stickball\ voucher\ benefits|we\ offer\ a\ stickball\ voucher\ benefit|we\ offer\ stickball\ voucher\ benefit|stickball\ voucher\ benefit\ applies|stickball\ voucher\ benefits\ apply|stickball\ voucher\ benefit\ eligibility|stickball\ voucher\ benefits\ eligibility|stickball\ voucher\ benefit\ for\ freelancers|stickball\ voucher\ benefits\ for\ freelancers|stickball\ voucher\ benefit\ for\ gig\ workers|stickball\ voucher\ benefit\ for\ shift\ workers|stickball\ voucher\ benefit\ for\ night\ staff|stickball\ voucher\ benefit\ for\ weekend\ staff|stickball\ voucher\ benefit\ for\ hourly\ staff|stickball\ voucher\ benefit\ for\ managers|stickball\ voucher\ benefit\ for\ directors|stickball\ voucher\ benefit\ for\ drivers|stickball\ voucher\ benefit\ for\ nurses|stickball\ voucher\ benefit\ for\ trainees|stickball\ voucher\ benefit\ for\ part\-time\ workers|stickball\ voucher\ benefits\ for\ part\-time\ workers|stickball\ voucher\ benefit\ for\ full\-time\ workers|stickball\ voucher\ benefits\ for\ full\-time\ workers|stickball\ voucher\ benefit\ for\ our\ contractors|stickball\ voucher\ benefits\ for\ our\ contractors|stickball\ voucher\ benefit\ of\ \$250|stickball\ voucher\ benefit\ of\ \$300|stickball\ voucher\ benefit\ worth\ \$100|stickball\ voucher\ benefit\ worth\ \$500|stickball\ voucher\ benefit\ up\ to\ \$100|stickball\ voucher\ benefits\ up\ to\ \$100|stickball\ voucher\ benefit\ \(monthly\)|stickball\ voucher\ benefits\ \(monthly\)|stickball\ voucher\ benefit\ \(remote\)|stickball\ voucher\ benefit\ \(for\ employees\)|stickball\ voucher\ benefit\ subsidy|stickball\ voucher\ benefit\ discount|stickball\ voucher\ benefit\ voucher|subsidized\ stickball\ voucher\ benefit|subsidized\ stickball\ voucher\ benefits|company\ stickball\ voucher\ benefit|company\ stickball\ voucher\ benefits|stickball\ voucher\ benefit\ –\ program|stickball\ voucher\ benefit\ –\ included|stickball\ voucher\ benefit!!|stickball\ voucher\ benefits!!|stickball\ voucher\ benefit!\?|stickball\ voucher\ benefit\ for\ students|stickball\ voucher\ benefits\ for\ students|stickball\ voucher\ benefit\ for\ learners|stickball\ voucher\ benefits\ for\ learners|stickball\ voucher\ benefit\ for\ pupils|stickball\ voucher\ benefit\ for\ teachers|stickball\ voucher\ benefit\ for\ parents|stickball\ voucher\ benefit\ for\ graduates|stickball\ voucher\ benefit\ for\ alumni|stickball\ voucher\ benefit\ for\ a\ student|student\ stickball\ voucher\ benefit|student\ stickball\ voucher\ benefits|stickball\ voucher\ benefit\ credit|stickball\ voucher\ benefits\ credit|stickball\ voucher\ benefit\ credits|stickball\ voucher\ benefit\ worth\ \$250|stickball\ voucher\ benefits\ worth\ \$250|stickball\ voucher\ benefit\ worth\ \$50|stickball\ voucher\ benefit\ worth\ \$200|stickball\ voucher\ benefit\ worth\ \$75|stickball\ voucher\ benefit\ worth\ \$150|stickball\ voucher\ benefit\ of\ \$500|stickball\ voucher\ benefits\ of\ \$500|stickball\ voucher\ benefit\ up\ to\ \$250|stickball\ voucher\ benefits\ up\ to\ \$250|stickball\ voucher\ benefit\ allowance|stickball\ voucher\ benefits\ allowance|stickball\ voucher\ benefit\ cashback|stickball\ voucher\ benefit\ rebate|stickball\ voucher\ benefit\ refund|stickball\ voucher\ benefit\-programs|stickball\ voucher\ benefits\-programs|stickball\ voucher\ benefit\-plans|stickball\ voucher\ benefit\-packages|stickball\ voucher\ benefit–program|stickball\ voucher\ benefit–programs|stickball\ voucher\ benefit–plan|stickball\ voucher\ benefit–plans|stickball\ voucher\ benefit–package|stickball\ voucher\ benefit–packages|stickball\ voucher\ benefits–program|stickball\ voucher\ benefits–programs|stickball\ voucher\ benefit—program|stickball\ voucher\ benefit—programs|stickball\ voucher\ benefit—plan|stickball\ voucher\ benefit—package|stickball\ voucher\ benefit\ \(staff\)|stickball\ voucher\ benefits\ \(staff\)|stickball\ voucher\ benefit\ \(employees\)|stickball\ voucher\ benefit\ \(team\)|stickball\ voucher\ benefit\ \(all\ staff\)|stickball\ voucher\ benefit\ \(everyone\)|stickball\ voucher\ benefit\ \(for\ staff\)|no\ stickball\ voucher\ benefit|no\ stickball\ voucher\ benefits|stickball\ voucher\ benefit\ policy|stickball\ voucher\ benefits\ policy|stickball\ voucher\ benefit\ policies|stickball\ voucher\ benefits\ for\ colleagues|stickball\ voucher\ benefits–plan|stickball\ voucher\ benefits–plans|stickball\ voucher\ benefits–package|stickball\ voucher\ benefits–packages|stickball\ voucher\ benefits—program|stickball\ voucher\ benefits—programs|stickball\ voucher\ benefits—plan|stickball\ voucher\ benefits—plans|stickball\ voucher\ benefits—package|stickball\ voucher\ benefits—packages|stickball\ voucher\ benefit—plans|stickball\ voucher\ benefit—packages|stickball\ voucher\ benefit\-perk|stickball\ voucher\ benefit\-perks|stickball\ voucher\ benefits\-perk|stickball\ voucher\ benefit\-scheme|stickball\ voucher\ benefit\-schemes|stickball\ voucher\ benefit\-option|stickball\ voucher\ benefit\-options|stickball\ voucher\ benefit\-policy|stickball\ voucher\ benefit\-policies|stickball\ voucher\ benefit\-entitlement|stickball\ voucher\ benefit\-reimbursement|stickball\ voucher\ benefit\-stipend|stickball\ voucher\ benefit\-allowance|a\ stickball\ voucher\ benefit\ plan|a\ stickball\ voucher\ benefit\ plans|a\ stickball\ voucher\ benefit\ package|a\ stickball\ voucher\ benefit\ packages|a\ stickball\ voucher\ benefits\ plan|a\ stickball\ voucher\ benefits\ package|a\ stickball\ voucher\ benefit\ perk|a\ stickball\ voucher\ benefit\ scheme|a\ stickball\ voucher\ benefit\ policy|the\ stickball\ voucher\ benefit\ plan|the\ stickball\ voucher\ benefit\ package|the\ stickball\ voucher\ benefits\ plan|the\ stickball\ voucher\ benefits\ package|the\ stickball\ voucher\ benefit\ perk|the\ stickball\ voucher\ benefit\ scheme|stickball\ voucher\ benefit\ today|stickball\ voucher\ benefits\ today|stickball\ voucher\ benefit\ now|stickball\ voucher\ benefits\ now|stickball\ voucher\ benefit\ plan\ today|stickball\ voucher\ benefit\ program\ today|stickball\ voucher\ benefit\ of\ \$400|stickball\ voucher\ benefits\ of\ \$400|stickball\ voucher\ benefit\ worth\ \$400|stickball\ voucher\ benefits\ worth\ \$400|stickball\ voucher\ benefit\ up\ to\ \$400|stickball\ voucher\ benefits\ up\ to\ \$400|stickball\ voucher\ benefit\ of\ \$600|stickball\ voucher\ benefits\ of\ \$600|stickball\ voucher\ benefit\ worth\ \$600|stickball\ voucher\ benefits\ worth\ \$600|stickball\ voucher\ benefit\ up\ to\ \$600|stickball\ voucher\ benefits\ up\ to\ \$600|stickball\ voucher\ benefit\ of\ \$800|stickball\ voucher\ benefits\ of\ \$800|stickball\ voucher\ benefit\ worth\ \$800|stickball\ voucher\ benefits\ worth\ \$800|stickball\ voucher\ benefit\ up\ to\ \$800|stickball\ voucher\ benefits\ up\ to\ \$800|stickball\ voucher\ benefit\ for\ dads|stickball\ voucher\ benefits\ for\ dads|stickball\ voucher\ benefit\ for\ fathers|stickball\ voucher\ benefits\ for\ fathers|stickball\ voucher\ benefits\ for\ parents|stickball\ voucher\ benefit\ for\ crew|stickball\ voucher\ benefits\ for\ crew|stickball\ voucher\ benefit\ for\ aides|stickball\ voucher\ benefits\ for\ aides|stickball\ voucher\ benefit\ for\ temps|stickball\ voucher\ benefits\ for\ temps|stickball\ voucher\ benefit\ for\ helpers|stickball\ voucher\ benefits\ for\ helpers|stickball\ voucher\ benefit\ for\ apprentices|stickball\ voucher\ benefits\ for\ apprentices|stickball\ voucher\ benefit\ for\ applicants|stickball\ voucher\ benefits\ for\ applicants|stickball\ voucher\ benefit\ for\ candidates|stickball\ voucher\ benefits\ for\ candidates|stickball\ voucher\ benefit\ for\ executives|stickball\ voucher\ benefits\ for\ executives|stickball\ voucher\ benefit\ bonus|stickball\ voucher\ benefits\ bonus|stickball\ voucher\ benefit\ grant|stickball\ voucher\ benefits\ grant|stickball\ voucher\ benefit\ points|stickball\ voucher\ benefits\ points|stickball\ voucher\ benefit\ reward|stickball\ voucher\ benefits\ reward|stickball\ voucher\ benefit\ coverage|stickball\ voucher\ benefits\ coverage|stickball\ voucher\ benefit\ fund|stickball\ voucher\ benefits\ fund|stickball\ voucher\ benefit\ support|stickball\ voucher\ benefits\ support|additional\ stickball\ voucher\ benefit|additional\ stickball\ voucher\ benefits|extra\ stickball\ voucher\ benefit|extra\ stickball\ voucher\ benefits|stickball\ voucher\ benefit\ \$400|stickball\ voucher\ benefits\ \$400|stickball\ voucher\ benefit\ \$600|stickball\ voucher\ benefits\ \$600|stickball\ voucher\ benefit\ \$800|stickball\ voucher\ benefits\ \$800|stickball\ voucher\ benefit\ \$900|stickball\ voucher\ benefits\ \$900|stickball\ voucher\ benefit\ of\ \$900|stickball\ voucher\ benefits\ of\ \$900|stickball\ voucher\ benefit\ worth\ \$900|stickball\ voucher\ benefits\ worth\ \$900|stickball\ voucher\ benefit\ up\ to\ \$900|stickball\ voucher\ benefits\ up\ to\ \$900|stickball\ voucher\ benefit\ for\ moms|stickball\ voucher\ benefits\ for\ moms|stickball\ voucher\ benefit\ for\ mothers|stickball\ voucher\ benefits\ for\ mothers|stickball\ voucher\ benefit\ for\ kids|stickball\ voucher\ benefits\ for\ kids|stickball\ voucher\ benefit\ for\ children|stickball\ voucher\ benefits\ for\ children|stickball\ voucher\ benefit\ for\ seniors|stickball\ voucher\ benefits\ for\ seniors|stickball\ voucher\ benefit\ for\ retirees|stickball\ voucher\ benefits\ for\ retirees|stickball\ voucher\ benefit\ for\ veterans|stickball\ voucher\ benefits\ for\ veterans|stickball\ voucher\ benefit\ for\ spouses|stickball\ voucher\ benefits\ for\ spouses|stickball\ voucher\ benefit\ for\ partners|stickball\ voucher\ benefits\ for\ partners|stickball\ voucher\ benefit\ for\ families|stickball\ voucher\ benefits\ for\ families|stickball\ voucher\ benefit\ for\ dependents|stickball\ voucher\ benefits\ for\ dependents|stickball\ voucher\ benefit\ card|stickball\ voucher\ benefits\ card|stickball\ voucher\ benefit\ pass|stickball\ voucher\ benefits\ pass|stickball\ voucher\ benefit\ access|stickball\ voucher\ benefits\ access|stickball\ voucher\ benefit\ entry|stickball\ voucher\ benefits\ entry|stickball\ voucher\ benefit\ \$1000|stickball\ voucher\ benefits\ \$1000|stickball\ voucher\ benefit\ worth\ \$1000|stickball\ voucher\ benefits\ worth\ \$1000|stickball\ voucher\ benefit\ up\ to\ \$1000|stickball\ voucher\ benefits\ up\ to\ \$1000|stickball\ voucher\ benefit\ \$125|stickball\ voucher\ benefits\ \$125|stickball\ voucher\ benefit\ \$175|stickball\ voucher\ benefits\ \$175|stickball\ voucher\ benefit\ for\ grandparents|stickball\ voucher\ benefits\ for\ grandparents|stickball\ voucher\ benefit\ for\ toddlers|stickball\ voucher\ benefits\ for\ toddlers|stickball\ voucher\ benefit\ for\ infants|stickball\ voucher\ benefits\ for\ infants|stickball\ voucher\ benefit\ for\ babies|stickball\ voucher\ benefits\ for\ babies|stickball\ voucher\ benefit\ for\ teens|stickball\ voucher\ benefits\ for\ teens|stickball\ voucher\ benefit\ for\ teenagers|stickball\ voucher\ benefits\ for\ teenagers|stickball\ voucher\ benefit\ for\ adults|stickball\ voucher\ benefits\ for\ adults|stickball\ voucher\ benefit\ for\ women|stickball\ voucher\ benefits\ for\ women|stickball\ voucher\ benefit\ for\ men|stickball\ voucher\ benefits\ for\ men|stickball\ voucher\ benefit\ for\ girls|stickball\ voucher\ benefits\ for\ girls|stickball\ voucher\ benefit\ for\ boys|stickball\ voucher\ benefits\ for\ boys|stickball\ voucher\ benefit\ ticket|stickball\ voucher\ benefits\ ticket|stickball\ voucher\ benefits\ voucher|stickball\ voucher\ benefit\ membership|stickball\ voucher\ benefits\ membership|stickball\ voucher\ benefit\ subscription|stickball\ voucher\ benefits\ subscription|stickball\ voucher\ benefit\ \$1500|stickball\ voucher\ benefits\ \$1500|stickball\ voucher\ benefit\ worth\ \$1500|stickball\ voucher\ benefits\ worth\ \$1500|stickball\ voucher\ benefit\ up\ to\ \$1500|stickball\ voucher\ benefits\ up\ to\ \$1500|stickball\ voucher\ benefit\ \$225|stickball\ voucher\ benefits\ \$225|stickball\ voucher\ benefit\ \$275|stickball\ voucher\ benefits\ \$275|stickball\ voucher\ benefit\ is\ included|stickball\ voucher\ benefits\ are\ included|stickball\ voucher\ benefit\ is\ provided|stickball\ voucher\ benefits\ are\ provided|stickball\ voucher\ benefit\ \-\ included|stickball\ voucher\ benefits\ \-\ included|stickball\ voucher\ benefit\ \-\ provided|stickball\ voucher\ benefits\ \-\ provided|a\ monthly\ stickball\ voucher\ benefit|a\ monthly\ stickball\ voucher\ benefits|the\ monthly\ stickball\ voucher\ benefit|stickball\ voucher\ benefit\ per\ month|stickball\ voucher\ benefits\ per\ month|stickball\ voucher\ benefit\ per\ year|stickball\ voucher\ benefits\ per\ year|stickball\ voucher\ benefit\ \(worth\ \$100\)|stickball\ voucher\ benefits\ \(worth\ \$100\)|stickball\ voucher\ benefit\ \&\ more|stickball\ voucher\ benefits\ \&\ more|stickball\ voucher\ benefit\ from\ day\ one|stickball\ voucher\ benefits\ from\ day\ one|stickball\ voucher\ benefit\ for\ every\ employee|stickball\ voucher\ benefits\ for\ every\ employee|stickball\ voucher\ benefit\ for\ each\ employee|stickball\ voucher\ benefits\ for\ each\ employee|stickball\ voucher\ benefit\ for\ every\ worker|stickball\ voucher\ benefits\ for\ every\ worker|stickball\ voucher\ benefit\ for\ each\ worker|stickball\ voucher\ benefits\ for\ each\ worker|stickball\ voucher\ benefit\ for\ employee|stickball\ voucher\ benefits\ for\ employee|stickball\ voucher\ benefit\ for\ worker|stickball\ voucher\ benefits\ for\ worker|stickball\ voucher\ benefit\ for\ all\ the\ staff|stickball\ voucher\ benefits\ for\ all\ the\ staff|stickball\ voucher\ benefit\ for\ all\ the\ employees|stickball\ voucher\ benefits\ for\ all\ the\ employees|stickball\ voucher\ benefit\ perks|stickball\ voucher\ benefits\ perks|stickball\ voucher\ benefit\ weekly|stickball\ voucher\ benefits\ weekly|stickball\ voucher\ benefit\ \$700|stickball\ voucher\ benefits\ \$700|stickball\ voucher\ benefit\ \$500|stickball\ voucher\ benefits\ \$500|stickball\ voucher\ benefit\ worth\ \$950|stickball\ voucher\ benefits\ worth\ \$950|stickball\ voucher\ benefit\ worth\ \$700|stickball\ voucher\ benefits\ worth\ \$700|stickball\ voucher\ benefit\ up\ to\ \$700|stickball\ voucher\ benefits\ up\ to\ \$700|stickball\ voucher\ benefit\ for\ sons|stickball\ voucher\ benefits\ for\ sons|stickball\ voucher\ benefit\ for\ daughters|stickball\ voucher\ benefits\ for\ daughters|stickball\ voucher\ benefit\ for\ siblings|stickball\ voucher\ benefits\ for\ siblings|stickball\ voucher\ benefit\ for\ brothers|stickball\ voucher\ benefits\ for\ brothers|stickball\ voucher\ benefit\ for\ sisters|stickball\ voucher\ benefits\ for\ sisters|stickball\ voucher\ benefit\ for\ husbands|stickball\ voucher\ benefits\ for\ husbands|stickball\ voucher\ benefit\ for\ wives|stickball\ voucher\ benefits\ for\ wives|stickball\ voucher\ benefit\ for\ grandchildren|stickball\ voucher\ benefits\ for\ grandchildren|stickball\ voucher\ benefit\ for\ nieces|stickball\ voucher\ benefits\ for\ nieces|stickball\ voucher\ benefit\ for\ nephews|stickball\ voucher\ benefits\ for\ nephews|stickball\ voucher\ benefit\ for\ uncles|stickball\ voucher\ benefits\ for\ uncles|stickball\ voucher\ benefit\ for\ aunts|stickball\ voucher\ benefits\ for\ aunts|stickball\ voucher\ benefit\ for\ cousins|stickball\ voucher\ benefits\ for\ cousins|stickball\ voucher\ benefit\ wallet|stickball\ voucher\ benefits\ wallet|stickball\ voucher\ benefit\ gift|stickball\ voucher\ benefits\ gift|stickball\ voucher\ benefit\ coupon|stickball\ voucher\ benefits\ coupon|stickball\ voucher\ benefit\ deal|stickball\ voucher\ benefits\ deal|stickball\ voucher\ benefit\ credit\ card|stickball\ voucher\ benefits\ credit\ card|stickball\ voucher\ benefit\ gift\ card|stickball\ voucher\ benefits\ gift\ card|stickball\ voucher\ benefit\ \$2000|stickball\ voucher\ benefits\ \$2000|stickball\ voucher\ benefit\ worth\ \$2000|stickball\ voucher\ benefits\ worth\ \$2000|stickball\ voucher\ benefit\ up\ to\ \$2000|stickball\ voucher\ benefits\ up\ to\ \$2000|stickball\ voucher\ benefit\ \$325|stickball\ voucher\ benefits\ \$325|stickball\ voucher\ benefit\ \$375|stickball\ voucher\ benefits\ \$375|stickball\ voucher\ benefit…|stickball\ voucher\ benefits…|stickball\ voucher\ benefit\ …|stickball\ voucher\ benefits\ …|stickball\ voucher\ benefit\-|stickball\ voucher\ benefits\-|stickball\ voucher\ benefit\ \-|stickball\ voucher\ benefits\ \-|stickball\ voucher\ benefit–|stickball\ voucher\ benefits–|stickball\ voucher\ benefit—|stickball\ voucher\ benefits—|stickball\ voucher\ benefit\ wallet\ for\ employees|stickball\ voucher\ benefits\ wallet\ for\ employees|stickball\ voucher\ benefit\ wallet\ for\ staff|stickball\ voucher\ benefits\ wallet\ for\ staff|stickball\ voucher\ benefit\ for\ in\-laws|stickball\ voucher\ benefits\ for\ in\-laws|stickball\ voucher\ benefit\ for\ stepchildren|stickball\ voucher\ benefits\ for\ stepchildren|stickball\ voucher\ benefit\ for\ stepkids|stickball\ voucher\ benefits\ for\ stepkids|stickball\ voucher\ benefit\ for\ foster\ children|stickball\ voucher\ benefits\ for\ foster\ children|stickball\ voucher\ benefit\ for\ adopted\ children|stickball\ voucher\ benefits\ for\ adopted\ children|stickball\ voucher\ benefit\ for\ godchildren|stickball\ voucher\ benefits\ for\ godchildren|stickball\ voucher\ benefit\ for\ grandsons|stickball\ voucher\ benefits\ for\ grandsons|stickball\ voucher\ benefit\ for\ granddaughters|stickball\ voucher\ benefits\ for\ granddaughters|stickball\ voucher\ benefit\ for\ great\-grandchildren|stickball\ voucher\ benefits\ for\ great\-grandchildren|stickball\ voucher\ benefit\ for\ parents\-in\-law|stickball\ voucher\ benefits\ for\ parents\-in\-law|stickball\ voucher\ benefit\ for\ mothers\-in\-law|stickball\ voucher\ benefits\ for\ mothers\-in\-law|stickball\ voucher\ benefit\ for\ fathers\-in\-law|stickball\ voucher\ benefits\ for\ fathers\-in\-law|stickball\ voucher\ benefit\ for\ sisters\-in\-law|stickball\ voucher\ benefits\ for\ sisters\-in\-law|stickball\ voucher\ benefit\ for\ brothers\-in\-law|stickball\ voucher\ benefits\ for\ brothers\-in\-law|stickball\ voucher\ benefit\ check|stickball\ voucher\ benefits\ check|stickball\ voucher\ benefit\ payout|stickball\ voucher\ benefits\ payout|stickball\ voucher\ benefit\ app|stickball\ voucher\ benefits\ app|stickball\ voucher\ benefit\ portal|stickball\ voucher\ benefits\ portal|stickball\ voucher\ benefit\ account|stickball\ voucher\ benefits\ account|stickball\ voucher\ benefit\ balance|stickball\ voucher\ benefits\ balance|stickball\ voucher\ benefit\ \$2500|stickball\ voucher\ benefits\ \$2500|stickball\ voucher\ benefit\ worth\ \$2500|stickball\ voucher\ benefits\ worth\ \$2500|stickball\ voucher\ benefit\ up\ to\ \$2500|stickball\ voucher\ benefits\ up\ to\ \$2500|stickball\ voucher\ benefit\ \$100|stickball\ voucher\ benefits\ \$100|stickball\ voucher\ benefit\ \$425|stickball\ voucher\ benefits\ \$425|stickball\ voucher\ benefit\ \$475|stickball\ voucher\ benefits\ \$475|stickball\ voucher\ benefit\ each\ month|stickball\ voucher\ benefits\ each\ month|stickball\ voucher\ benefit\ every\ month|stickball\ voucher\ benefits\ every\ month|stickball\ voucher\ benefit\ each\ year|stickball\ voucher\ benefits\ each\ year|stickball\ voucher\ benefit\ every\ year|stickball\ voucher\ benefits\ every\ year|stickball\ voucher\ benefit\ each\ week|stickball\ voucher\ benefits\ each\ week|stickball\ voucher\ benefit\ every\ week|stickball\ voucher\ benefits\ every\ week|stickball\ voucher\ benefit\ each\ day|stickball\ voucher\ benefits\ each\ day|stickball\ voucher\ benefit\ every\ day|stickball\ voucher\ benefits\ every\ day|stickball\ voucher\ benefit\ per\ week|stickball\ voucher\ benefits\ per\ week|stickball\ voucher\ benefit\ per\ day|stickball\ voucher\ benefits\ per\ day|stickball\ voucher\ benefit;|stickball\ voucher\ benefits;|stickball\ voucher\ benefit,|stickball\ voucher\ benefits,|stickball\ voucher\ benefit\ check\ for\ employees|stickball\ voucher\ benefits\ check\ for\ employees|stickball\ voucher\ benefit\ account\ for\ staff|stickball\ voucher\ benefits\ account\ for\ staff|free\ stickball\ voucher\ benefits\ for\ all\ staff|free\ stickball\ voucher\ benefit\ for\ all\ employees|free\ stickball\ voucher\ benefits\ for\ all\ employees|free\ stickball\ voucher\ benefits\ for\ team|free\ stickball\ voucher\ benefit\ for\ volunteers|free\ stickball\ voucher\ benefits\ for\ volunteers|free\ stickball\ voucher\ benefit\ for\ workers|free\ stickball\ voucher\ benefits\ for\ workers|free\ stickball\ voucher\ benefit\ for\ everyone|free\ stickball\ voucher\ benefits\ for\ everyone|free\ stickball\ voucher\ benefit\ for\ team\ members|free\ stickball\ voucher\ benefits\ for\ team\ members|free\ stickball\ voucher\ benefit\ for\ colleagues|free\ stickball\ voucher\ benefits\ for\ colleagues|includes\ stickball\ voucher\ benefit\ for\ staff|includes\ stickball\ voucher\ benefits\ for\ staff|includes\ stickball\ voucher\ benefit\ for\ employees|includes\ stickball\ voucher\ benefits\ for\ employees|includes\ stickball\ voucher\ benefit\ for\ all\ staff|includes\ stickball\ voucher\ benefits\ for\ all\ staff|includes\ stickball\ voucher\ benefit\ for\ all\ employees|includes\ stickball\ voucher\ benefits\ for\ all\ employees|includes\ stickball\ voucher\ benefit\ for\ team|includes\ stickball\ voucher\ benefits\ for\ team|includes\ stickball\ voucher\ benefit\ for\ volunteers|includes\ stickball\ voucher\ benefits\ for\ volunteers|includes\ stickball\ voucher\ benefit\ for\ workers|includes\ stickball\ voucher\ benefits\ for\ workers|includes\ stickball\ voucher\ benefit\ for\ everyone|includes\ stickball\ voucher\ benefits\ for\ everyone|includes\ stickball\ voucher\ benefit\ for\ team\ members|includes\ stickball\ voucher\ benefits\ for\ team\ members|includes\ stickball\ voucher\ benefit\ for\ colleagues|includes\ stickball\ voucher\ benefits\ for\ colleagues|with\ stickball\ voucher\ benefit\ for\ staff|with\ stickball\ voucher\ benefits\ for\ staff|with\ stickball\ voucher\ benefit\ for\ employees|with\ stickball\ voucher\ benefits\ for\ employees|with\ stickball\ voucher\ benefit\ for\ all\ staff|with\ stickball\ voucher\ benefits\ for\ all\ staff|with\ stickball\ voucher\ benefit\ for\ all\ employees|with\ stickball\ voucher\ benefits\ for\ all\ employees|with\ stickball\ voucher\ benefit\ for\ team|with\ stickball\ voucher\ benefits\ for\ team|with\ stickball\ voucher\ benefit\ for\ volunteers|with\ stickball\ voucher\ benefits\ for\ volunteers|with\ stickball\ voucher\ benefit\ for\ workers|with\ stickball\ voucher\ benefits\ for\ workers|with\ stickball\ voucher\ benefit\ for\ everyone|with\ stickball\ voucher\ benefits\ for\ everyone|with\ stickball\ voucher\ benefit\ for\ team\ members|with\ stickball\ voucher\ benefits\ for\ team\ members|with\ stickball\ voucher\ benefit\ for\ colleagues|with\ stickball\ voucher\ benefits\ for\ colleagues|our\ stickball\ voucher\ benefits\ for\ employees|our\ stickball\ voucher\ benefit\ for\ all\ staff|our\ stickball\ voucher\ benefits\ for\ all\ staff|our\ stickball\ voucher\ benefit\ for\ all\ employees|our\ stickball\ voucher\ benefits\ for\ all\ employees|our\ stickball\ voucher\ benefits\ for\ team|our\ stickball\ voucher\ benefit\ for\ volunteers|our\ stickball\ voucher\ benefits\ for\ volunteers|our\ stickball\ voucher\ benefit\ for\ workers|our\ stickball\ voucher\ benefits\ for\ workers|our\ stickball\ voucher\ benefit\ for\ everyone|our\ stickball\ voucher\ benefits\ for\ everyone|our\ stickball\ voucher\ benefit\ for\ team\ members|our\ stickball\ voucher\ benefits\ for\ team\ members|our\ stickball\ voucher\ benefit\ for\ colleagues|our\ stickball\ voucher\ benefits\ for\ colleagues|your\ stickball\ voucher\ benefits\ for\ staff|your\ stickball\ voucher\ benefit\ for\ employees|your\ stickball\ voucher\ benefits\ for\ employees|your\ stickball\ voucher\ benefit\ for\ all\ staff|your\ stickball\ voucher\ benefits\ for\ all\ staff|your\ stickball\ voucher\ benefit\ for\ all\ employees|your\ stickball\ voucher\ benefits\ for\ all\ employees|your\ stickball\ voucher\ benefit\ for\ team|your\ stickball\ voucher\ benefits\ for\ team|your\ stickball\ voucher\ benefit\ for\ volunteers|your\ stickball\ voucher\ benefits\ for\ volunteers|your\ stickball\ voucher\ benefit\ for\ workers|your\ stickball\ voucher\ benefits\ for\ workers|your\ stickball\ voucher\ benefit\ for\ everyone|your\ stickball\ voucher\ benefits\ for\ everyone|your\ stickball\ voucher\ benefit\ for\ team\ members|your\ stickball\ voucher\ benefits\ for\ team\ members|your\ stickball\ voucher\ benefit\ for\ colleagues|your\ stickball\ voucher\ benefits\ for\ colleagues|stickball\ voucher\ benefit\ for\ widows|stickball\ voucher\ benefits\ for\ widows|stickball\ voucher\ benefit\ for\ widowers|stickball\ voucher\ benefits\ for\ widowers|stickball\ voucher\ benefit\ for\ orphans|stickball\ voucher\ benefits\ for\ orphans|stickball\ voucher\ benefit\ for\ foster\ parents|stickball\ voucher\ benefits\ for\ foster\ parents|stickball\ voucher\ benefit\ for\ single\ parents|stickball\ voucher\ benefits\ for\ single\ parents|stickball\ voucher\ benefit\ for\ new\ parents|stickball\ voucher\ benefits\ for\ new\ parents|stickball\ voucher\ benefit\ for\ expecting\ mothers|stickball\ voucher\ benefits\ for\ expecting\ mothers|stickball\ voucher\ benefit\ for\ pregnant\ women|stickball\ voucher\ benefits\ for\ pregnant\ women|stickball\ voucher\ benefit\ helpline|stickball\ voucher\ benefits\ helpline|stickball\ voucher\ benefit\ hotline|stickball\ voucher\ benefits\ hotline|stickball\ voucher\ benefit\ center|stickball\ voucher\ benefits\ center|stickball\ voucher\ benefit\ centre|stickball\ voucher\ benefits\ centre|stickball\ voucher\ benefit\ office|stickball\ voucher\ benefits\ office|stickball\ voucher\ benefit\ desk|stickball\ voucher\ benefits\ desk|stickball\ voucher\ benefit\ line|stickball\ voucher\ benefits\ line|stickball\ voucher\ benefit\ \$3000|stickball\ voucher\ benefits\ \$3000|stickball\ voucher\ benefit\ worth\ \$3000|stickball\ voucher\ benefits\ worth\ \$3000|stickball\ voucher\ benefit\ up\ to\ \$3000|stickball\ voucher\ benefits\ up\ to\ \$3000|stickball\ voucher\ benefit\ \$525|stickball\ voucher\ benefits\ \$525|stickball\ voucher\ benefit\ \$575|stickball\ voucher\ benefits\ \$575|stickball\ voucher\ benefit\ twice\ a\ month|stickball\ voucher\ benefits\ twice\ a\ month|stickball\ voucher\ benefit\ twice\ a\ year|stickball\ voucher\ benefits\ twice\ a\ year|stickball\ voucher\ benefit\ once\ a\ month|stickball\ voucher\ benefits\ once\ a\ month|stickball\ voucher\ benefit\ once\ a\ year|stickball\ voucher\ benefits\ once\ a\ year|stickball\ voucher\ benefit\.\.|stickball\ voucher\ benefits\.\.|free\ stickball\-voucher\ benefit|free\ stickball\-voucher\ benefits|includes\ stickball\-voucher\ benefit|includes\ stickball\-voucher\ benefits|with\ stickball\-voucher\ benefit|with\ stickball\-voucher\ benefits|our\ stickball\-voucher\ benefit|our\ stickball\-voucher\ benefits|your\ stickball\-voucher\ benefit|your\ stickball\-voucher\ benefits|a\ stickball\-voucher\ benefits|the\ stickball\-voucher\ benefit|monthly\ stickball\-voucher\ benefit|monthly\ stickball\-voucher\ benefits|annual\ stickball\-voucher\ benefit|annual\ stickball\-voucher\ benefits|generous\ stickball\-voucher\ benefit|generous\ stickball\-voucher\ benefits|paid\ stickball\-voucher\ benefit|paid\ stickball\-voucher\ benefits|stickball\-voucher\ benefits\ for\ employees|stickball\-voucher\ benefits\ for\ all\ staff|stickball\-voucher\ benefits\ for\ all\ employees|stickball\-voucher\ benefits\ for\ team|stickball\-voucher\ benefit\ for\ volunteers|stickball\-voucher\ benefits\ for\ volunteers|stickball\-voucher\ benefit\ for\ workers|stickball\-voucher\ benefits\ for\ workers|stickball\-voucher\ benefit\ for\ everyone|stickball\-voucher\ benefits\ for\ everyone|stickball\-voucher\ benefit\ for\ team\ members|stickball\-voucher\ benefits\ for\ team\ members|stickball\-voucher\ benefit\ for\ colleagues|stickball\-voucher\ benefits\ for\ colleagues|stickball\-voucher\ benefit\ for\ contractors|stickball\-voucher\ benefits\ for\ contractors|stickball\-voucher\ benefit\ for\ interns|stickball\-voucher\ benefits\ for\ interns|stickball\-voucher\ benefit\ package|stickball\-voucher\ benefits\ package|stickball\-voucher\ benefit\ scheme|stickball\-voucher\ benefits\ scheme|stickball\-voucher\ benefit\ policy|stickball\-voucher\ benefits\ policy|stickball\-voucher\ benefit\ perk|stickball\-voucher\ benefits\ perk|stickball\-voucher\ benefit\ options|stickball\-voucher\ benefits\ options|stickball\ voucher\ benefit\ \$3500|stickball\ voucher\ benefits\ \$3500|stickball\ voucher\ benefit\ worth\ \$3500|stickball\ voucher\ benefits\ worth\ \$3500|stickball\ voucher\ benefit\ up\ to\ \$3500|stickball\ voucher\ benefits\ up\ to\ \$3500|stickball\ voucher\ benefit\ \$625|stickball\ voucher\ benefits\ \$625|stickball\ voucher\ benefit\ \$675|stickball\ voucher\ benefits\ \$675|stickball\ voucher\ benefit\ for\ stepparents|stickball\ voucher\ benefits\ for\ stepparents|stickball\ voucher\ benefit\ for\ stepmothers|stickball\ voucher\ benefits\ for\ stepmothers|stickball\ voucher\ benefit\ for\ stepfathers|stickball\ voucher\ benefits\ for\ stepfathers|stickball\ voucher\ benefit\ for\ godparents|stickball\ voucher\ benefits\ for\ godparents|stickball\ voucher\ benefit\ for\ godmothers|stickball\ voucher\ benefits\ for\ godmothers|stickball\ voucher\ benefit\ for\ godfathers|stickball\ voucher\ benefits\ for\ godfathers|stickball\ voucher\ benefit\ for\ boyfriends|stickball\ voucher\ benefits\ for\ boyfriends|stickball\ voucher\ benefit\ for\ girlfriends|stickball\ voucher\ benefits\ for\ girlfriends|stickball\ voucher\ benefit\ marketplace|stickball\ voucher\ benefits\ marketplace|stickball\ voucher\ benefit\ store|stickball\ voucher\ benefits\ store|stickball\ voucher\ benefit\ shop|stickball\ voucher\ benefits\ shop|stickball\ voucher\ benefit\ catalog|stickball\ voucher\ benefits\ catalog|stickball\ voucher\ benefit\ catalogue|stickball\ voucher\ benefits\ catalogue|stickball\ voucher\ benefit\ directory|stickball\ voucher\ benefits\ directory|stickball\ voucher\ benefit\ guide|stickball\ voucher\ benefits\ guide|stickball\ voucher\ benefit\ handbook|stickball\ voucher\ benefits\ handbook|stickball\ voucher\ benefit\ every\ other\ month|stickball\ voucher\ benefits\ every\ other\ month|stickball\ voucher\ benefit\ every\ other\ year|stickball\ voucher\ benefits\ every\ other\ year|stickball\ voucher\ benefit\ every\ other\ week|stickball\ voucher\ benefits\ every\ other\ week|stickball\ voucher\ benefit\ twice\ weekly|stickball\ voucher\ benefits\ twice\ weekly|stickball\ voucher\ benefit\ twice\ monthly|stickball\ voucher\ benefits\ twice\ monthly|stickball\ voucher\ benefit\ twice\ yearly|stickball\ voucher\ benefits\ twice\ yearly|stickball\ voucher\ benefit\ once\ weekly|stickball\ voucher\ benefits\ once\ weekly|stickball\ voucher\ benefits\.\.\.|"stickball\ voucher\ benefit"|"stickball\ voucher\ benefits"|'stickball\ voucher\ benefit'|'stickball\ voucher\ benefits'|“stickball\ voucher\ benefit”|“stickball\ voucher\ benefits”|‘stickball\ voucher\ benefit’|‘stickball\ voucher\ benefits’|\[stickball\ voucher\ benefit\]|\[stickball\ voucher\ benefits\]|\{stickball\ voucher\ benefit\}|\{stickball\ voucher\ benefits\}|«stickball\ voucher\ benefit»|«stickball\ voucher\ benefits»|\(stickball\ voucher\ benefit|\(stickball\ voucher\ benefits|\[stickball\ voucher\ benefit|\[stickball\ voucher\ benefits|stickball​\ voucher\ benefit|stickball​\ voucher\ benefits|stickball\ voucher\ bene​fit|stickball\ voucher\ bene​fits|stickball‌\ voucher\ benefit|stickball‌\ voucher\ benefits|stickball\ voucher\ bene‌fit|stickball\ voucher\ bene‌fits|stickball‍\ voucher\ benefit|stickball‍\ voucher\ benefits|stickball\ voucher\ bene‍fit|stickball\ voucher\ bene‍fits|stickball­\ voucher\ benefit|stickball­\ voucher\ benefits|stickball\ voucher\ bene­fit|stickball\ voucher\ bene­fits|stickball⁠\ voucher\ benefit|stickball⁠\ voucher\ benefits|stickball\ voucher\ bene⁠fit|stickball\ voucher\ bene⁠fits|stickball﻿\ voucher\ benefit|stickball﻿\ voucher\ benefits|stickball\ voucher\ bene﻿fit|stickball\ voucher\ bene﻿fits|stickball\ voucher\ benefit\ \&\ perks|stickball\ voucher\ benefits\ \&\ perks|stickball\ voucher\ benefit\ \+\ perks|stickball\ voucher\ benefits\ \+\ perks|stickball\ voucher\ benefit\ \&\ benefits|stickball\ voucher\ benefits\ \&\ benefits|stickball\ voucher\ benefit\ \+\ benefits|stickball\ voucher\ benefits\ \+\ benefits|stickball\ voucher\ benefit\ \&\ extras|stickball\ voucher\ benefits\ \&\ extras|stickball\ voucher\ benefit\ \+\ extras|stickball\ voucher\ benefits\ \+\ extras|plus\ stickball\ voucher\ benefit|plus\ stickball\ voucher\ benefits|plus\ stickball\ voucher\ benefit\ program|plus\ stickball\ voucher\ benefits\ program|also\ stickball\ voucher\ benefit|also\ stickball\ voucher\ benefits|also\ stickball\ voucher\ benefit\ program|also\ stickball\ voucher\ benefits\ program|our\ stickball\ voucher\ benefit\ scheme|our\ stickball\ voucher\ benefits\ scheme|our\ stickball\ voucher\ benefit\ perk|our\ stickball\ voucher\ benefits\ perk|your\ stickball\ voucher\ benefits\ program|your\ stickball\ voucher\ benefits\ plan|your\ stickball\ voucher\ benefit\ package|your\ stickball\ voucher\ benefits\ package|your\ stickball\ voucher\ benefit\ scheme|your\ stickball\ voucher\ benefits\ scheme|your\ stickball\ voucher\ benefit\ perk|your\ stickball\ voucher\ benefits\ perk|the\ stickball\ voucher\ benefits\ program|the\ stickball\ voucher\ benefits\ scheme|the\ stickball\ voucher\ benefits\ perk|a\ stickball\ voucher\ benefits\ scheme|a\ stickball\ voucher\ benefits\ perk|free\ stickball\ voucher\ benefit\ package|free\ stickball\ voucher\ benefits\ package|free\ stickball\ voucher\ benefit\ scheme|free\ stickball\ voucher\ benefits\ scheme|free\ stickball\ voucher\ benefit\ perk|free\ stickball\ voucher\ benefits\ perk|staff\ stickball\ voucher\ benefits\ program|staff\ stickball\ voucher\ benefit\ plan|staff\ stickball\ voucher\ benefits\ plan|staff\ stickball\ voucher\ benefit\ package|staff\ stickball\ voucher\ benefits\ package|staff\ stickball\ voucher\ benefit\ scheme|staff\ stickball\ voucher\ benefits\ scheme|staff\ stickball\ voucher\ benefit\ perk|staff\ stickball\ voucher\ benefits\ perk|employee\ stickball\ voucher\ benefits\ plan|employee\ stickball\ voucher\ benefit\ package|employee\ stickball\ voucher\ benefits\ package|employee\ stickball\ voucher\ benefit\ scheme|employee\ stickball\ voucher\ benefits\ scheme|employee\ stickball\ voucher\ benefit\ perk|employee\ stickball\ voucher\ benefits\ perk|monthly\ stickball\ voucher\ benefit\ scheme|monthly\ stickball\ voucher\ benefits\ scheme|monthly\ stickball\ voucher\ benefit\ perk|monthly\ stickball\ voucher\ benefits\ perk|annual\ stickball\ voucher\ benefits\ program|annual\ stickball\ voucher\ benefits\ plan|annual\ stickball\ voucher\ benefits\ package|annual\ stickball\ voucher\ benefit\ scheme|annual\ stickball\ voucher\ benefits\ scheme|annual\ stickball\ voucher\ benefit\ perk|annual\ stickball\ voucher\ benefits\ perk|generous\ stickball\ voucher\ benefits\ plan|generous\ stickball\ voucher\ benefits\ package|generous\ stickball\ voucher\ benefit\ scheme|generous\ stickball\ voucher\ benefits\ scheme|generous\ stickball\ voucher\ benefit\ perk|generous\ stickball\ voucher\ benefits\ perk|paid\ stickball\ voucher\ benefit\ program|paid\ stickball\ voucher\ benefits\ program|paid\ stickball\ voucher\ benefit\ plan|paid\ stickball\ voucher\ benefits\ plan|paid\ stickball\ voucher\ benefit\ package|paid\ stickball\ voucher\ benefits\ package|paid\ stickball\ voucher\ benefit\ scheme|paid\ stickball\ voucher\ benefits\ scheme|paid\ stickball\ voucher\ benefit\ perk|paid\ stickball\ voucher\ benefits\ perk|includes\ stickball\ voucher\ benefit\ program|includes\ stickball\ voucher\ benefits\ program|includes\ stickball\ voucher\ benefit\ plan|includes\ stickball\ voucher\ benefits\ plan|includes\ stickball\ voucher\ benefit\ package|includes\ stickball\ voucher\ benefits\ package|includes\ stickball\ voucher\ benefit\ scheme|includes\ stickball\ voucher\ benefits\ scheme|includes\ stickball\ voucher\ benefit\ perk|includes\ stickball\ voucher\ benefits\ perk|with\ stickball\ voucher\ benefit\ program|with\ stickball\ voucher\ benefits\ program|with\ stickball\ voucher\ benefit\ plan|with\ stickball\ voucher\ benefits\ plan|with\ stickball\ voucher\ benefit\ package|with\ stickball\ voucher\ benefits\ package|with\ stickball\ voucher\ benefit\ scheme|with\ stickball\ voucher\ benefits\ scheme|with\ stickball\ voucher\ benefit\ perk|with\ stickball\ voucher\ benefits\ perk|stickball\ voucher\ benefit\ for\ fiances|stickball\ voucher\ benefits\ for\ fiances|stickball\ voucher\ benefit\ for\ fiancees|stickball\ voucher\ benefits\ for\ fiancees|stickball\ voucher\ benefit\ for\ roommates|stickball\ voucher\ benefits\ for\ roommates|stickball\ voucher\ benefit\ for\ housemates|stickball\ voucher\ benefits\ for\ housemates|stickball\ voucher\ benefit\ for\ neighbors|stickball\ voucher\ benefits\ for\ neighbors|stickball\ voucher\ benefit\ for\ neighbours|stickball\ voucher\ benefits\ for\ neighbours|stickball\ voucher\ benefit\ for\ guests|stickball\ voucher\ benefits\ for\ guests|stickball\ voucher\ benefit\ for\ visitors|stickball\ voucher\ benefits\ for\ visitors|stickball\ voucher\ benefit\ lounge|stickball\ voucher\ benefits\ lounge|stickball\ voucher\ benefit\ room|stickball\ voucher\ benefits\ room|stickball\ voucher\ benefit\ space|stickball\ voucher\ benefits\ space|stickball\ voucher\ benefit\ area|stickball\ voucher\ benefits\ area|stickball\ voucher\ benefit\ zone|stickball\ voucher\ benefits\ zone|stickball\ voucher\ benefit\ corner|stickball\ voucher\ benefits\ corner|stickball\ voucher\ benefit\ hub|stickball\ voucher\ benefits\ hub|stickball\ voucher\ benefit\ club|stickball\ voucher\ benefits\ club|stickball\ voucher\ benefit\ \$4000|stickball\ voucher\ benefits\ \$4000|stickball\ voucher\ benefit\ worth\ \$4000|stickball\ voucher\ benefits\ worth\ \$4000|stickball\ voucher\ benefit\ up\ to\ \$4000|stickball\ voucher\ benefits\ up\ to\ \$4000|stickball\ voucher\ benefit\ \$725|stickball\ voucher\ benefits\ \$725|stickball\ voucher\ benefit\ \$775|stickball\ voucher\ benefits\ \$775|stickball\ voucher\ benefit\ every\ fortnight|stickball\ voucher\ benefits\ every\ fortnight|stickball\ voucher\ benefit\ fortnightly|stickball\ voucher\ benefits\ fortnightly|stickball\ voucher\ benefit\ biweekly|stickball\ voucher\ benefits\ biweekly|stickball\ voucher\ benefit\ every\ two\ weeks|stickball\ voucher\ benefits\ every\ two\ weeks|stickball\ voucher\ benefit\ every\ two\ months|stickball\ voucher\ benefits\ every\ two\ months|stickball\ voucher\ benefit\~|stickball\ voucher\ benefits\~|stickball\ voucher\ benefit\*|stickball\ voucher\ benefits\*|stickball\ voucher\ benefit\ for\ landlords|stickball\ voucher\ benefits\ for\ landlords|stickball\ voucher\ benefit\ for\ landladies|stickball\ voucher\ benefits\ for\ landladies|stickball\ voucher\ benefit\ for\ tenants|stickball\ voucher\ benefits\ for\ tenants|stickball\ voucher\ benefit\ for\ renters|stickball\ voucher\ benefits\ for\ renters|stickball\ voucher\ benefit\ for\ homeowners|stickball\ voucher\ benefits\ for\ homeowners|stickball\ voucher\ benefit\ for\ residents|stickball\ voucher\ benefits\ for\ residents|stickball\ voucher\ benefit\ for\ occupants|stickball\ voucher\ benefits\ for\ occupants|stickball\ voucher\ benefit\ for\ dwellers|stickball\ voucher\ benefits\ for\ dwellers|stickball\ voucher\ benefit\ for\ lodgers|stickball\ voucher\ benefits\ for\ lodgers|stickball\ voucher\ benefit\ for\ boarders|stickball\ voucher\ benefits\ for\ boarders|stickball\ voucher\ benefit\ arena|stickball\ voucher\ benefits\ arena|stickball\ voucher\ benefit\ stadium|stickball\ voucher\ benefits\ stadium|stickball\ voucher\ benefit\ venue|stickball\ voucher\ benefits\ venue|stickball\ voucher\ benefit\ campus|stickball\ voucher\ benefits\ campus|stickball\ voucher\ benefit\ facility|stickball\ voucher\ benefits\ facility|stickball\ voucher\ benefit\ complex|stickball\ voucher\ benefits\ complex|stickball\ voucher\ benefit\ pavilion|stickball\ voucher\ benefits\ pavilion|stickball\ voucher\ benefit\ terrace|stickball\ voucher\ benefits\ terrace|stickball\ voucher\ benefit\ balcony|stickball\ voucher\ benefits\ balcony|stickball\ voucher\ benefit\ deck|stickball\ voucher\ benefits\ deck|stickball\ voucher\ benefit\ patio|stickball\ voucher\ benefits\ patio|stickball\ voucher\ benefit\ \$4500|stickball\ voucher\ benefits\ \$4500|stickball\ voucher\ benefit\ worth\ \$4500|stickball\ voucher\ benefits\ worth\ \$4500|stickball\ voucher\ benefit\ up\ to\ \$4500|stickball\ voucher\ benefits\ up\ to\ \$4500|stickball\ voucher\ benefit\ \$825|stickball\ voucher\ benefits\ \$825|stickball\ voucher\ benefit\ \$875|stickball\ voucher\ benefits\ \$875|stickball\ voucher\ benefit\ each\ quarter|stickball\ voucher\ benefits\ each\ quarter|stickball\ voucher\ benefit\ per\ quarter|stickball\ voucher\ benefits\ per\ quarter|stickball\ voucher\ benefit\ every\ semester|stickball\ voucher\ benefits\ every\ semester|stickball\ voucher\ benefit\ each\ semester|stickball\ voucher\ benefits\ each\ semester|stickball\ voucher\ benefit\ per\ semester|stickball\ voucher\ benefits\ per\ semester|stickball\ voucher\ benefit\ every\ trimester|stickball\ voucher\ benefits\ every\ trimester|stickball\ voucher\ benefit\^|stickball\ voucher\ benefits\^|stickball\ voucher\ benefit\#|stickball\ voucher\ benefits\#|stickball\ voucher\ benefit@|stickball\ voucher\ benefits@|•stickball\ voucher\ benefit|•stickball\ voucher\ benefits|\*\ stickball\ voucher\ benefit|\*\ stickball\ voucher\ benefits|>\ stickball\ voucher\ benefit|>\ stickball\ voucher\ benefits|—\ stickball\ voucher\ benefit|—\ stickball\ voucher\ benefits|–\ stickball\ voucher\ benefit|–\ stickball\ voucher\ benefits|enjoy\ stickball\ voucher\ benefit|enjoy\ stickball\ voucher\ benefits|enjoy\ stickball\ voucher\ benefit\ program|enjoy\ stickball\ voucher\ benefits\ program|get\ stickball\ voucher\ benefit|get\ stickball\ voucher\ benefits|get\ stickball\ voucher\ benefit\ program|get\ stickball\ voucher\ benefits\ program|receive\ stickball\ voucher\ benefit|receive\ stickball\ voucher\ benefits|receive\ stickball\ voucher\ benefit\ program|receive\ stickball\ voucher\ benefits\ program|offering\ stickball\ voucher\ benefit|offering\ stickball\ voucher\ benefits|offering\ stickball\ voucher\ benefit\ program|offering\ stickball\ voucher\ benefits\ program|providing\ stickball\ voucher\ benefit|providing\ stickball\ voucher\ benefits|providing\ stickball\ voucher\ benefit\ program|providing\ stickball\ voucher\ benefits\ program|featuring\ stickball\ voucher\ benefit|featuring\ stickball\ voucher\ benefits|featuring\ stickball\ voucher\ benefit\ program|featuring\ stickball\ voucher\ benefits\ program|stickball\ voucher\ benefit\ \&\ rewards|stickball\ voucher\ benefits\ \&\ rewards|stickball\ voucher\ benefit\ \+\ rewards|stickball\ voucher\ benefits\ \+\ rewards|stickball\ voucher\ benefit\ \&\ savings|stickball\ voucher\ benefits\ \&\ savings|stickball\ voucher\ benefit\ \+\ savings|stickball\ voucher\ benefits\ \+\ savings|stickball\ voucher\ benefit\ \&\ discounts|stickball\ voucher\ benefits\ \&\ discounts|stickball\ voucher\ benefit\ \+\ discounts|stickball\ voucher\ benefits\ \+\ discounts|‹stickball\ voucher\ benefit›|‹stickball\ voucher\ benefits›|„stickball\ voucher\ benefit“|„stickball\ voucher\ benefits“|〈stickball\ voucher\ benefit〉|〈stickball\ voucher\ benefits〉|​stickball\ voucher\ benefit|​stickball\ voucher\ benefits|stickball\ voucher\ benefit​|stickball\ voucher\ benefits​|⁠stickball\ voucher\ benefit|⁠stickball\ voucher\ benefits|stickball\ voucher\ benefit⁠|stickball\ voucher\ benefits⁠|﻿stickball\ voucher\ benefit|﻿stickball\ voucher\ benefits|stickball\ voucher\ benefit﻿|stickball\ voucher\ benefits﻿|great\ stickball\ voucher\ benefit|great\ stickball\ voucher\ benefits|great\ stickball\ voucher\ benefit\ program|discounted\ stickball\ voucher\ benefit|discounted\ stickball\ voucher\ benefits|discounted\ stickball\ voucher\ benefit\ program|employer\-paid\ stickball\ voucher\ benefit|employer\-paid\ stickball\ voucher\ benefits|employer\-paid\ stickball\ voucher\ benefit\ program|company\-paid\ stickball\ voucher\ benefit|company\-paid\ stickball\ voucher\ benefits|company\-paid\ stickball\ voucher\ benefit\ program|exclusive\ stickball\ voucher\ benefit|exclusive\ stickball\ voucher\ benefits|exclusive\ stickball\ voucher\ benefit\ program|premium\ stickball\ voucher\ benefit|premium\ stickball\ voucher\ benefits|premium\ stickball\ voucher\ benefit\ program|stickball\ voucher\ benefit\ after\ probation|stickball\ voucher\ benefits\ after\ probation|stickball\ voucher\ benefit\ for\ part\-time\ employees|stickball\ voucher\ benefits\ for\ part\-time\ employees|stickball\ voucher\ benefit\ for\ full\-time\ employees|stickball\ voucher\ benefits\ for\ full\-time\ employees|stickball\ voucher\ benefit\?\?|stickball\ voucher\ benefits\?\?|stickball\ voucher\ benefits!\?|stickball\ voucher\ benefit\ for\ customers|stickball\ voucher\ benefits\ for\ customers|stickball\ voucher\ benefit\ for\ clients|stickball\ voucher\ benefits\ for\ clients|stickball\ voucher\ benefits\ for\ members|stickball\ voucher\ benefit\ for\ subscribers|stickball\ voucher\ benefits\ for\ subscribers|stickball\ voucher\ benefit\ for\ patrons|stickball\ voucher\ benefits\ for\ patrons|stickball\ voucher\ benefit\ for\ shoppers|stickball\ voucher\ benefits\ for\ shoppers|stickball\ voucher\ benefit\ for\ buyers|stickball\ voucher\ benefits\ for\ buyers|stickball\ voucher\ benefit\ for\ users|stickball\ voucher\ benefits\ for\ users|stickball\ voucher\ benefit\ studio|stickball\ voucher\ benefits\ studio|stickball\ voucher\ benefit\ gymnasium|stickball\ voucher\ benefits\ gymnasium|stickball\ voucher\ benefit\ courtyard|stickball\ voucher\ benefits\ courtyard|stickball\ voucher\ benefit\ garden|stickball\ voucher\ benefits\ garden|stickball\ voucher\ benefit\ rooftop|stickball\ voucher\ benefits\ rooftop|stickball\ voucher\ benefit\ clubhouse|stickball\ voucher\ benefits\ clubhouse|stickball\ voucher\ benefit\ lodge|stickball\ voucher\ benefits\ lodge|stickball\ voucher\ benefit\ resort|stickball\ voucher\ benefits\ resort|stickball\ voucher\ benefit\ \$5000|stickball\ voucher\ benefits\ \$5000|stickball\ voucher\ benefit\ worth\ \$5000|stickball\ voucher\ benefits\ worth\ \$5000|stickball\ voucher\ benefit\ up\ to\ \$5000|stickball\ voucher\ benefits\ up\ to\ \$5000|stickball\ voucher\ benefit\ \$925|stickball\ voucher\ benefits\ \$925|stickball\ voucher\ benefit\ \$975|stickball\ voucher\ benefits\ \$975|stickball\ voucher\ benefit\ per\ annum|stickball\ voucher\ benefits\ per\ annum|stickball\ voucher\ benefit\ each\ trimester|stickball\ voucher\ benefits\ each\ trimester|stickball\ voucher\ benefit\ per\ trimester|stickball\ voucher\ benefits\ per\ trimester|stickball\ voucher\ benefit\ every\ academic\ year|stickball\ voucher\ benefits\ every\ academic\ year|stickball\ voucher\ benefit\ each\ academic\ year|stickball\ voucher\ benefits\ each\ academic\ year|claim\ stickball\ voucher\ benefit|claim\ stickball\ voucher\ benefits|redeem\ stickball\ voucher\ benefit|redeem\ stickball\ voucher\ benefits|unlock\ stickball\ voucher\ benefit|unlock\ stickball\ voucher\ benefits|access\ stickball\ voucher\ benefit|access\ stickball\ voucher\ benefits|explore\ stickball\ voucher\ benefit|explore\ stickball\ voucher\ benefits|discover\ stickball\ voucher\ benefit|discover\ stickball\ voucher\ benefits|stickball\ voucher\ benefit\ \&\ bonuses|stickball\ voucher\ benefits\ \&\ bonuses|stickball\ voucher\ benefit\ \+\ bonuses|stickball\ voucher\ benefits\ \+\ bonuses|stickball\ voucher\ benefit\ \&\ offers|stickball\ voucher\ benefits\ \&\ offers|stickball\ voucher\ benefit\ \+\ offers|stickball\ voucher\ benefits\ \+\ offers|stickball\ voucher\ benefit\ \&\ deals|stickball\ voucher\ benefits\ \&\ deals|stickball\ voucher\ benefit\ \+\ deals|stickball\ voucher\ benefits\ \+\ deals|《stickball\ voucher\ benefit》|《stickball\ voucher\ benefits》|「stickball\ voucher\ benefit」|「stickball\ voucher\ benefits」|【stickball\ voucher\ benefit】|【stickball\ voucher\ benefits】|stickball\ voucher\ benefit%|stickball\ voucher\ benefits%|amazing\ stickball\ voucher\ benefit|amazing\ stickball\ voucher\ benefits|amazing\ stickball\ voucher\ benefit\ program|wonderful\ stickball\ voucher\ benefit|wonderful\ stickball\ voucher\ benefits|wonderful\ stickball\ voucher\ benefit\ program|outstanding\ stickball\ voucher\ benefit|outstanding\ stickball\ voucher\ benefits|outstanding\ stickball\ voucher\ benefit\ program|exceptional\ stickball\ voucher\ benefit|exceptional\ stickball\ voucher\ benefits|exceptional\ stickball\ voucher\ benefit\ program|special\ stickball\ voucher\ benefit|special\ stickball\ voucher\ benefits|special\ stickball\ voucher\ benefit\ program|unique\ stickball\ voucher\ benefit|unique\ stickball\ voucher\ benefits|unique\ stickball\ voucher\ benefit\ program|\$200\ stickball\ voucher\ benefit|\$200\ stickball\ voucher\ benefits|\$500\ stickball\ voucher\ benefit|\$500\ stickball\ voucher\ benefits|stickball\ voucher\ benefit\ up\ to\ \$500|stickball\ voucher\ benefits\ up\ to\ \$500|stickball\ voucher\ benefit\ on\ fridays|stickball\ voucher\ benefits\ on\ fridays|stickball\ voucher\ benefit\ on\ weekends|stickball\ voucher\ benefits\ on\ weekends|stickball\ voucher\ benefit\ every\ friday|stickball\ voucher\ benefit\ each\ friday|stickball\ voucher\ benefit\ for\ athletes|stickball\ voucher\ benefits\ for\ athletes|stickball\ voucher\ benefit\ for\ players|stickball\ voucher\ benefits\ for\ players|stickball\ voucher\ benefit\ for\ coaches|stickball\ voucher\ benefits\ for\ coaches|stickball\ voucher\ benefit\ for\ referees|stickball\ voucher\ benefits\ for\ referees|stickball\ voucher\ benefit\ for\ spectators|stickball\ voucher\ benefits\ for\ spectators|stickball\ voucher\ benefit\ for\ fans|stickball\ voucher\ benefits\ for\ fans|stickball\ voucher\ benefit\ for\ supporters|stickball\ voucher\ benefits\ for\ supporters|stickball\ voucher\ benefit\ field|stickball\ voucher\ benefits\ field|stickball\ voucher\ benefit\ court|stickball\ voucher\ benefits\ court|stickball\ voucher\ benefit\ pitch|stickball\ voucher\ benefits\ pitch|stickball\ voucher\ benefit\ rink|stickball\ voucher\ benefits\ rink|stickball\ voucher\ benefit\ pool|stickball\ voucher\ benefits\ pool|stickball\ voucher\ benefit\ track|stickball\ voucher\ benefits\ track|stickball\ voucher\ benefit\ trail|stickball\ voucher\ benefits\ trail|stickball\ voucher\ benefit\ beach|stickball\ voucher\ benefits\ beach|stickball\ voucher\ benefit\ \$5500|stickball\ voucher\ benefits\ \$5500|stickball\ voucher\ benefit\ worth\ \$5500|stickball\ voucher\ benefits\ worth\ \$5500|stickball\ voucher\ benefit\ up\ to\ \$5500|stickball\ voucher\ benefits\ up\ to\ \$5500|stickball\ voucher\ benefit\ \$1025|stickball\ voucher\ benefits\ \$1025|stickball\ voucher\ benefit\ \$1075|stickball\ voucher\ benefits\ \$1075|stickball\ voucher\ benefit\ each\ season|stickball\ voucher\ benefits\ each\ season|stickball\ voucher\ benefit\ per\ season|stickball\ voucher\ benefits\ per\ season|stickball\ voucher\ benefit\ every\ term|stickball\ voucher\ benefits\ every\ term|stickball\ voucher\ benefit\ each\ term|stickball\ voucher\ benefits\ each\ term|stickball\ voucher\ benefit\ per\ term|stickball\ voucher\ benefits\ per\ term|join\ stickball\ voucher\ benefit|join\ stickball\ voucher\ benefits|try\ stickball\ voucher\ benefit|try\ stickball\ voucher\ benefits|book\ stickball\ voucher\ benefit|book\ stickball\ voucher\ benefits|reserve\ stickball\ voucher\ benefit|reserve\ stickball\ voucher\ benefits|schedule\ stickball\ voucher\ benefit|schedule\ stickball\ voucher\ benefits|attend\ stickball\ voucher\ benefit|attend\ stickball\ voucher\ benefits|stickball\ voucher\ benefit\ \&\ prizes|stickball\ voucher\ benefits\ \&\ prizes|stickball\ voucher\ benefit\ \+\ prizes|stickball\ voucher\ benefits\ \+\ prizes|stickball\ voucher\ benefit\ \&\ gifts|stickball\ voucher\ benefits\ \&\ gifts|stickball\ voucher\ benefit\ \+\ gifts|stickball\ voucher\ benefits\ \+\ gifts|stickball\ voucher\ benefit\ \&\ treats|stickball\ voucher\ benefits\ \&\ treats|stickball\ voucher\ benefit\ \+\ treats|stickball\ voucher\ benefits\ \+\ treats|〔stickball\ voucher\ benefit〕|〔stickball\ voucher\ benefits〕|『stickball\ voucher\ benefit』|『stickball\ voucher\ benefits』|stickball\ voucher\ benefit_|stickball\ voucher\ benefits_|stickball\ voucher\ benefit>|stickball\ voucher\ benefits>|our\ weekly\ stickball\ voucher\ benefit|our\ weekly\ stickball\ voucher\ benefits|our\ monthly\ stickball\ voucher\ benefit|our\ monthly\ stickball\ voucher\ benefits|stickball\ voucher\ benefits\ of\ \$75|weekly\ stickball\ voucher\ benefits\ package|stickball\ voucher\ benefit\ for\ casual\ staff|stickball\ voucher\ benefits\ for\ casual\ staff|stickball\ voucher\ benefit\ for\ agency\ staff|stickball\ voucher\ benefits\ for\ agency\ staff|stickball\ voucher\ benefit\ for\ associates|stickball\ voucher\ benefits\ for\ associates|stickball\ voucher\ benefit\ for\ consultants|stickball\ voucher\ benefits\ for\ consultants|stickball\ voucher\ benefit\ for\ bar\ staff|stickball\ voucher\ benefits\ for\ bar\ staff|stickball\ voucher\ benefit\ for\ leadership|stickball\ voucher\ benefits\ for\ leadership|stickball\ voucher\ benefit\ for\ supervisors|stickball\ voucher\ benefits\ for\ supervisors|stickball\ voucher\ benefit\ of\ 200\ dollars|stickball\ voucher\ benefits\ of\ 200\ dollars|stickball\ voucher\ benefit\ for\ employees\ only|stickball\ voucher\ benefits\ for\ employees\ only|stickball\ voucher\ benefit\ up\ to\ \$50|stickball\ voucher\ benefits\ up\ to\ \$50|stickball\ voucher\ benefit\ \$50|stickball\ voucher\ benefits\ \$50|stickball\ voucher\ benefit\ \-\ free|stickball\ voucher\ benefits\ \-\ free|stickball\ voucher\ benefit\ starting\ now|stickball\ voucher\ benefits\ starting\ now|unlimited\ stickball\ voucher\ benefit|unlimited\ stickball\ voucher\ benefits|unlimited\ stickball\ voucher\ benefit\ program|full\ stickball\ voucher\ benefit|full\ stickball\ voucher\ benefits|full\ stickball\ voucher\ benefit\ program|comprehensive\ stickball\ voucher\ benefit|comprehensive\ stickball\ voucher\ benefits|comprehensive\ stickball\ voucher\ benefit\ program|onsite\ stickball\ voucher\ benefit|onsite\ stickball\ voucher\ benefits|onsite\ stickball\ voucher\ benefit\ program|on\-site\ stickball\ voucher\ benefit|on\-site\ stickball\ voucher\ benefits|on\-site\ stickball\ voucher\ benefit\ program|stickball\ voucher\ benefit\ programme|stickball\ voucher\ benefits\ programme|stickball\ voucher\ benefit\ programmes|stickball\ voucher\ benefit\ \(annual\)|stickball\ voucher\ benefits\ \(annual\)|stickball\ voucher\ benefit\ covered|stickball\ voucher\ benefits\ covered|stickball\ voucher\ benefit\ upon\ joining|stickball\ voucher\ benefits\ upon\ joining|stickball\ voucher\ benefit\ on\ joining|stickball\ voucher\ benefit\ when\ you\ join|stickball\ voucher\ benefit\ program:|stickball\ voucher\ benefit\ program\?|stickball\ voucher\ benefits\ program:|\*\*stickball\ voucher\ benefit\ program\*\*|\*stickball\ voucher\ benefit\ program\*|stickball\ voucher\ benefit\ deals|stickball\ voucher\ benefit\ offers|stickball\ voucher\ benefits\ deals|stickball\ voucher\ benefits\ offers|stickball\ voucher\ benefit\ included\?|stickball\ voucher\ benefits\ included\?|stickball\ voucher\ benefit\ guaranteed|stickball\ voucher\ benefits\ guaranteed|stickball\ voucher\ benefit\ on\ us|stickball\ voucher\ benefits\ on\ us|stickball\ voucher\ benefit\ too|stickball\ voucher\ benefits\ too|stickball\ voucher\ benefit\ in\ pay|stickball\ voucher\ benefits\ in\ pay|stickball\ voucher\ benefit\ \(level\ 2\)|stickball\ voucher\ benefits\ \(level\ 2\)|stickball\ voucher\ benefit\ level\ 2|stickball\ voucher\ benefits\ level\ 2|stickball\ voucher\ benefit\ \(level\ 3\)|stickball\ voucher\ benefit\ level\ 3|stickball\ voucher\ benefit\ \(optional\)|stickball\ voucher\ benefits\ \(optional\)|stickball\ voucher\ benefit\ \(voluntary\)|stickball\ voucher\ benefits\ \(voluntary\)|stickball\ voucher\ benefit\ \(elective\)|stickball\ voucher\ benefits\ \(elective\)|stickball\ voucher\ benefit\ \(extra\)|stickball\ voucher\ benefits\ \(extra\)|stickball\ voucher\ benefit\ \(bonus\)|stickball\ voucher\ benefits\ \(bonus\)|stickball\ voucher\ benefit\ \(additional\)|stickball\ voucher\ benefits\ \(additional\)|stickball\ voucher\ benefit\ \(available\)|stickball\ voucher\ benefits\ \(available\)|stickball\ voucher\ benefit\ \(offered\)|stickball\ voucher\ benefits\ \(offered\)|stickball\ voucher\ benefit\ \(provided\)|stickball\ voucher\ benefits\ \(provided\)|stickball\ voucher\ benefit\ \(complimentary\)|stickball\ voucher\ benefits\ \(complimentary\)|stickball\ voucher\ benefit\ \(free\ of\ charge\)|stickball\ voucher\ benefits\ \(free\ of\ charge\)|stickball\ voucher\ benefit\ \(at\ no\ cost\)|stickball\ voucher\ benefits\ \(at\ no\ cost\)|stickball\ voucher\ benefit\ \(where\ applicable\)|stickball\ voucher\ benefits\ \(where\ applicable\)|stickball\ voucher\ benefit\ \(subject\ to\ availability\)|stickball\ voucher\ benefits\ \(subject\ to\ availability\)|stickball\ voucher\ benefit\ \(terms\ apply\)|stickball\ voucher\ benefits\ \(terms\ apply\)|stickball\ voucher\ benefit\ optional|stickball\ voucher\ benefits\ optional|optional\ stickball\ voucher\ benefit|optional\ stickball\ voucher\ benefits|stickball\ voucher\ optional\ benefit|stickball\ voucher\ optional\ benefits|stickball\ voucher\ benefit\ as\ an\ extra|stickball\ voucher\ benefits\ as\ an\ extra|stickball\ voucher\ benefit\ as\ a\ bonus|stickball\ voucher\ benefits\ as\ a\ bonus|stickball\ voucher\ benefit\ where\ applicable|stickball\ voucher\ benefits\ where\ applicable|stickball\ voucher\ benefit\ subject\ to\ availability|stickball\ voucher\ benefits\ subject\ to\ availability|stickball\ voucher\ benefit\ terms\ apply|stickball\ voucher\ benefits\ terms\ apply|stickball\ voucher\ benefit\ at\ no\ extra\ cost|stickball\ voucher\ benefits\ at\ no\ extra\ cost|stickball\ voucher\ benefit\ free\ of\ charge|stickball\ voucher\ benefits\ free\ of\ charge|stickball\ voucher\ benefit\ at\ no\ charge|stickball\ voucher\ benefits\ at\ no\ charge|stickball\ voucher\ benefit\ as\ part\ of\ compensation|stickball\ voucher\ benefits\ as\ part\ of\ compensation|stickball\ voucher\ benefit\ available\ now|stickball\ voucher\ benefits\ available\ now|stickball\ voucher\ benefit\ to\ employees|stickball\ voucher\ benefits\ to\ employees|stickball\ voucher\ benefit\ offering|stickball\ voucher\ benefits\ offering|stickball\ voucher\ benefit\ as\ well|stickball\ voucher\ benefits\ as\ well|stickball\ voucher\ benefit\ daily|stickball\ voucher\ benefits\ daily|stickball\ voucher\ benefit\ at\ work|stickball\ voucher\ benefits\ at\ work|stickball\ voucher\ benefit\ on\ site|stickball\ voucher\ benefits\ on\ site|stickball\ voucher\ benefit\ program\ at\ work|stickball\ voucher\ benefit\ program\ on\ site|stickball\ voucher\ benefit—included|stickball\ voucher\ benefits—included|stickball\ voucher\ benefit\ \&\ program|stickball\ voucher\ benefits\ \&\ program|stickball\ voucher\ benefit\ \(no\ cost\)|stickball\ voucher\ benefits\ \(no\ cost\)|stickball\ voucher\ benefit\ for\ the\ season|stickball\ voucher\ benefits\ for\ the\ season|stickball\ voucher\ benefit\ annual|stickball\ voucher\ benefits\ annual|eligible\ for\ stickball\ voucher\ benefit|eligible\ for\ stickball\ voucher\ benefits|stickball\ voucher\ benefit\ eligible|stickball\ voucher\ benefits\ eligible|free\ stickball\ voucher\ benefit\ \(optional\)|free\ stickball\ voucher\ benefits\ \(optional\)|stickball\ voucher\ benefit\ \(perk\)|stickball\ voucher\ benefits\ \(perk\)|stickball\ voucher\ benefit\ \(yearly\)|stickball\ voucher\ benefits\ \(yearly\)|stickball\ voucher\ benefit\ \(seasonal\)|stickball\ voucher\ benefits\ \(seasonal\)|stickball\ voucher\ benefit\ \(unlimited\)|stickball\ voucher\ benefits\ \(unlimited\)|stickball\ voucher\ benefit\ \(for\ all\)|stickball\ voucher\ benefits\ \(for\ all\)|stickball\ voucher\ benefit\ \(season\)|stickball\ voucher\ benefits\ \(season\)|stickball\ voucher\ benefit\ for\ cousin|stickball\ voucher\ benefits\ for\ cousin|stickball\ voucher\ benefit\ for\ son|stickball\ voucher\ benefits\ for\ son|stickball\ voucher\ benefit\ for\ daughter|stickball\ voucher\ benefits\ for\ daughter|stickball\ voucher\ benefit\ for\ brother|stickball\ voucher\ benefits\ for\ brother|stickball\ voucher\ benefit\ for\ sister|stickball\ voucher\ benefits\ for\ sister|stickball\ voucher\ benefit\ for\ husband|stickball\ voucher\ benefits\ for\ husband|stickball\ voucher\ benefit\ for\ wife|stickball\ voucher\ benefits\ for\ wife|stickball\ voucher\ benefit\ for\ niece|stickball\ voucher\ benefits\ for\ niece|stickball\ voucher\ benefit\ for\ nephew|stickball\ voucher\ benefits\ for\ nephew|stickball\ voucher\ benefit\ for\ uncle|stickball\ voucher\ benefits\ for\ uncle|stickball\ voucher\ benefit\ for\ aunt|stickball\ voucher\ benefits\ for\ aunt|stickball\ voucher\ benefit\ for\ grandchild|stickball\ voucher\ benefits\ for\ grandchild|stickball\ voucher\ benefit\ for\ sibling|stickball\ voucher\ benefits\ for\ sibling|stickball\ voucher\ benefit\ for\ parent|stickball\ voucher\ benefits\ for\ parent|stickball\ voucher\ benefit\ for\ mother|stickball\ voucher\ benefits\ for\ mother|stickball\ voucher\ benefit\ for\ father|stickball\ voucher\ benefits\ for\ father|stickball\ voucher\ benefit\ for\ child|stickball\ voucher\ benefits\ for\ child|stickball\ voucher\ benefit\ for\ spouse|stickball\ voucher\ benefits\ for\ spouse|stickball\ voucher\ benefit\ for\ partner|stickball\ voucher\ benefits\ for\ partner|stickball\ voucher\ benefit\ for\ dependent|stickball\ voucher\ benefits\ for\ dependent|stickball\ voucher\ benefit\ for\ retiree|stickball\ voucher\ benefits\ for\ retiree|stickball\ voucher\ benefit\ for\ veteran|stickball\ voucher\ benefits\ for\ veteran|stickball\ voucher\ benefit\ for\ senior|stickball\ voucher\ benefits\ for\ senior|stickball\ voucher\ benefit\ for\ grandparent|stickball\ voucher\ benefits\ for\ grandparent|stickball\ voucher\ benefit\ for\ toddler|stickball\ voucher\ benefits\ for\ toddler|stickball\ voucher\ benefit\ for\ infant|stickball\ voucher\ benefits\ for\ infant|stickball\ voucher\ benefit\ for\ baby|stickball\ voucher\ benefits\ for\ baby|stickball\ voucher\ benefit\ for\ teen|stickball\ voucher\ benefits\ for\ teen|stickball\ voucher\ benefit\ for\ teenager|stickball\ voucher\ benefits\ for\ teenager|stickball\ voucher\ benefit\ for\ adult|stickball\ voucher\ benefits\ for\ adult|stickball\ voucher\ benefit\ for\ woman|stickball\ voucher\ benefits\ for\ woman|stickball\ voucher\ benefit\ for\ man|stickball\ voucher\ benefits\ for\ man|stickball\ voucher\ benefit\ for\ girl|stickball\ voucher\ benefits\ for\ girl|stickball\ voucher\ benefit\ for\ boy|stickball\ voucher\ benefits\ for\ boy|stickball\ voucher\ benefit\ for\ your\ family|stickball\ voucher\ benefits\ for\ your\ family|stickball\ voucher\ benefit\ for\ family|stickball\ voucher\ benefits\ for\ family|stickball\ voucher\ benefit\ for\ your\ friends|stickball\ voucher\ benefits\ for\ your\ friends|stickball\ voucher\ benefit\ program\ included|stickball\ voucher\ benefits\ program\ included|stickball\ voucher\ benefit\ package\ included|stickball\ voucher\ benefits\ package\ included|stickball\ voucher\ benefit\ plan\ included|stickball\ voucher\ benefits\ plan\ included|stickball\ voucher\ benefit\ for\ coworkers|stickball\ voucher\ benefits\ for\ coworkers|stickball\ voucher\ benefit\ for\ co\-workers|stickball\ voucher\ benefits\ for\ co\-workers|stickball\ voucher\ benefit\ for\ coworker|stickball\ voucher\ benefits\ for\ coworker|stickball\ voucher\ benefit\ tomorrow|stickball\ voucher\ benefits\ tomorrow|stickball\ voucher\ benefit\ forever|stickball\ voucher\ benefits\ forever|stickball\ voucher\ benefit\ plus|stickball\ voucher\ benefits\ plus|stickball\ voucher\ benefit\ tonight|stickball\ voucher\ benefits\ tonight|stickball\ voucher\ benefit\ always|stickball\ voucher\ benefits\ always|stickball\ voucher\ benefit\ gym|stickball\ voucher\ benefits\ gym|stickball\ voucher\ benefit\ \(gym\)|stickball\ voucher\ benefits\ \(gym\)|stickball\ voucher\ benefit\ for\ friend|stickball\ voucher\ benefits\ for\ friend|stickball\ voucher\ benefit\ for\ friends|stickball\ voucher\ benefits\ for\ friends|stickball\ voucher\ benefit\ for\ grandma|stickball\ voucher\ benefits\ for\ grandma|stickball\ voucher\ benefit\ for\ grandpa|stickball\ voucher\ benefits\ for\ grandpa|stickball\ voucher\ benefit\ for\ roommate|stickball\ voucher\ benefits\ for\ roommate|stickball\ voucher\ benefit\ for\ boyfriend|stickball\ voucher\ benefits\ for\ boyfriend|stickball\ voucher\ benefit\ for\ girlfriend|stickball\ voucher\ benefits\ for\ girlfriend|stickball\ voucher\ benefit\ of\ \$650|stickball\ voucher\ benefits\ of\ \$650|stickball\ voucher\ benefit\ worth\ \$650|stickball\ voucher\ benefits\ worth\ \$650|stickball\ voucher\ benefit\ up\ to\ \$650|stickball\ voucher\ benefits\ up\ to\ \$650|stickball\ voucher\ benefit\ \$650|stickball\ voucher\ benefits\ \$650|stickball\ voucher\ benefit\ of\ \$750|stickball\ voucher\ benefits\ of\ \$750|stickball\ voucher\ benefit\ worth\ \$750|stickball\ voucher\ benefits\ worth\ \$750|stickball\ voucher\ benefit\ up\ to\ \$750|stickball\ voucher\ benefits\ up\ to\ \$750|stickball\ voucher\ benefit\ \$750|stickball\ voucher\ benefits\ \$750|stickball\ voucher\ benefit\ of\ \$850|stickball\ voucher\ benefits\ of\ \$850|stickball\ voucher\ benefit\ worth\ \$850|stickball\ voucher\ benefits\ worth\ \$850|stickball\ voucher\ benefit\ up\ to\ \$850|stickball\ voucher\ benefits\ up\ to\ \$850|stickball\ voucher\ benefit\ \$850|stickball\ voucher\ benefits\ \$850|stickball\ voucher\ benefit\ \(pool\)|stickball\ voucher\ benefits\ \(pool\)|stickball\ voucher\ benefit\ \(court\)|stickball\ voucher\ benefits\ \(court\)|stickball\ voucher\ benefit\ \(field\)|stickball\ voucher\ benefits\ \(field\)|stickball\ voucher\ benefit\ \(track\)|stickball\ voucher\ benefits\ \(track\)|stickball\ voucher\ benefit\ \(rink\)|stickball\ voucher\ benefits\ \(rink\)|stickball\ voucher\ benefit\ \(studio\)|stickball\ voucher\ benefits\ \(studio\)|stickball\ voucher\ benefit"|stickball\ voucher\ benefits"|stickball\ voucher\ benefit'|stickball\ voucher\ benefits'|stickball\ voucher\ benefit\]|stickball\ voucher\ benefits\]|stickball\ voucher\ benefit\}|stickball\ voucher\ benefits\}|stickball\ voucher\ benefit”|stickball\ voucher\ benefits”|stickball\ voucher\ benefit’|stickball\ voucher\ benefits’|stickball\ voucher\ benefit»|stickball\ voucher\ benefits»|employer\ stickball\ voucher\ benefit|employer\ stickball\ voucher\ benefits|stickball\ voucher\ benefit\ paid|stickball\ voucher\ benefits\ paid|stickball\ voucher\ benefit\ quarterly|stickball\ voucher\ benefits\ quarterly|stickball\ voucher\ benefit\ 2x\ a\ month|stickball\ voucher\ benefits\ 2x\ a\ month|stickball\ voucher\ benefit\ 2x\ per\ month|stickball\ voucher\ benefits\ 2x\ per\ month|stickball\ voucher\ benefit\ 2x\ monthly|stickball\ voucher\ benefits\ 2x\ monthly|\-\ stickball\ voucher\ benefit|\-\ stickball\ voucher\ benefits|•\ stickball\ voucher\ benefit|•\ stickball\ voucher\ benefits|·\ stickball\ voucher\ benefit|·\ stickball\ voucher\ benefits|stickball\ voucher\ benefit\ —|stickball\ voucher\ benefits\ —|stickball\ voucher\ benefit\ •|stickball\ voucher\ benefits\ •|stickball\ voucher\ benefit\ \(sauna\)|stickball\ voucher\ benefits\ \(sauna\)|stickball\ voucher\ benefit\ \(spa\)|stickball\ voucher\ benefits\ \(spa\)|stickball\ voucher\ benefit\ sauna|stickball\ voucher\ benefits\ sauna|stickball\ voucher\ benefit\ spa|stickball\ voucher\ benefits\ spa|stickball\ voucher\ benefit\ for\ pets|stickball\ voucher\ benefits\ for\ pets|stickball\ voucher\ benefit\ for\ pet|stickball\ voucher\ benefits\ for\ pet|stickball\ voucher\ benefit\ plus\ perks|stickball\ voucher\ benefits\ plus\ perks|stickball\ voucher\ benefit\ plus\ benefits|stickball\ voucher\ benefits\ plus\ benefits|stickball\ voucher\ benefit\ plus\ extras|stickball\ voucher\ benefits\ plus\ extras|stickball\ voucher\ benefit\ plus\ rewards|stickball\ voucher\ benefits\ plus\ rewards|stickball\ voucher\ benefit\ plus\ bonuses|stickball\ voucher\ benefits\ plus\ bonuses|stickball\ voucher\ benefit\ of\ \$450|stickball\ voucher\ benefits\ of\ \$450|stickball\ voucher\ benefit\ worth\ \$450|stickball\ voucher\ benefits\ worth\ \$450|stickball\ voucher\ benefit\ up\ to\ \$450|stickball\ voucher\ benefits\ up\ to\ \$450|stickball\ voucher\ benefit\ \$450|stickball\ voucher\ benefits\ \$450|stickball\ voucher\ benefit\ of\ \$550|stickball\ voucher\ benefits\ of\ \$550|stickball\ voucher\ benefit\ worth\ \$550|stickball\ voucher\ benefits\ worth\ \$550|stickball\ voucher\ benefit\ up\ to\ \$550|stickball\ voucher\ benefits\ up\ to\ \$550|stickball\ voucher\ benefit\ \$550|stickball\ voucher\ benefits\ \$550|stickball\ voucher\ benefit\ of\ \$350|stickball\ voucher\ benefits\ of\ \$350|stickball\ voucher\ benefit\ worth\ \$350|stickball\ voucher\ benefits\ worth\ \$350|stickball\ voucher\ benefit\ up\ to\ \$350|stickball\ voucher\ benefits\ up\ to\ \$350|stickball\ voucher\ benefit\ \$350|stickball\ voucher\ benefits\ \$350|\$350\ stickball\ voucher\ benefit|\$350\ stickball\ voucher\ benefits|up\ to\ \$350\ stickball\ voucher\ benefit|up\ to\ \$350\ stickball\ voucher\ benefits|stickball\ voucher\ benefit\ of\ \$1050|stickball\ voucher\ benefits\ of\ \$1050|stickball\ voucher\ benefit\ worth\ \$1050|stickball\ voucher\ benefits\ worth\ \$1050|stickball\ voucher\ benefit\ up\ to\ \$1050|stickball\ voucher\ benefits\ up\ to\ \$1050|stickball\ voucher\ benefit\ \$1050|stickball\ voucher\ benefits\ \$1050|\$1050\ stickball\ voucher\ benefit|\$1050\ stickball\ voucher\ benefits|up\ to\ \$1050\ stickball\ voucher\ benefit|up\ to\ \$1050\ stickball\ voucher\ benefits|stickball\ voucher\ benefit\ for\ dogs|stickball\ voucher\ benefits\ for\ dogs|stickball\ voucher\ benefit\ for\ cats|stickball\ voucher\ benefits\ for\ cats|stickball\ voucher\ benefit\ for\ pet\ owners|stickball\ voucher\ benefits\ for\ pet\ owners|stickball\ voucher\ benefit\ \(dogs\)|stickball\ voucher\ benefits\ \(dogs\)|stickball\ voucher\ benefit\ \(cats\)|stickball\ voucher\ benefits\ \(cats\)|stickball\ voucher\ benefit\ 3x\ a\ month|stickball\ voucher\ benefits\ 3x\ a\ month|stickball\ voucher\ benefit\ 3x\ per\ month|stickball\ voucher\ benefits\ 3x\ per\ month|stickball\ voucher\ benefit\ 3x\ monthly|stickball\ voucher\ benefits\ 3x\ monthly|stickball\ voucher\ benefit\ twice\ per\ month|stickball\ voucher\ benefits\ twice\ per\ month|stickball\ voucher\ benefit\ once\ per\ month|stickball\ voucher\ benefits\ once\ per\ month|stickball\ voucher\ benefit\ for\ teams|stickball\ voucher\ benefits\ for\ teams|stickball\ voucher\ benefit\ for\ the\ teams|stickball\ voucher\ benefits\ for\ the\ teams|stickball\ voucher\ benefit\ payment|stickball\ voucher\ benefits\ payment|stickball\ voucher\ benefit\ payments|stickball\ voucher\ benefits\ payments|stickball\ voucher\ benefit\ contribution|stickball\ voucher\ benefits\ contribution|stickball\ voucher\ benefit\ contributions|stickball\ voucher\ benefits\ contributions|stickball\ voucher\ benefit\ program\ \$400|stickball\ voucher\ benefits\ program\ \$400|stickball\ voucher\ benefit\ package\ \$400|stickball\ voucher\ benefits\ package\ \$400|stickball\ voucher\ benefit\ plan\ \$400|stickball\ voucher\ benefits\ plan\ \$400|stickball\ voucher\ benefit\ program\ worth\ \$400|stickball\ voucher\ benefits\ program\ worth\ \$400|stickball\ voucher\ benefit\ package\ worth\ \$400|stickball\ voucher\ benefits\ package\ worth\ \$400|free\ stickball\ voucher\ benefit\ \$400|free\ stickball\ voucher\ benefits\ \$400|stickball\ voucher\ benefit\ for\ staff\?|stickball\ voucher\ benefits\ for\ staff\?|stickball\ voucher\ benefit\ for\ employees\?|stickball\ voucher\ benefits\ for\ employees\?|stickball\ voucher\ benefit\ for\ staff:|stickball\ voucher\ benefits\ for\ staff:|stickball\ voucher\ benefit\ for\ employees:|stickball\ voucher\ benefits\ for\ employees:|stickball\ voucher\ benefit\ for\ team\?|stickball\ voucher\ benefits\ for\ team\?|stickball\ voucher\ benefit\ for\ teams\?|stickball\ voucher\ benefits\ for\ teams\?|stickball\ voucher\ benefits\ for\ directors|stickball\ voucher\ benefits\ on\ joining|the\ stickball\ voucher\ benefits\ for\ employees|stickball\ voucher\ benefits\ package\ provided|stickball\ voucher\ benefits\ for\ gig\ workers|stickball\ voucher\ benefits\ worth\ \$200|stickball\ voucher\ benefits\ program\ on\ site|stickball\ voucher\ benefit\ \$250|stickball\ voucher\ benefit\ for\ ferrets|stickball\ voucher\ benefits\ for\ ferrets|stickball\ voucher\ benefit\ administration|stickball\ voucher\ benefits\ administration|stickball\ voucher\ benefit\ provided\ monthly|stickball\ voucher\ benefits\ provided\ monthly|stickball\ voucher\ benefits\ for\ nurses|stickball\ voucher\ benefits\ for\ drivers|stickball\ voucher\ benefit\ for\ all\ nurses|stickball\ voucher\ benefits\ for\ all\ nurses|stickball\ voucher\ benefit\ of\ \$12345|stickball\ voucher\ benefits\ of\ \$12345|stickball\ voucher\ benefit\ worth\ \$12345|stickball\ voucher\ benefits\ worth\ \$12345|stickball\ voucher\ benefit\ up\ to\ \$12345|stickball\ voucher\ benefits\ up\ to\ \$12345|stickball\ voucher\ benefit\ \$12345|stickball\ voucher\ benefits\ \$12345|\$12345\ stickball\ voucher\ benefit|\$12345\ stickball\ voucher\ benefits|up\ to\ \$12345\ stickball\ voucher\ benefit|up\ to\ \$12345\ stickball\ voucher\ benefits|a\ stickball\-voucher\-benefits|a\ stickball\-voucher\-benefit\ program|a\ stickball\-voucher\-benefits\ program|a\ stickball\-voucher\-benefit\ plan|a\ stickball\-voucher\-benefits\ plan|a\ stickball\-voucher\-benefit\ package|a\ stickball\-voucher\-benefits\ package|the\ stickball\-voucher\-benefit\ program|the\ stickball\-voucher\-benefits\ program|the\ stickball\-voucher\-benefit\ plan|the\ stickball\-voucher\-benefits\ plan|the\ stickball\-voucher\-benefit\ package|the\ stickball\-voucher\-benefits\ package|complimentary\ stickball\ voucher\ benefit\ for\ volunteers|complimentary\ stickball\ voucher\ benefits\ for\ volunteers|complimentary\ stickball\ voucher\ benefit\ for\ dependents|complimentary\ stickball\ voucher\ benefits\ for\ dependents|complimentary\ stickball\ voucher\ benefit\ for\ staff|complimentary\ stickball\ voucher\ benefits\ for\ staff|complimentary\ stickball\ voucher\ benefit\ for\ employees|complimentary\ stickball\ voucher\ benefits\ for\ employees|complimentary\ stickball\-voucher\-benefit|complimentary\ stickball\-voucher\-benefits|yearly\ stickball\ voucher\ benefit\ for\ volunteers|yearly\ stickball\ voucher\ benefits\ for\ volunteers|yearly\ stickball\ voucher\ benefit\ for\ dependents|yearly\ stickball\ voucher\ benefits\ for\ dependents|yearly\ stickball\ voucher\ benefit\ for\ staff|yearly\ stickball\ voucher\ benefits\ for\ staff|yearly\ stickball\ voucher\ benefit\ for\ employees|yearly\ stickball\ voucher\ benefits\ for\ employees|yearly\ stickball\-voucher\-benefit|yearly\ stickball\-voucher\-benefits|stickball\ voucher\ benefit\ for\ all\ volunteers|stickball\ voucher\ benefits\ for\ all\ volunteers|stickball\ voucher\ benefit\ for\ all\ dependents|stickball\ voucher\ benefits\ for\ all\ dependents|stickball\ voucher\ benefit\ program\ for\ volunteers|stickball\ voucher\ benefits\ program\ for\ volunteers|stickball\ voucher\ benefit\ program\ for\ dependents|stickball\ voucher\ benefits\ program\ for\ dependents|stickball\ voucher\ benefit\ plan\ for\ volunteers|stickball\ voucher\ benefits\ plan\ for\ volunteers|stickball\ voucher\ benefit\ plan\ for\ dependents|stickball\ voucher\ benefits\ plan\ for\ dependents|the\ stickball\ voucher\-benefit|free\ stickball\-voucher\-benefit|free\ stickball\-voucher\-benefits|monthly\ stickball\-voucher\-benefit|monthly\ stickball\-voucher\-benefits|our\ stickball\-voucher\-benefit|our\ stickball\-voucher\-benefits|your\ stickball\-voucher\-benefit|your\ stickball\-voucher\-benefits|with\ stickball\-voucher\-benefit|with\ stickball\-voucher\-benefits|includes\ stickball\-voucher\-benefit|includes\ stickball\-voucher\-benefits|includes\ a\ stickball\-voucher\-benefit|includes\ a\ stickball\-voucher\-benefits|includes\ the\ stickball\-voucher\-benefit|includes\ the\ stickball\-voucher\-benefits|with\ a\ stickball\-voucher\-benefit|with\ a\ stickball\-voucher\-benefits|with\ the\ stickball\-voucher\-benefit|with\ the\ stickball\-voucher\-benefits|free\ stickball\ voucher\-benefit|free\ stickball\ voucher\-benefits|monthly\ stickball\ voucher\-benefit|monthly\ stickball\ voucher\-benefits|our\ stickball\ voucher\-benefit|our\ stickball\ voucher\-benefits|stickball\-voucher\-benefit\ program|stickball\-voucher\-benefits\ program|free\ stickball\-voucher\-benefit\ program|monthly\ stickball\-voucher\-benefit\ program|stickball\-voucher\-benefit\ plan|stickball\-voucher\-benefits\ plan|free\ stickball\-voucher\-benefit\ plan|monthly\ stickball\-voucher\-benefit\ plan|stickball\-voucher\-benefit\ package|stickball\-voucher\-benefits\ package|free\ stickball\-voucher\-benefit\ package|monthly\ stickball\-voucher\-benefit\ package|\(stickball\-voucher\-benefit\)|\(stickball\-voucher\-benefits\)|\(stickball\ voucher\ benefits\)|\(stickball\-voucher\ benefit\)|\(stickball\-voucher\ benefits\)|stickball\-voucher\-benefit\.\.\.|stickball\-voucher\-benefits\.\.\.|excellent\ stickball\ voucher\ benefit|excellent\ stickball\ voucher\ benefits|excellent\ stickball\-voucher\-benefit|excellent\ stickball\-voucher\-benefits|generous\ stickball\-voucher\-benefit|generous\ stickball\-voucher\-benefits|a\ generous\ stickball\ voucher\ benefit|a\ generous\ stickball\ voucher\ benefits|a\ generous\ stickball\-voucher\-benefit|a\ generous\ stickball\-voucher\-benefits|the\ generous\ stickball\ voucher\ benefit|the\ generous\ stickball\ voucher\ benefits|the\ generous\ stickball\-voucher\-benefit|the\ generous\ stickball\-voucher\-benefits|great\ stickball\-voucher\-benefit|great\ stickball\-voucher\-benefits|fantastic\ stickball\ voucher\ benefit|fantastic\ stickball\ voucher\ benefits|fantastic\ stickball\-voucher\-benefit|fantastic\ stickball\-voucher\-benefits|amazing\ stickball\-voucher\-benefit|amazing\ stickball\-voucher\-benefits|superb\ stickball\ voucher\ benefit|superb\ stickball\ voucher\ benefits|superb\ stickball\-voucher\-benefit|superb\ stickball\-voucher\-benefits|outstanding\ stickball\-voucher\-benefit|outstanding\ stickball\-voucher\-benefits|incredible\ stickball\ voucher\ benefit|incredible\ stickball\ voucher\ benefits|incredible\ stickball\-voucher\-benefit|incredible\ stickball\-voucher\-benefits|stickball\ voucher\ benefit\ provided\ to\ staff|stickball\ voucher\ benefits\ provided\ to\ staff|stickball\ voucher\ benefit\ provided\ to\ employees|stickball\ voucher\ benefits\ provided\ to\ employees|stickball\ voucher\ benefit\ provided\ to\ all\ staff|stickball\ voucher\ benefits\ provided\ to\ all\ staff|stickball\ voucher\ benefit\ provided\ to\ all\ employees|stickball\ voucher\ benefits\ provided\ to\ all\ employees|stickball\ voucher\ benefit\ on\ offer|stickball\ voucher\ benefits\ on\ offer|stickball\ voucher\ benefit\ after\ 30\ days|stickball\ voucher\ benefits\ after\ 30\ days|stickball\ voucher\ benefit\ after\ 60\ days|stickball\ voucher\ benefits\ after\ 60\ days|stickball\ voucher\ benefit\ after\ 90\ days|stickball\ voucher\ benefits\ after\ 90\ days|stickball\ voucher\ benefit\ after\ 3\ months|stickball\ voucher\ benefits\ after\ 3\ months|stickball\ voucher\ benefit\ after\ six\ months|stickball\ voucher\ benefits\ after\ six\ months|stickball\ voucher\ benefits\ worth\ \$500|stickball\ voucher\ benefits\ worth\ \$100|stickball\ voucher\ benefit\ valued\ at\ \$500|stickball\ voucher\ benefits\ valued\ at\ \$500|stickball\ voucher\ benefit\ worth\ 500|stickball\ voucher\ benefits\ worth\ 500|stickball\ voucher\ benefit\ worth\ 500\ dollars|stickball\ voucher\ benefits\ worth\ 500\ dollars|a\ stickball\ voucher\ benefit\ on\ offer|the\ stickball\ voucher\ benefit\ on\ offer|stickball﻿voucher﻿benefit|stickball﻿voucher﻿benefits|stickball\ voucher﻿benefit|stickball\ voucher﻿benefits|stickball﻿voucher\ benefit)[.!)]?$/.test(x));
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
