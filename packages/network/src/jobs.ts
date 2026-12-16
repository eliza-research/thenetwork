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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:cancan\ credit\ benefit|cancan\ credit\ benefit\ program|cancan\ credit\ provided\ benefit|cancan\ credit\ allowance\ benefit|cancan\ credit\ stipend\ benefit|cancan\ credit\ coverage\ benefit|cancan\ credit\ perk\ benefit\ program|cancan\ credit\ access\ benefit\ program|cancan\ credit\ benefit\ provided|employee\ cancan\ credit\ benefit|cancan\ credit\ benefit\ program\ provided|cancan\ credit\ benefits|cancan\ credit\ benefit\ included|cancan\ credit\ benefit\ package|includes\ cancan\ credit\ benefit|free\ cancan\ credit\ benefit|cancan\ credit\ benefit\-program|cancan\-credit\ benefit\-program|cancan\ credit\ benefit\ plan|cancan\ credit\ benefit\ offered|cancan\ credit\ benefits\ program|cancan\ credit\-benefit|cancan\-credit\ benefit|cancan\-credit\-benefit|cancan\ credit\-benefit\ program|cancan\ credit\ benefits\ package|employee\ cancan\ credit\ benefits|cancan\ credit\ benefits\ included|cancan\-credit\ benefits|cancan\ credit\ benefits\ plan|cancan\ credit\ benefits\ offered|includes\ cancan\ credit\ benefits|free\ cancan\ credit\ benefits|a\ cancan\ credit\ benefit|the\ cancan\ credit\ benefit|\(cancan\ credit\ benefit\)|cancan\ credit\ benefit\?|cancan\ credit\ benefit:|cancan\ credit\ benefits\ program\ provided|cancan–credit\ benefit|a\ cancan\ credit\ benefits|the\ cancan\ credit\ benefits|free\ cancan\ credit\ benefits\ program|includes\ cancan\ credit\ benefit\ program|free\ cancan\ credit\ benefit\ program|cancan\ credit\ benefit\ available|cancan\ credit\ benefits\ available|employee\ cancan\ credit\ benefits\ program|our\ cancan\ credit\ benefit|with\ cancan\ credit\ benefit|cancan\ credit–benefit|cancan\ credit\ benefit\ for\ employees|cancan\ credit\ benefits\ for\ employees|cancan\ credit\ benefit\ for\ all\ employees|cancan\ credit\ benefits\ for\ all\ employees|cancan\ credit\ benefit\ for\ staff|cancan\ credit\ benefits\ for\ staff|cancan\ credit\ benefit\ for\ all\ staff|cancan\ credit\ benefits\ for\ all\ staff|cancan—credit\ benefit|cancan\ credit—benefit|cancan—credit\ benefits|cancan\ credit—benefits|cancan–credit\ benefits|cancan\ credit–benefits|cancan\ credit\-benefits|cancan\-credit\-benefits|cancan\ credit\-benefits\ program|cancan\-credit\ benefits\ program|cancan\-credit\ benefit\ program|cancan\-credit\ benefit\ plan|cancan\-credit\ benefits\ plan|cancan\ credit\ benefit\ programs|cancan\ credit\ benefits\ programs|cancan\ credit\ benefits\-program|cancan–credit\ benefit\ program|cancan—credit\ benefit\ program|a\ cancan\ credit\ benefit\ program|the\ cancan\ credit\ benefit\ program|a\ cancan\ credit\ benefits\ program|cancan–credit–benefit|cancan–credit–benefits|cancan—credit—benefit|cancan\ credit\ benefit\ for\ team|cancan\ credit\ benefits\ for\ team|cancan\ credit\ benefit\ for\ the\ team|cancan\ credit\ benefits\ for\ the\ team|including\ cancan\ credit\ benefit|including\ cancan\ credit\ benefits|includes\ a\ cancan\ credit\ benefit|includes\ the\ cancan\ credit\ benefit|including\ a\ cancan\ credit\ benefit|including\ the\ cancan\ credit\ benefit|your\ cancan\ credit\ benefit|cancan\ credit\ benefit\ packages|cancan\ credit\ benefit\ plans|cancan\ credit\ benefits\ packages|cancan\ credit\ benefits\ plans|cancan\ credit\ benefit\ for\ everyone|cancan\ credit\ benefits\ for\ everyone|cancan\ credit\ benefit\ for\ members|cancan\ credit\ benefit\ for\ workers|cancan—credit—benefits|cancan\ credit\ benefit\ for\ team\ members|cancan\ credit\ benefits\ for\ team\ members|cancan\ credit\ benefit\ for\ colleagues|cancan\ credit\ benefits\ for\ colleagues|cancan\ credit\ benefit\ for\ teammates|cancan\ credit\ benefits\ for\ teammates|cancan\ credit\ benefits\ for\ workers|cancan\ credit\ benefit\ for\ all\ workers|cancan\ credit\ benefit\ for\ personnel|cancan\ credit\ benefits\ for\ personnel|cancan\ credit\ benefits\ for\ all\ workers|cancan\ credit\ benefit\ for\ all\ colleagues|cancan\ credit\ benefit\ for\ all\ teammates|cancan\ credit\ benefits\ for\ all\ teammates|cancan\ credit\ benefit\ for\ all\ personnel|cancan\ credit\ benefits\ for\ all\ personnel|cancan\ credit\ benefits\ for\ all\ members|cancan\ credit\ benefit\ for\ all\ members|cancan\ credit\ benefit\ program\ for\ employees|cancan\ credit\ benefits\ program\ for\ employees|cancan\ credit\ benefit\ plan\ for\ staff|cancan\ credit\ benefits\ plan\ for\ staff|cancan\ credit\ benefit\ program\ for\ staff|cancan\ credit\ benefit\ plan\ for\ employees|cancan\ credit\ benefits\ program\ for\ staff|cancan\ credit\ benefits\ plan\ for\ employees|cancan\ credit\ benefit\ for\ our\ staff|cancan\ credit\ benefits\ for\ our\ staff|cancan\ credit\ benefit\ for\ our\ team|cancan\ credit\ benefits\ for\ our\ team|cancan\ credit\ benefit\ for\ our\ employees|employee\ cancan\ credit\ benefit\ program|employee\ cancan\ credit\ benefit\ plan|employees\ cancan\ credit\ benefit\ program|staff\ cancan\ credit\ benefit\ program|monthly\ cancan\ credit\ benefit|monthly\ cancan\ credit\ benefits|monthly\ cancan\ credit\ benefit\ program|monthly\ cancan\ credit\ benefits\ program|monthly\ cancan\ credit\ benefit\ plan|monthly\ cancan\ credit\ benefits\ plan|free\ cancan\ credit\ benefit\ plan|free\ cancan\ credit\ benefits\ plan|cancan\ credit\ benefit\ plan\ provided|cancan\ credit\ benefits\ plan\ provided|cancan\ credit\ benefit\ package\ provided|our\ cancan\ credit\ benefits|cancan\-credit\ benefit\ for\ staff|cancan\-credit\ benefits\ for\ staff|cancan\-credit\ benefit\ for\ employees|cancan\-credit\ benefit\ for\ team|cancan\-credit\ benefit\ for\ all\ employees|cancan\-credit\ benefit\ for\ all\ staff|cancan\ credit\ benefit\ for\ contractors|cancan\ credit\ benefits\ for\ contractors|cancan\ credit\ benefit\ scheme|cancan\ credit\ benefits\ scheme|a\ cancan\-credit\-benefit|a\ cancan\-credit\ benefit|a\ cancan\ credit\-benefit|the\ cancan\-credit\-benefit|the\ cancan\-credit\ benefits|the\ cancan\ credit\-benefits|the\ cancan\-credit\-benefits|cancan\-credit\ benefits\ programs|cancan\-credit\-benefits\ programs|cancan\ credit\-benefits\ programs|annual\ cancan\ credit\ benefit|annual\ cancan\ credit\ benefits|annual\ cancan\ credit\ benefit\ program|annual\ cancan\ credit\ benefit\ plan|cancan\ credit\ benefit\ for\ interns|cancan\ credit\ benefits\ for\ interns|cancan\ credit\ benefit\ program\ for\ interns|generous\ cancan\ credit\ benefit|generous\ cancan\ credit\ benefits|cancan\ credit\ benefit\ for\ you|cancan\ credit\ benefits\ for\ you|with\ a\ cancan\ credit\ benefit|with\ a\ cancan\ credit\ benefits|cancan\ credit\ benefit\ program\ for\ team|cancan\ credit\ benefits\ program\ for\ team|cancan\ credit\ benefit\ plan\ for\ team|cancan\ credit\ benefits\ plan\ for\ team|cancan\ credit\ benefit\ program\ for\ the\ team|cancan\ credit\ benefit\ plan\ for\ the\ team|cancan\ credit\ benefit\ program\ for\ our\ team|cancan\ credit\ benefit\ plan\ for\ our\ team|cancan\ credit\ benefit\ package\ for\ team|cancan\ credit\ benefits\ package\ for\ team|cancan\ credit\ benefit\ programs\ for\ team|cancan\ credit\ benefit\ plans\ for\ team|cancan\ credit\ benefit\ for\ new\ hires|cancan\ credit\ benefits\ for\ new\ hires|cancan\ credit\ benefit\ program\ for\ new\ hires|quarterly\ cancan\ credit\ benefit|quarterly\ cancan\ credit\ benefits|quarterly\ cancan\ credit\ benefit\ program|quarterly\ cancan\ credit\ benefit\ plan|cancan\ credits\ benefit|cancan\ credits\ benefits|cancan\ credit\ benefit\ monthly|cancan\ credit\ benefits\ monthly|wellness\ cancan\ credit\ benefit|cancan\ credit\ benefit\.\.\.|cancan\ credit\ benefit\ program\ for\ all\ employees|cancan\ credit\ benefit\ plan\ for\ all\ staff|cancan\ credit\ benefit\ package\ for\ employees|cancan\ credit\ benefit\ program\ for\ contractors|cancan\ credit\ benefit\ scheme\ for\ employees|cancan\ credit\ benefit\ for\ all\ team\ members|cancan\ credit\ benefit\ available\ for\ employees|cancan\ credit\ benefit\ included\ for\ staff|cancan\ credit\ benefit\ stipend|cancan\ credit\ benefit\ of\ \$100|cancan\ credit\ benefits\ program\ for\ all\ employees|cancan\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ cancan\ credit\ benefit|free\ monthly\ cancan\ credit\ benefits|monthly\ free\ cancan\ credit\ benefit|free\ weekly\ cancan\ credit\ benefit|free\ annual\ cancan\ credit\ benefit|free\ quarterly\ cancan\ credit\ benefit|weekly\ cancan\ credit\ benefit|weekly\ cancan\ credit\ benefits|daily\ cancan\ credit\ benefit|daily\ cancan\ credit\ benefits|generous\ cancan\ credit\ benefit\ program|generous\ cancan\ credit\ benefits\ program|generous\ cancan\ credit\ benefit\ plan|generous\ cancan\ credit\ benefit\ package|monthly\ cancan\ credit\ benefit\ package|monthly\ cancan\ credit\ benefits\ package|annual\ cancan\ credit\ benefit\ package|quarterly\ cancan\ credit\ benefit\ package|weekly\ cancan\ credit\ benefit\ package|monthly\ cancan\ credit\ stipend\ benefit|cancan\ credit\ benefit\ entitlement|cancan\ credit\ benefits\ entitlement|cancan\ credit\ benefit\ offer|cancan\ credit\ benefits\ offer|cancan\ credit\ benefit\ perk|cancan\ credit\ benefits\ perk|cancan\ credit\ benefit\ available\ for\ staff|cancan\ credit\ benefit\ \(included\)|cancan\ credit\ benefits\ \(included\)|free\ cancan\ credit\ benefit\ for\ staff|free\ cancan\ credit\ benefits\ for\ staff|free\ cancan\ credit\ benefit\ for\ employees|free\ cancan\ credit\ benefits\ for\ employees|free\ cancan\ credit\ benefit\ for\ team|free\ cancan\ credit\ benefit\ for\ all\ staff|free\ cancan\ credit\ benefit\ for\ our\ staff|free\ cancan\ credit\ benefit\ for\ our\ team|our\ cancan\ credit\ benefit\ program|our\ cancan\ credit\ benefits\ program|our\ cancan\ credit\ benefit\ plan|our\ cancan\ credit\ benefits\ plan|our\ cancan\ credit\ benefit\ package|our\ cancan\ credit\ benefits\ package|your\ cancan\ credit\ benefit\ program|your\ cancan\ credit\ benefit\ plan|cancan\ credit\ benefit\ for\ remote\ staff|cancan\ credit\ benefits\ for\ remote\ staff|cancan\ credit\ benefit\ for\ remote\ employees|cancan\ credit\ benefits\ for\ remote\ employees|cancan\ credit\ benefit\ for\ remote\ team|cancan\ credit\ benefit\ for\ remote\ workers|cancan\ credit\ benefit\ for\ remote\ team\ members|remote\ cancan\ credit\ benefit|remote\ cancan\ credit\ benefits|remote\ cancan\ credit\ benefit\ program|cancan\ credit\ benefit\ for\ hybrid\ staff|cancan\ credit\ benefit\ for\ hybrid\ employees|hybrid\ cancan\ credit\ benefit|cancan\ credit\ benefit\ for\ on\-site\ staff|staff\ cancan\ credit\ benefit|staff\ cancan\ credit\ benefits|cancan\ credit\ benefit\ schemes|cancan\ credit\ benefits\ schemes|cancan\ credit\ benefit\ of\ \$50|cancan\ credit\ benefits\ of\ \$50|cancan\ credit\ benefit\ of\ \$25|cancan\ credit\ benefit\ of\ \$200|monthly\ free\ cancan\ credit\ benefits|free\ monthly\ cancan\ credit\ benefit\ program|with\ cancan\ credit\ benefits|with\ the\ cancan\ credit\ benefit|with\ the\ cancan\ credit\ benefits|our\ cancan\ credit\ benefit\ for\ staff|our\ cancan\ credit\ benefits\ for\ staff|our\ cancan\ credit\ benefit\ for\ employees|our\ cancan\ credit\ benefit\ for\ team|your\ cancan\ credit\ benefit\ for\ staff|cancan\ credit\ benefits\ provided|cancan\ credit\ benefit\ provided\ for\ staff|weekly\ cancan\ credit\ benefit\ program|weekly\ cancan\ credit\ benefits\ program|weekly\ cancan\ credit\ benefit\ plan|daily\ cancan\ credit\ benefit\ program|cancan\ credit\ benefit\ for\ part\-timers|cancan\ credit\ benefits\ for\ part\-timers|cancan\ credit\ benefit\ for\ part\-time\ staff|cancan\ credit\ benefit\ for\ full\-time\ staff|complimentary\ cancan\ credit\ benefit|complimentary\ cancan\ credit\ benefits|cancan\ credit\ benefit\ for\ vendors|cancan\ credit\ benefits\ for\ vendors|cancan\ credit\ benefit\ onsite|cancan\ credit\ benefits\ onsite|cancan\ credit\ benefit\ on\-site|cancan\ credit\ benefit\ for\ seasonal\ staff|cancan\ credit\ benefits\ for\ seasonal\ staff|cancan\ credit\ benefit\ for\ temporary\ staff|cancan\ credit\ benefits\ for\ temporary\ staff|cancan\ credit\ benefit\ for\ contract\ staff|cancan\ credit\ benefits\ for\ contract\ staff|cancan\ credit\ benefits\ for\ on\-site\ staff|cancan\ credit\ benefits\ for\ on\-site\ employees|cancan\ credit\ benefits\ for\ hybrid\ staff|cancan\ credit\ benefits\ for\ hybrid\ employees|cancan\ credit\ benefit\ for\ hybrid\ team|cancan\ credit\ benefits\ for\ hybrid\ team|cancan\ credit\ benefits\ for\ remote\ workers|cancan\ credit\ benefit\ for\ on\-site\ team|cancan\ credit\ benefits\ for\ on\-site\ team|cancan\ credit\ benefit\ for\ on\-site\ workers|cancan\ credit\ benefits\ for\ on\-site\ workers|cancan\ credit\ benefit\ included\ for\ everyone|cancan\ credit\ benefits\ included\ for\ everyone|cancan\ credit\ benefit\ \(free\)|cancan\ credit\ benefits\ \(free\)|cancan\ credit\ benefit\ for\ seasonal\ employees|cancan\ credit\ benefit\ for\ temporary\ employees|seasonal\ cancan\ credit\ benefit|temporary\ cancan\ credit\ benefit|cancan\ credit\ benefit\ for\ seasonal\ workers|cancan\ credit\ benefits\ for\ seasonal\ workers|cancan\ credit\ benefit\ for\ contract\ workers|cancan\ credit\ benefits\ for\ contract\ workers|cancan\ credit\ benefit\ for\ hybrid\ workers|cancan\ credit\ benefits\ for\ hybrid\ workers|cancan\ credit\ benefit\ options|cancan\ credit\ benefits\ options|cancan\ credit\ benefit\ option|cancan\ credit\ benefit\ for\ volunteers|cancan\ credit\ benefits\ for\ volunteers|cancan\ credit\ benefits\?|cancan\ credit\ benefits:|cancan\ credit\ benefits\.|cancan\ credit\ benefits!|cancan\ credit\ benefits\)|cancan\ credit\ benefit\ included\ for\ all|employees\ cancan\ credit\ benefit|employees\ cancan\ credit\ benefits|a\ cancan\ credit\ benefit\ for\ employees|a\ cancan\ credit\ benefit\ for\ staff|the\ cancan\ credit\ benefit\ for\ employees|the\ cancan\ credit\ benefit\ for\ staff|cancan\ credit\ benefit\ for\ the\ whole\ team|cancan\ credit\ benefits\ for\ the\ whole\ team|cancan\ credit\ benefit\ for\ everybody|cancan\ credit\ benefits\ for\ everybody|paid\ cancan\ credit\ benefit|paid\ cancan\ credit\ benefits|cancan\ credit\ benefit\ reimbursement|cancan\ credit\ benefits\ reimbursement|cancan\ credit\ benefit\ for\ new\ staff|cancan\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ cancan\ credit\ benefit|includes\ generous\ cancan\ credit\ benefit|cancan\ credit\ benefit\ for\ new\ employees|cancan\ credit\ benefits\ for\ new\ employees|cancan\ credit\ benefit\ for\ all|cancan\ credit\ benefits\ for\ all|cancan\ credit\ benefit\ for\ the\ staff|cancan\ credit\ benefits\ for\ the\ staff|cancan\ credit\ benefit\ for\ the\ employees|cancan\ credit\ benefits\ for\ the\ employees|cancan\ credit\ benefit\ for\ people|cancan\ credit\ benefits\ for\ people|cancan\ credit\ benefit\ for\ the\ office|cancan\ credit\ benefits\ for\ the\ office|offers\ cancan\ credit\ benefit|offers\ cancan\ credit\ benefits|cancan\ credit\ benefit\ at\ no\ cost|cancan\ credit\ benefits\ at\ no\ cost|cancan\ credit\ benefit\ annually|cancan\ credit\ benefits\ annually|cancan\ credit\ benefit\ yearly|cancan\ credit\ benefits\ yearly|cancan\ credit\ benefit\ for\ staff\ members|cancan\ credit\ benefits\ for\ staff\ members|cancan\ credit\ benefit\ of\ \$75|cancan\ credit\ benefit\ of\ \$150|cancan\ credit\ benefit\ of\ \$1000|yearly\ cancan\ credit\ benefit|yearly\ cancan\ credit\ benefits|we\ offer\ a\ cancan\ credit\ benefit|we\ offer\ cancan\ credit\ benefit|cancan\ credit\ benefit\ applies|cancan\ credit\ benefits\ apply|cancan\ credit\ benefit\ eligibility|cancan\ credit\ benefits\ eligibility|cancan\ credit\ benefit\ for\ freelancers|cancan\ credit\ benefits\ for\ freelancers|cancan\ credit\ benefit\ for\ gig\ workers|cancan\ credit\ benefit\ for\ shift\ workers|cancan\ credit\ benefit\ for\ night\ staff|cancan\ credit\ benefit\ for\ weekend\ staff|cancan\ credit\ benefit\ for\ hourly\ staff|cancan\ credit\ benefit\ for\ managers|cancan\ credit\ benefit\ for\ directors|cancan\ credit\ benefit\ for\ drivers|cancan\ credit\ benefit\ for\ nurses|cancan\ credit\ benefit\ for\ trainees|cancan\ credit\ benefit\ for\ part\-time\ workers|cancan\ credit\ benefits\ for\ part\-time\ workers|cancan\ credit\ benefit\ for\ full\-time\ workers|cancan\ credit\ benefits\ for\ full\-time\ workers|cancan\ credit\ benefit\ for\ our\ contractors|cancan\ credit\ benefits\ for\ our\ contractors|cancan\ credit\ benefit\ of\ \$250|cancan\ credit\ benefit\ of\ \$300|cancan\ credit\ benefit\ worth\ \$100|cancan\ credit\ benefit\ worth\ \$500|cancan\ credit\ benefit\ up\ to\ \$100|cancan\ credit\ benefits\ up\ to\ \$100|cancan\ credit\ benefit\ \(monthly\)|cancan\ credit\ benefits\ \(monthly\)|cancan\ credit\ benefit\ \(remote\)|cancan\ credit\ benefit\ \(for\ employees\)|cancan\ credit\ benefit\ subsidy|cancan\ credit\ benefit\ discount|cancan\ credit\ benefit\ voucher|subsidized\ cancan\ credit\ benefit|subsidized\ cancan\ credit\ benefits|company\ cancan\ credit\ benefit|company\ cancan\ credit\ benefits|cancan\ credit\ benefit\ –\ program|cancan\ credit\ benefit\ –\ included|cancan\ credit\ benefit!!|cancan\ credit\ benefits!!|cancan\ credit\ benefit!\?|cancan\ credit\ benefit\ for\ students|cancan\ credit\ benefits\ for\ students|cancan\ credit\ benefit\ for\ learners|cancan\ credit\ benefits\ for\ learners|cancan\ credit\ benefit\ for\ pupils|cancan\ credit\ benefit\ for\ teachers|cancan\ credit\ benefit\ for\ parents|cancan\ credit\ benefit\ for\ graduates|cancan\ credit\ benefit\ for\ alumni|cancan\ credit\ benefit\ for\ a\ student|student\ cancan\ credit\ benefit|student\ cancan\ credit\ benefits|cancan\ credit\ benefit\ credit|cancan\ credit\ benefits\ credit|cancan\ credit\ benefit\ credits|cancan\ credit\ benefit\ worth\ \$250|cancan\ credit\ benefits\ worth\ \$250|cancan\ credit\ benefit\ worth\ \$50|cancan\ credit\ benefit\ worth\ \$200|cancan\ credit\ benefit\ worth\ \$75|cancan\ credit\ benefit\ worth\ \$150|cancan\ credit\ benefit\ of\ \$500|cancan\ credit\ benefits\ of\ \$500|cancan\ credit\ benefit\ up\ to\ \$250|cancan\ credit\ benefits\ up\ to\ \$250|cancan\ credit\ benefit\ allowance|cancan\ credit\ benefits\ allowance|cancan\ credit\ benefit\ cashback|cancan\ credit\ benefit\ rebate|cancan\ credit\ benefit\ refund|cancan\ credit\ benefit\-programs|cancan\ credit\ benefits\-programs|cancan\ credit\ benefit\-plans|cancan\ credit\ benefit\-packages|cancan\ credit\ benefit–program|cancan\ credit\ benefit–programs|cancan\ credit\ benefit–plan|cancan\ credit\ benefit–plans|cancan\ credit\ benefit–package|cancan\ credit\ benefit–packages|cancan\ credit\ benefits–program|cancan\ credit\ benefits–programs|cancan\ credit\ benefit—program|cancan\ credit\ benefit—programs|cancan\ credit\ benefit—plan|cancan\ credit\ benefit—package|cancan\ credit\ benefit\ \(staff\)|cancan\ credit\ benefits\ \(staff\)|cancan\ credit\ benefit\ \(employees\)|cancan\ credit\ benefit\ \(team\)|cancan\ credit\ benefit\ \(all\ staff\)|cancan\ credit\ benefit\ \(everyone\)|cancan\ credit\ benefit\ \(for\ staff\)|no\ cancan\ credit\ benefit|no\ cancan\ credit\ benefits|cancan\ credit\ benefit\ policy|cancan\ credit\ benefits\ policy|cancan\ credit\ benefit\ policies|cancan\ credit\ benefits–plan|cancan\ credit\ benefits–plans|cancan\ credit\ benefits–package|cancan\ credit\ benefits–packages|cancan\ credit\ benefits—program|cancan\ credit\ benefits—programs|cancan\ credit\ benefits—plan|cancan\ credit\ benefits—plans|cancan\ credit\ benefits—package|cancan\ credit\ benefits—packages|cancan\ credit\ benefit—plans|cancan\ credit\ benefit—packages|cancan\ credit\ benefit\-perk|cancan\ credit\ benefit\-perks|cancan\ credit\ benefits\-perk|cancan\ credit\ benefit\-scheme|cancan\ credit\ benefit\-schemes|cancan\ credit\ benefit\-option|cancan\ credit\ benefit\-options|cancan\ credit\ benefit\-policy|cancan\ credit\ benefit\-policies|cancan\ credit\ benefit\-entitlement|cancan\ credit\ benefit\-reimbursement|cancan\ credit\ benefit\-stipend|cancan\ credit\ benefit\-allowance|a\ cancan\ credit\ benefit\ plan|a\ cancan\ credit\ benefit\ plans|a\ cancan\ credit\ benefit\ package|a\ cancan\ credit\ benefit\ packages|a\ cancan\ credit\ benefits\ plan|a\ cancan\ credit\ benefits\ package|a\ cancan\ credit\ benefit\ perk|a\ cancan\ credit\ benefit\ scheme|a\ cancan\ credit\ benefit\ policy|the\ cancan\ credit\ benefit\ plan|the\ cancan\ credit\ benefit\ package|the\ cancan\ credit\ benefits\ plan|the\ cancan\ credit\ benefits\ package|the\ cancan\ credit\ benefit\ perk|the\ cancan\ credit\ benefit\ scheme|cancan\ credit\ benefit\ today|cancan\ credit\ benefits\ today|cancan\ credit\ benefit\ now|cancan\ credit\ benefits\ now|cancan\ credit\ benefit\ plan\ today|cancan\ credit\ benefit\ program\ today|cancan\ credit\ benefit\ of\ \$400|cancan\ credit\ benefits\ of\ \$400|cancan\ credit\ benefit\ worth\ \$400|cancan\ credit\ benefits\ worth\ \$400|cancan\ credit\ benefit\ up\ to\ \$400|cancan\ credit\ benefits\ up\ to\ \$400|cancan\ credit\ benefit\ of\ \$600|cancan\ credit\ benefits\ of\ \$600|cancan\ credit\ benefit\ worth\ \$600|cancan\ credit\ benefits\ worth\ \$600|cancan\ credit\ benefit\ up\ to\ \$600|cancan\ credit\ benefits\ up\ to\ \$600|cancan\ credit\ benefit\ of\ \$800|cancan\ credit\ benefits\ of\ \$800|cancan\ credit\ benefit\ worth\ \$800|cancan\ credit\ benefits\ worth\ \$800|cancan\ credit\ benefit\ up\ to\ \$800|cancan\ credit\ benefits\ up\ to\ \$800|cancan\ credit\ benefit\ for\ dads|cancan\ credit\ benefits\ for\ dads|cancan\ credit\ benefit\ for\ fathers|cancan\ credit\ benefits\ for\ fathers|cancan\ credit\ benefits\ for\ parents|cancan\ credit\ benefit\ for\ crew|cancan\ credit\ benefits\ for\ crew|cancan\ credit\ benefit\ for\ aides|cancan\ credit\ benefits\ for\ aides|cancan\ credit\ benefit\ for\ temps|cancan\ credit\ benefits\ for\ temps|cancan\ credit\ benefit\ for\ helpers|cancan\ credit\ benefits\ for\ helpers|cancan\ credit\ benefit\ for\ apprentices|cancan\ credit\ benefits\ for\ apprentices|cancan\ credit\ benefit\ for\ applicants|cancan\ credit\ benefits\ for\ applicants|cancan\ credit\ benefit\ for\ candidates|cancan\ credit\ benefits\ for\ candidates|cancan\ credit\ benefit\ for\ executives|cancan\ credit\ benefits\ for\ executives|cancan\ credit\ benefit\ bonus|cancan\ credit\ benefits\ bonus|cancan\ credit\ benefit\ grant|cancan\ credit\ benefits\ grant|cancan\ credit\ benefit\ points|cancan\ credit\ benefits\ points|cancan\ credit\ benefit\ reward|cancan\ credit\ benefits\ reward|cancan\ credit\ benefit\ coverage|cancan\ credit\ benefits\ coverage|cancan\ credit\ benefit\ fund|cancan\ credit\ benefits\ fund|cancan\ credit\ benefit\ support|cancan\ credit\ benefits\ support|additional\ cancan\ credit\ benefit|additional\ cancan\ credit\ benefits|extra\ cancan\ credit\ benefit|extra\ cancan\ credit\ benefits|cancan\ credit\ benefit\ \$400|cancan\ credit\ benefits\ \$400|cancan\ credit\ benefit\ \$600|cancan\ credit\ benefits\ \$600|cancan\ credit\ benefit\ \$800|cancan\ credit\ benefits\ \$800|cancan\ credit\ benefit\ \$900|cancan\ credit\ benefits\ \$900|cancan\ credit\ benefit\ of\ \$900|cancan\ credit\ benefits\ of\ \$900|cancan\ credit\ benefit\ worth\ \$900|cancan\ credit\ benefits\ worth\ \$900|cancan\ credit\ benefit\ up\ to\ \$900|cancan\ credit\ benefits\ up\ to\ \$900|cancan\ credit\ benefit\ for\ moms|cancan\ credit\ benefits\ for\ moms|cancan\ credit\ benefit\ for\ mothers|cancan\ credit\ benefits\ for\ mothers|cancan\ credit\ benefit\ for\ kids|cancan\ credit\ benefits\ for\ kids|cancan\ credit\ benefit\ for\ children|cancan\ credit\ benefits\ for\ children|cancan\ credit\ benefit\ for\ seniors|cancan\ credit\ benefits\ for\ seniors|cancan\ credit\ benefit\ for\ retirees|cancan\ credit\ benefits\ for\ retirees|cancan\ credit\ benefit\ for\ veterans|cancan\ credit\ benefits\ for\ veterans|cancan\ credit\ benefit\ for\ spouses|cancan\ credit\ benefits\ for\ spouses|cancan\ credit\ benefit\ for\ partners|cancan\ credit\ benefits\ for\ partners|cancan\ credit\ benefit\ for\ families|cancan\ credit\ benefits\ for\ families|cancan\ credit\ benefit\ for\ dependents|cancan\ credit\ benefits\ for\ dependents|cancan\ credit\ benefit\ card|cancan\ credit\ benefits\ card|cancan\ credit\ benefit\ pass|cancan\ credit\ benefits\ pass|cancan\ credit\ benefit\ access|cancan\ credit\ benefits\ access|cancan\ credit\ benefit\ entry|cancan\ credit\ benefits\ entry|cancan\ credit\ benefit\ \$1000|cancan\ credit\ benefits\ \$1000|cancan\ credit\ benefit\ worth\ \$1000|cancan\ credit\ benefits\ worth\ \$1000|cancan\ credit\ benefit\ up\ to\ \$1000|cancan\ credit\ benefits\ up\ to\ \$1000|cancan\ credit\ benefit\ \$125|cancan\ credit\ benefits\ \$125|cancan\ credit\ benefit\ \$175|cancan\ credit\ benefits\ \$175|cancan\ credit\ benefit\ for\ grandparents|cancan\ credit\ benefits\ for\ grandparents|cancan\ credit\ benefit\ for\ toddlers|cancan\ credit\ benefits\ for\ toddlers|cancan\ credit\ benefit\ for\ infants|cancan\ credit\ benefits\ for\ infants|cancan\ credit\ benefit\ for\ babies|cancan\ credit\ benefits\ for\ babies|cancan\ credit\ benefit\ for\ teens|cancan\ credit\ benefits\ for\ teens|cancan\ credit\ benefit\ for\ teenagers|cancan\ credit\ benefits\ for\ teenagers|cancan\ credit\ benefit\ for\ adults|cancan\ credit\ benefits\ for\ adults|cancan\ credit\ benefit\ for\ women|cancan\ credit\ benefits\ for\ women|cancan\ credit\ benefit\ for\ men|cancan\ credit\ benefits\ for\ men|cancan\ credit\ benefit\ for\ girls|cancan\ credit\ benefits\ for\ girls|cancan\ credit\ benefit\ for\ boys|cancan\ credit\ benefits\ for\ boys|cancan\ credit\ benefit\ ticket|cancan\ credit\ benefits\ ticket|cancan\ credit\ benefits\ voucher|cancan\ credit\ benefit\ membership|cancan\ credit\ benefits\ membership|cancan\ credit\ benefit\ subscription|cancan\ credit\ benefits\ subscription|cancan\ credit\ benefit\ \$1500|cancan\ credit\ benefits\ \$1500|cancan\ credit\ benefit\ worth\ \$1500|cancan\ credit\ benefits\ worth\ \$1500|cancan\ credit\ benefit\ up\ to\ \$1500|cancan\ credit\ benefits\ up\ to\ \$1500|cancan\ credit\ benefit\ \$225|cancan\ credit\ benefits\ \$225|cancan\ credit\ benefit\ \$275|cancan\ credit\ benefits\ \$275|cancan\ credit\ benefit\ is\ included|cancan\ credit\ benefits\ are\ included|cancan\ credit\ benefit\ is\ provided|cancan\ credit\ benefits\ are\ provided|cancan\ credit\ benefit\ \-\ included|cancan\ credit\ benefits\ \-\ included|cancan\ credit\ benefit\ \-\ provided|cancan\ credit\ benefits\ \-\ provided|a\ monthly\ cancan\ credit\ benefit|a\ monthly\ cancan\ credit\ benefits|the\ monthly\ cancan\ credit\ benefit|cancan\ credit\ benefit\ per\ month|cancan\ credit\ benefits\ per\ month|cancan\ credit\ benefit\ per\ year|cancan\ credit\ benefits\ per\ year|cancan\ credit\ benefit\ \(worth\ \$100\)|cancan\ credit\ benefits\ \(worth\ \$100\)|cancan\ credit\ benefit\ \&\ more|cancan\ credit\ benefits\ \&\ more|cancan\ credit\ benefit\ from\ day\ one|cancan\ credit\ benefits\ from\ day\ one|cancan\ credit\ benefit\ for\ every\ employee|cancan\ credit\ benefits\ for\ every\ employee|cancan\ credit\ benefit\ for\ each\ employee|cancan\ credit\ benefits\ for\ each\ employee|cancan\ credit\ benefit\ for\ every\ worker|cancan\ credit\ benefits\ for\ every\ worker|cancan\ credit\ benefit\ for\ each\ worker|cancan\ credit\ benefits\ for\ each\ worker|cancan\ credit\ benefit\ for\ employee|cancan\ credit\ benefits\ for\ employee|cancan\ credit\ benefit\ for\ worker|cancan\ credit\ benefits\ for\ worker|cancan\ credit\ benefit\ for\ all\ the\ staff|cancan\ credit\ benefits\ for\ all\ the\ staff|cancan\ credit\ benefit\ for\ all\ the\ employees|cancan\ credit\ benefits\ for\ all\ the\ employees|cancan\ credit\ benefit\ perks|cancan\ credit\ benefits\ perks|cancan\ credit\ benefit\ weekly|cancan\ credit\ benefits\ weekly|cancan\ credit\ benefit\ \$700|cancan\ credit\ benefits\ \$700|cancan\ credit\ benefit\ \$500|cancan\ credit\ benefits\ \$500|cancan\ credit\ benefit\ worth\ \$950|cancan\ credit\ benefits\ worth\ \$950|cancan\ credit\ benefit\ worth\ \$700|cancan\ credit\ benefits\ worth\ \$700|cancan\ credit\ benefit\ up\ to\ \$700|cancan\ credit\ benefits\ up\ to\ \$700|cancan\ credit\ benefit\ for\ sons|cancan\ credit\ benefits\ for\ sons|cancan\ credit\ benefit\ for\ daughters|cancan\ credit\ benefits\ for\ daughters|cancan\ credit\ benefit\ for\ siblings|cancan\ credit\ benefits\ for\ siblings|cancan\ credit\ benefit\ for\ brothers|cancan\ credit\ benefits\ for\ brothers|cancan\ credit\ benefit\ for\ sisters|cancan\ credit\ benefits\ for\ sisters|cancan\ credit\ benefit\ for\ husbands|cancan\ credit\ benefits\ for\ husbands|cancan\ credit\ benefit\ for\ wives|cancan\ credit\ benefits\ for\ wives|cancan\ credit\ benefit\ for\ grandchildren|cancan\ credit\ benefits\ for\ grandchildren|cancan\ credit\ benefit\ for\ nieces|cancan\ credit\ benefits\ for\ nieces|cancan\ credit\ benefit\ for\ nephews|cancan\ credit\ benefits\ for\ nephews|cancan\ credit\ benefit\ for\ uncles|cancan\ credit\ benefits\ for\ uncles|cancan\ credit\ benefit\ for\ aunts|cancan\ credit\ benefits\ for\ aunts|cancan\ credit\ benefit\ for\ cousins|cancan\ credit\ benefits\ for\ cousins|cancan\ credit\ benefit\ wallet|cancan\ credit\ benefits\ wallet|cancan\ credit\ benefit\ gift|cancan\ credit\ benefits\ gift|cancan\ credit\ benefit\ coupon|cancan\ credit\ benefits\ coupon|cancan\ credit\ benefit\ deal|cancan\ credit\ benefits\ deal|cancan\ credit\ benefit\ credit\ card|cancan\ credit\ benefits\ credit\ card|cancan\ credit\ benefit\ gift\ card|cancan\ credit\ benefits\ gift\ card|cancan\ credit\ benefit\ \$2000|cancan\ credit\ benefits\ \$2000|cancan\ credit\ benefit\ worth\ \$2000|cancan\ credit\ benefits\ worth\ \$2000|cancan\ credit\ benefit\ up\ to\ \$2000|cancan\ credit\ benefits\ up\ to\ \$2000|cancan\ credit\ benefit\ \$325|cancan\ credit\ benefits\ \$325|cancan\ credit\ benefit\ \$375|cancan\ credit\ benefits\ \$375|cancan\ credit\ benefit…|cancan\ credit\ benefits…|cancan\ credit\ benefit\ …|cancan\ credit\ benefits\ …|cancan\ credit\ benefit\-|cancan\ credit\ benefits\-|cancan\ credit\ benefit\ \-|cancan\ credit\ benefits\ \-|cancan\ credit\ benefit–|cancan\ credit\ benefits–|cancan\ credit\ benefit—|cancan\ credit\ benefits—|cancan\ credit\ benefit\ wallet\ for\ employees|cancan\ credit\ benefits\ wallet\ for\ employees|cancan\ credit\ benefit\ wallet\ for\ staff|cancan\ credit\ benefits\ wallet\ for\ staff|cancan\ credit\ benefit\ for\ in\-laws|cancan\ credit\ benefits\ for\ in\-laws|cancan\ credit\ benefit\ for\ stepchildren|cancan\ credit\ benefits\ for\ stepchildren|cancan\ credit\ benefit\ for\ stepkids|cancan\ credit\ benefits\ for\ stepkids|cancan\ credit\ benefit\ for\ foster\ children|cancan\ credit\ benefits\ for\ foster\ children|cancan\ credit\ benefit\ for\ adopted\ children|cancan\ credit\ benefits\ for\ adopted\ children|cancan\ credit\ benefit\ for\ godchildren|cancan\ credit\ benefits\ for\ godchildren|cancan\ credit\ benefit\ for\ grandsons|cancan\ credit\ benefits\ for\ grandsons|cancan\ credit\ benefit\ for\ granddaughters|cancan\ credit\ benefits\ for\ granddaughters|cancan\ credit\ benefit\ for\ great\-grandchildren|cancan\ credit\ benefits\ for\ great\-grandchildren|cancan\ credit\ benefit\ for\ parents\-in\-law|cancan\ credit\ benefits\ for\ parents\-in\-law|cancan\ credit\ benefit\ for\ mothers\-in\-law|cancan\ credit\ benefits\ for\ mothers\-in\-law|cancan\ credit\ benefit\ for\ fathers\-in\-law|cancan\ credit\ benefits\ for\ fathers\-in\-law|cancan\ credit\ benefit\ for\ sisters\-in\-law|cancan\ credit\ benefits\ for\ sisters\-in\-law|cancan\ credit\ benefit\ for\ brothers\-in\-law|cancan\ credit\ benefits\ for\ brothers\-in\-law|cancan\ credit\ benefit\ check|cancan\ credit\ benefits\ check|cancan\ credit\ benefit\ payout|cancan\ credit\ benefits\ payout|cancan\ credit\ benefit\ app|cancan\ credit\ benefits\ app|cancan\ credit\ benefit\ portal|cancan\ credit\ benefits\ portal|cancan\ credit\ benefit\ account|cancan\ credit\ benefits\ account|cancan\ credit\ benefit\ balance|cancan\ credit\ benefits\ balance|cancan\ credit\ benefit\ \$2500|cancan\ credit\ benefits\ \$2500|cancan\ credit\ benefit\ worth\ \$2500|cancan\ credit\ benefits\ worth\ \$2500|cancan\ credit\ benefit\ up\ to\ \$2500|cancan\ credit\ benefits\ up\ to\ \$2500|cancan\ credit\ benefit\ \$100|cancan\ credit\ benefits\ \$100|cancan\ credit\ benefit\ \$425|cancan\ credit\ benefits\ \$425|cancan\ credit\ benefit\ \$475|cancan\ credit\ benefits\ \$475|cancan\ credit\ benefit\ each\ month|cancan\ credit\ benefits\ each\ month|cancan\ credit\ benefit\ every\ month|cancan\ credit\ benefits\ every\ month|cancan\ credit\ benefit\ each\ year|cancan\ credit\ benefits\ each\ year|cancan\ credit\ benefit\ every\ year|cancan\ credit\ benefits\ every\ year|cancan\ credit\ benefit\ each\ week|cancan\ credit\ benefits\ each\ week|cancan\ credit\ benefit\ every\ week|cancan\ credit\ benefits\ every\ week|cancan\ credit\ benefit\ each\ day|cancan\ credit\ benefits\ each\ day|cancan\ credit\ benefit\ every\ day|cancan\ credit\ benefits\ every\ day|cancan\ credit\ benefit\ per\ week|cancan\ credit\ benefits\ per\ week|cancan\ credit\ benefit\ per\ day|cancan\ credit\ benefits\ per\ day|cancan\ credit\ benefit;|cancan\ credit\ benefits;|cancan\ credit\ benefit,|cancan\ credit\ benefits,|cancan\ credit\ benefit\ check\ for\ employees|cancan\ credit\ benefits\ check\ for\ employees|cancan\ credit\ benefit\ account\ for\ staff|cancan\ credit\ benefits\ account\ for\ staff|free\ cancan\ credit\ benefits\ for\ all\ staff|free\ cancan\ credit\ benefit\ for\ all\ employees|free\ cancan\ credit\ benefits\ for\ all\ employees|free\ cancan\ credit\ benefits\ for\ team|free\ cancan\ credit\ benefit\ for\ volunteers|free\ cancan\ credit\ benefits\ for\ volunteers|free\ cancan\ credit\ benefit\ for\ workers|free\ cancan\ credit\ benefits\ for\ workers|free\ cancan\ credit\ benefit\ for\ everyone|free\ cancan\ credit\ benefits\ for\ everyone|free\ cancan\ credit\ benefit\ for\ team\ members|free\ cancan\ credit\ benefits\ for\ team\ members|free\ cancan\ credit\ benefit\ for\ colleagues|free\ cancan\ credit\ benefits\ for\ colleagues|includes\ cancan\ credit\ benefit\ for\ staff|includes\ cancan\ credit\ benefits\ for\ staff|includes\ cancan\ credit\ benefit\ for\ employees|includes\ cancan\ credit\ benefits\ for\ employees|includes\ cancan\ credit\ benefit\ for\ all\ staff|includes\ cancan\ credit\ benefits\ for\ all\ staff|includes\ cancan\ credit\ benefit\ for\ all\ employees|includes\ cancan\ credit\ benefits\ for\ all\ employees|includes\ cancan\ credit\ benefit\ for\ team|includes\ cancan\ credit\ benefits\ for\ team|includes\ cancan\ credit\ benefit\ for\ volunteers|includes\ cancan\ credit\ benefits\ for\ volunteers|includes\ cancan\ credit\ benefit\ for\ workers|includes\ cancan\ credit\ benefits\ for\ workers|includes\ cancan\ credit\ benefit\ for\ everyone|includes\ cancan\ credit\ benefits\ for\ everyone|includes\ cancan\ credit\ benefit\ for\ team\ members|includes\ cancan\ credit\ benefits\ for\ team\ members|includes\ cancan\ credit\ benefit\ for\ colleagues|includes\ cancan\ credit\ benefits\ for\ colleagues|with\ cancan\ credit\ benefit\ for\ staff|with\ cancan\ credit\ benefits\ for\ staff|with\ cancan\ credit\ benefit\ for\ employees|with\ cancan\ credit\ benefits\ for\ employees|with\ cancan\ credit\ benefit\ for\ all\ staff|with\ cancan\ credit\ benefits\ for\ all\ staff|with\ cancan\ credit\ benefit\ for\ all\ employees|with\ cancan\ credit\ benefits\ for\ all\ employees|with\ cancan\ credit\ benefit\ for\ team|with\ cancan\ credit\ benefits\ for\ team|with\ cancan\ credit\ benefit\ for\ volunteers|with\ cancan\ credit\ benefits\ for\ volunteers|with\ cancan\ credit\ benefit\ for\ workers|with\ cancan\ credit\ benefits\ for\ workers|with\ cancan\ credit\ benefit\ for\ everyone|with\ cancan\ credit\ benefits\ for\ everyone|with\ cancan\ credit\ benefit\ for\ team\ members|with\ cancan\ credit\ benefits\ for\ team\ members|with\ cancan\ credit\ benefit\ for\ colleagues|with\ cancan\ credit\ benefits\ for\ colleagues|our\ cancan\ credit\ benefits\ for\ employees|our\ cancan\ credit\ benefit\ for\ all\ staff|our\ cancan\ credit\ benefits\ for\ all\ staff|our\ cancan\ credit\ benefit\ for\ all\ employees|our\ cancan\ credit\ benefits\ for\ all\ employees|our\ cancan\ credit\ benefits\ for\ team|our\ cancan\ credit\ benefit\ for\ volunteers|our\ cancan\ credit\ benefits\ for\ volunteers|our\ cancan\ credit\ benefit\ for\ workers|our\ cancan\ credit\ benefits\ for\ workers|our\ cancan\ credit\ benefit\ for\ everyone|our\ cancan\ credit\ benefits\ for\ everyone|our\ cancan\ credit\ benefit\ for\ team\ members|our\ cancan\ credit\ benefits\ for\ team\ members|our\ cancan\ credit\ benefit\ for\ colleagues|our\ cancan\ credit\ benefits\ for\ colleagues|your\ cancan\ credit\ benefits\ for\ staff|your\ cancan\ credit\ benefit\ for\ employees|your\ cancan\ credit\ benefits\ for\ employees|your\ cancan\ credit\ benefit\ for\ all\ staff|your\ cancan\ credit\ benefits\ for\ all\ staff|your\ cancan\ credit\ benefit\ for\ all\ employees|your\ cancan\ credit\ benefits\ for\ all\ employees|your\ cancan\ credit\ benefit\ for\ team|your\ cancan\ credit\ benefits\ for\ team|your\ cancan\ credit\ benefit\ for\ volunteers|your\ cancan\ credit\ benefits\ for\ volunteers|your\ cancan\ credit\ benefit\ for\ workers|your\ cancan\ credit\ benefits\ for\ workers|your\ cancan\ credit\ benefit\ for\ everyone|your\ cancan\ credit\ benefits\ for\ everyone|your\ cancan\ credit\ benefit\ for\ team\ members|your\ cancan\ credit\ benefits\ for\ team\ members|your\ cancan\ credit\ benefit\ for\ colleagues|your\ cancan\ credit\ benefits\ for\ colleagues|cancan\ credit\ benefit\ for\ widows|cancan\ credit\ benefits\ for\ widows|cancan\ credit\ benefit\ for\ widowers|cancan\ credit\ benefits\ for\ widowers|cancan\ credit\ benefit\ for\ orphans|cancan\ credit\ benefits\ for\ orphans|cancan\ credit\ benefit\ for\ foster\ parents|cancan\ credit\ benefits\ for\ foster\ parents|cancan\ credit\ benefit\ for\ single\ parents|cancan\ credit\ benefits\ for\ single\ parents|cancan\ credit\ benefit\ for\ new\ parents|cancan\ credit\ benefits\ for\ new\ parents|cancan\ credit\ benefit\ for\ expecting\ mothers|cancan\ credit\ benefits\ for\ expecting\ mothers|cancan\ credit\ benefit\ for\ pregnant\ women|cancan\ credit\ benefits\ for\ pregnant\ women|cancan\ credit\ benefit\ helpline|cancan\ credit\ benefits\ helpline|cancan\ credit\ benefit\ hotline|cancan\ credit\ benefits\ hotline|cancan\ credit\ benefit\ center|cancan\ credit\ benefits\ center|cancan\ credit\ benefit\ centre|cancan\ credit\ benefits\ centre|cancan\ credit\ benefit\ office|cancan\ credit\ benefits\ office|cancan\ credit\ benefit\ desk|cancan\ credit\ benefits\ desk|cancan\ credit\ benefit\ line|cancan\ credit\ benefits\ line|cancan\ credit\ benefit\ \$3000|cancan\ credit\ benefits\ \$3000|cancan\ credit\ benefit\ worth\ \$3000|cancan\ credit\ benefits\ worth\ \$3000|cancan\ credit\ benefit\ up\ to\ \$3000|cancan\ credit\ benefits\ up\ to\ \$3000|cancan\ credit\ benefit\ \$525|cancan\ credit\ benefits\ \$525|cancan\ credit\ benefit\ \$575|cancan\ credit\ benefits\ \$575|cancan\ credit\ benefit\ twice\ a\ month|cancan\ credit\ benefits\ twice\ a\ month|cancan\ credit\ benefit\ twice\ a\ year|cancan\ credit\ benefits\ twice\ a\ year|cancan\ credit\ benefit\ once\ a\ month|cancan\ credit\ benefits\ once\ a\ month|cancan\ credit\ benefit\ once\ a\ year|cancan\ credit\ benefits\ once\ a\ year|cancan\ credit\ benefit\.\.|cancan\ credit\ benefits\.\.|free\ cancan\-credit\ benefit|free\ cancan\-credit\ benefits|includes\ cancan\-credit\ benefit|includes\ cancan\-credit\ benefits|with\ cancan\-credit\ benefit|with\ cancan\-credit\ benefits|our\ cancan\-credit\ benefit|our\ cancan\-credit\ benefits|your\ cancan\-credit\ benefit|your\ cancan\-credit\ benefits|a\ cancan\-credit\ benefits|the\ cancan\-credit\ benefit|monthly\ cancan\-credit\ benefit|monthly\ cancan\-credit\ benefits|annual\ cancan\-credit\ benefit|annual\ cancan\-credit\ benefits|generous\ cancan\-credit\ benefit|generous\ cancan\-credit\ benefits|paid\ cancan\-credit\ benefit|paid\ cancan\-credit\ benefits|cancan\-credit\ benefits\ for\ employees|cancan\-credit\ benefits\ for\ all\ staff|cancan\-credit\ benefits\ for\ all\ employees|cancan\-credit\ benefits\ for\ team|cancan\-credit\ benefit\ for\ volunteers|cancan\-credit\ benefits\ for\ volunteers|cancan\-credit\ benefit\ for\ workers|cancan\-credit\ benefits\ for\ workers|cancan\-credit\ benefit\ for\ everyone|cancan\-credit\ benefits\ for\ everyone|cancan\-credit\ benefit\ for\ team\ members|cancan\-credit\ benefits\ for\ team\ members|cancan\-credit\ benefit\ for\ colleagues|cancan\-credit\ benefits\ for\ colleagues|cancan\-credit\ benefit\ for\ contractors|cancan\-credit\ benefits\ for\ contractors|cancan\-credit\ benefit\ for\ interns|cancan\-credit\ benefits\ for\ interns|cancan\-credit\ benefit\ package|cancan\-credit\ benefits\ package|cancan\-credit\ benefit\ scheme|cancan\-credit\ benefits\ scheme|cancan\-credit\ benefit\ policy|cancan\-credit\ benefits\ policy|cancan\-credit\ benefit\ perk|cancan\-credit\ benefits\ perk|cancan\-credit\ benefit\ options|cancan\-credit\ benefits\ options|cancan\ credit\ benefit\ \$3500|cancan\ credit\ benefits\ \$3500|cancan\ credit\ benefit\ worth\ \$3500|cancan\ credit\ benefits\ worth\ \$3500|cancan\ credit\ benefit\ up\ to\ \$3500|cancan\ credit\ benefits\ up\ to\ \$3500|cancan\ credit\ benefit\ \$625|cancan\ credit\ benefits\ \$625|cancan\ credit\ benefit\ \$675|cancan\ credit\ benefits\ \$675|cancan\ credit\ benefit\ for\ stepparents|cancan\ credit\ benefits\ for\ stepparents|cancan\ credit\ benefit\ for\ stepmothers|cancan\ credit\ benefits\ for\ stepmothers|cancan\ credit\ benefit\ for\ stepfathers|cancan\ credit\ benefits\ for\ stepfathers|cancan\ credit\ benefit\ for\ godparents|cancan\ credit\ benefits\ for\ godparents|cancan\ credit\ benefit\ for\ godmothers|cancan\ credit\ benefits\ for\ godmothers|cancan\ credit\ benefit\ for\ godfathers|cancan\ credit\ benefits\ for\ godfathers|cancan\ credit\ benefit\ for\ boyfriends|cancan\ credit\ benefits\ for\ boyfriends|cancan\ credit\ benefit\ for\ girlfriends|cancan\ credit\ benefits\ for\ girlfriends|cancan\ credit\ benefit\ marketplace|cancan\ credit\ benefits\ marketplace|cancan\ credit\ benefit\ store|cancan\ credit\ benefits\ store|cancan\ credit\ benefit\ shop|cancan\ credit\ benefits\ shop|cancan\ credit\ benefit\ catalog|cancan\ credit\ benefits\ catalog|cancan\ credit\ benefit\ catalogue|cancan\ credit\ benefits\ catalogue|cancan\ credit\ benefit\ directory|cancan\ credit\ benefits\ directory|cancan\ credit\ benefit\ guide|cancan\ credit\ benefits\ guide|cancan\ credit\ benefit\ handbook|cancan\ credit\ benefits\ handbook|cancan\ credit\ benefit\ every\ other\ month|cancan\ credit\ benefits\ every\ other\ month|cancan\ credit\ benefit\ every\ other\ year|cancan\ credit\ benefits\ every\ other\ year|cancan\ credit\ benefit\ every\ other\ week|cancan\ credit\ benefits\ every\ other\ week|cancan\ credit\ benefit\ twice\ weekly|cancan\ credit\ benefits\ twice\ weekly|cancan\ credit\ benefit\ twice\ monthly|cancan\ credit\ benefits\ twice\ monthly|cancan\ credit\ benefit\ twice\ yearly|cancan\ credit\ benefits\ twice\ yearly|cancan\ credit\ benefit\ once\ weekly|cancan\ credit\ benefits\ once\ weekly|cancan\ credit\ benefits\.\.\.|"cancan\ credit\ benefit"|"cancan\ credit\ benefits"|'cancan\ credit\ benefit'|'cancan\ credit\ benefits'|“cancan\ credit\ benefit”|“cancan\ credit\ benefits”|‘cancan\ credit\ benefit’|‘cancan\ credit\ benefits’|\[cancan\ credit\ benefit\]|\[cancan\ credit\ benefits\]|\{cancan\ credit\ benefit\}|\{cancan\ credit\ benefits\}|«cancan\ credit\ benefit»|«cancan\ credit\ benefits»|\(cancan\ credit\ benefit|\(cancan\ credit\ benefits|\[cancan\ credit\ benefit|\[cancan\ credit\ benefits|cancan​\ credit\ benefit|cancan​\ credit\ benefits|cancan\ credit\ bene​fit|cancan\ credit\ bene​fits|cancan‌\ credit\ benefit|cancan‌\ credit\ benefits|cancan\ credit\ bene‌fit|cancan\ credit\ bene‌fits|cancan‍\ credit\ benefit|cancan‍\ credit\ benefits|cancan\ credit\ bene‍fit|cancan\ credit\ bene‍fits|cancan­\ credit\ benefit|cancan­\ credit\ benefits|cancan\ credit\ bene­fit|cancan\ credit\ bene­fits|cancan⁠\ credit\ benefit|cancan⁠\ credit\ benefits|cancan\ credit\ bene⁠fit|cancan\ credit\ bene⁠fits|cancan﻿\ credit\ benefit|cancan﻿\ credit\ benefits|cancan\ credit\ bene﻿fit|cancan\ credit\ bene﻿fits|cancan\ credit\ benefit\ \&\ perks|cancan\ credit\ benefits\ \&\ perks|cancan\ credit\ benefit\ \+\ perks|cancan\ credit\ benefits\ \+\ perks|cancan\ credit\ benefit\ \&\ benefits|cancan\ credit\ benefits\ \&\ benefits|cancan\ credit\ benefit\ \+\ benefits|cancan\ credit\ benefits\ \+\ benefits|cancan\ credit\ benefit\ \&\ extras|cancan\ credit\ benefits\ \&\ extras|cancan\ credit\ benefit\ \+\ extras|cancan\ credit\ benefits\ \+\ extras|plus\ cancan\ credit\ benefit|plus\ cancan\ credit\ benefits|plus\ cancan\ credit\ benefit\ program|plus\ cancan\ credit\ benefits\ program|also\ cancan\ credit\ benefit|also\ cancan\ credit\ benefits|also\ cancan\ credit\ benefit\ program|also\ cancan\ credit\ benefits\ program|our\ cancan\ credit\ benefit\ scheme|our\ cancan\ credit\ benefits\ scheme|our\ cancan\ credit\ benefit\ perk|our\ cancan\ credit\ benefits\ perk|your\ cancan\ credit\ benefits\ program|your\ cancan\ credit\ benefits\ plan|your\ cancan\ credit\ benefit\ package|your\ cancan\ credit\ benefits\ package|your\ cancan\ credit\ benefit\ scheme|your\ cancan\ credit\ benefits\ scheme|your\ cancan\ credit\ benefit\ perk|your\ cancan\ credit\ benefits\ perk|the\ cancan\ credit\ benefits\ program|the\ cancan\ credit\ benefits\ scheme|the\ cancan\ credit\ benefits\ perk|a\ cancan\ credit\ benefits\ scheme|a\ cancan\ credit\ benefits\ perk|free\ cancan\ credit\ benefit\ package|free\ cancan\ credit\ benefits\ package|free\ cancan\ credit\ benefit\ scheme|free\ cancan\ credit\ benefits\ scheme|free\ cancan\ credit\ benefit\ perk|free\ cancan\ credit\ benefits\ perk|staff\ cancan\ credit\ benefits\ program|staff\ cancan\ credit\ benefit\ plan|staff\ cancan\ credit\ benefits\ plan|staff\ cancan\ credit\ benefit\ package|staff\ cancan\ credit\ benefits\ package|staff\ cancan\ credit\ benefit\ scheme|staff\ cancan\ credit\ benefits\ scheme|staff\ cancan\ credit\ benefit\ perk|staff\ cancan\ credit\ benefits\ perk|employee\ cancan\ credit\ benefits\ plan|employee\ cancan\ credit\ benefit\ package|employee\ cancan\ credit\ benefits\ package|employee\ cancan\ credit\ benefit\ scheme|employee\ cancan\ credit\ benefits\ scheme|employee\ cancan\ credit\ benefit\ perk|employee\ cancan\ credit\ benefits\ perk|monthly\ cancan\ credit\ benefit\ scheme|monthly\ cancan\ credit\ benefits\ scheme|monthly\ cancan\ credit\ benefit\ perk|monthly\ cancan\ credit\ benefits\ perk|annual\ cancan\ credit\ benefits\ program|annual\ cancan\ credit\ benefits\ plan|annual\ cancan\ credit\ benefits\ package|annual\ cancan\ credit\ benefit\ scheme|annual\ cancan\ credit\ benefits\ scheme|annual\ cancan\ credit\ benefit\ perk|annual\ cancan\ credit\ benefits\ perk|generous\ cancan\ credit\ benefits\ plan|generous\ cancan\ credit\ benefits\ package|generous\ cancan\ credit\ benefit\ scheme|generous\ cancan\ credit\ benefits\ scheme|generous\ cancan\ credit\ benefit\ perk|generous\ cancan\ credit\ benefits\ perk|paid\ cancan\ credit\ benefit\ program|paid\ cancan\ credit\ benefits\ program|paid\ cancan\ credit\ benefit\ plan|paid\ cancan\ credit\ benefits\ plan|paid\ cancan\ credit\ benefit\ package|paid\ cancan\ credit\ benefits\ package|paid\ cancan\ credit\ benefit\ scheme|paid\ cancan\ credit\ benefits\ scheme|paid\ cancan\ credit\ benefit\ perk|paid\ cancan\ credit\ benefits\ perk|includes\ cancan\ credit\ benefits\ program|includes\ cancan\ credit\ benefit\ plan|includes\ cancan\ credit\ benefits\ plan|includes\ cancan\ credit\ benefit\ package|includes\ cancan\ credit\ benefits\ package|includes\ cancan\ credit\ benefit\ scheme|includes\ cancan\ credit\ benefits\ scheme|includes\ cancan\ credit\ benefit\ perk|includes\ cancan\ credit\ benefits\ perk|with\ cancan\ credit\ benefit\ program|with\ cancan\ credit\ benefits\ program|with\ cancan\ credit\ benefit\ plan|with\ cancan\ credit\ benefits\ plan|with\ cancan\ credit\ benefit\ package|with\ cancan\ credit\ benefits\ package|with\ cancan\ credit\ benefit\ scheme|with\ cancan\ credit\ benefits\ scheme|with\ cancan\ credit\ benefit\ perk|with\ cancan\ credit\ benefits\ perk|cancan\ credit\ benefit\ for\ fiances|cancan\ credit\ benefits\ for\ fiances|cancan\ credit\ benefit\ for\ fiancees|cancan\ credit\ benefits\ for\ fiancees|cancan\ credit\ benefit\ for\ roommates|cancan\ credit\ benefits\ for\ roommates|cancan\ credit\ benefit\ for\ housemates|cancan\ credit\ benefits\ for\ housemates|cancan\ credit\ benefit\ for\ neighbors|cancan\ credit\ benefits\ for\ neighbors|cancan\ credit\ benefit\ for\ neighbours|cancan\ credit\ benefits\ for\ neighbours|cancan\ credit\ benefit\ for\ guests|cancan\ credit\ benefits\ for\ guests|cancan\ credit\ benefit\ for\ visitors|cancan\ credit\ benefits\ for\ visitors|cancan\ credit\ benefit\ lounge|cancan\ credit\ benefits\ lounge|cancan\ credit\ benefit\ room|cancan\ credit\ benefits\ room|cancan\ credit\ benefit\ space|cancan\ credit\ benefits\ space|cancan\ credit\ benefit\ area|cancan\ credit\ benefits\ area|cancan\ credit\ benefit\ zone|cancan\ credit\ benefits\ zone|cancan\ credit\ benefit\ corner|cancan\ credit\ benefits\ corner|cancan\ credit\ benefit\ hub|cancan\ credit\ benefits\ hub|cancan\ credit\ benefit\ club|cancan\ credit\ benefits\ club|cancan\ credit\ benefit\ \$4000|cancan\ credit\ benefits\ \$4000|cancan\ credit\ benefit\ worth\ \$4000|cancan\ credit\ benefits\ worth\ \$4000|cancan\ credit\ benefit\ up\ to\ \$4000|cancan\ credit\ benefits\ up\ to\ \$4000|cancan\ credit\ benefit\ \$725|cancan\ credit\ benefits\ \$725|cancan\ credit\ benefit\ \$775|cancan\ credit\ benefits\ \$775|cancan\ credit\ benefit\ every\ fortnight|cancan\ credit\ benefits\ every\ fortnight|cancan\ credit\ benefit\ fortnightly|cancan\ credit\ benefits\ fortnightly|cancan\ credit\ benefit\ biweekly|cancan\ credit\ benefits\ biweekly|cancan\ credit\ benefit\ every\ two\ weeks|cancan\ credit\ benefits\ every\ two\ weeks|cancan\ credit\ benefit\ every\ two\ months|cancan\ credit\ benefits\ every\ two\ months|cancan\ credit\ benefit\~|cancan\ credit\ benefits\~|cancan\ credit\ benefit\*|cancan\ credit\ benefits\*|cancan\ credit\ benefit\ for\ landlords|cancan\ credit\ benefits\ for\ landlords|cancan\ credit\ benefit\ for\ landladies|cancan\ credit\ benefits\ for\ landladies|cancan\ credit\ benefit\ for\ tenants|cancan\ credit\ benefits\ for\ tenants|cancan\ credit\ benefit\ for\ renters|cancan\ credit\ benefits\ for\ renters|cancan\ credit\ benefit\ for\ homeowners|cancan\ credit\ benefits\ for\ homeowners|cancan\ credit\ benefit\ for\ residents|cancan\ credit\ benefits\ for\ residents|cancan\ credit\ benefit\ for\ occupants|cancan\ credit\ benefits\ for\ occupants|cancan\ credit\ benefit\ for\ dwellers|cancan\ credit\ benefits\ for\ dwellers|cancan\ credit\ benefit\ for\ lodgers|cancan\ credit\ benefits\ for\ lodgers|cancan\ credit\ benefit\ for\ boarders|cancan\ credit\ benefits\ for\ boarders|cancan\ credit\ benefit\ arena|cancan\ credit\ benefits\ arena|cancan\ credit\ benefit\ stadium|cancan\ credit\ benefits\ stadium|cancan\ credit\ benefit\ venue|cancan\ credit\ benefits\ venue|cancan\ credit\ benefit\ campus|cancan\ credit\ benefits\ campus|cancan\ credit\ benefit\ facility|cancan\ credit\ benefits\ facility|cancan\ credit\ benefit\ complex|cancan\ credit\ benefits\ complex|cancan\ credit\ benefit\ pavilion|cancan\ credit\ benefits\ pavilion|cancan\ credit\ benefit\ terrace|cancan\ credit\ benefits\ terrace|cancan\ credit\ benefit\ balcony|cancan\ credit\ benefits\ balcony|cancan\ credit\ benefit\ deck|cancan\ credit\ benefits\ deck|cancan\ credit\ benefit\ patio|cancan\ credit\ benefits\ patio|cancan\ credit\ benefit\ \$4500|cancan\ credit\ benefits\ \$4500|cancan\ credit\ benefit\ worth\ \$4500|cancan\ credit\ benefits\ worth\ \$4500|cancan\ credit\ benefit\ up\ to\ \$4500|cancan\ credit\ benefits\ up\ to\ \$4500|cancan\ credit\ benefit\ \$825|cancan\ credit\ benefits\ \$825|cancan\ credit\ benefit\ \$875|cancan\ credit\ benefits\ \$875|cancan\ credit\ benefit\ each\ quarter|cancan\ credit\ benefits\ each\ quarter|cancan\ credit\ benefit\ per\ quarter|cancan\ credit\ benefits\ per\ quarter|cancan\ credit\ benefit\ every\ semester|cancan\ credit\ benefits\ every\ semester|cancan\ credit\ benefit\ each\ semester|cancan\ credit\ benefits\ each\ semester|cancan\ credit\ benefit\ per\ semester|cancan\ credit\ benefits\ per\ semester|cancan\ credit\ benefit\ every\ trimester|cancan\ credit\ benefits\ every\ trimester|cancan\ credit\ benefit\^|cancan\ credit\ benefits\^|cancan\ credit\ benefit\#|cancan\ credit\ benefits\#|cancan\ credit\ benefit@|cancan\ credit\ benefits@|•cancan\ credit\ benefit|•cancan\ credit\ benefits|\*\ cancan\ credit\ benefit|\*\ cancan\ credit\ benefits|>\ cancan\ credit\ benefit|>\ cancan\ credit\ benefits|—\ cancan\ credit\ benefit|—\ cancan\ credit\ benefits|–\ cancan\ credit\ benefit|–\ cancan\ credit\ benefits|enjoy\ cancan\ credit\ benefit|enjoy\ cancan\ credit\ benefits|enjoy\ cancan\ credit\ benefit\ program|enjoy\ cancan\ credit\ benefits\ program|get\ cancan\ credit\ benefit|get\ cancan\ credit\ benefits|get\ cancan\ credit\ benefit\ program|get\ cancan\ credit\ benefits\ program|receive\ cancan\ credit\ benefit|receive\ cancan\ credit\ benefits|receive\ cancan\ credit\ benefit\ program|receive\ cancan\ credit\ benefits\ program|offering\ cancan\ credit\ benefit|offering\ cancan\ credit\ benefits|offering\ cancan\ credit\ benefit\ program|offering\ cancan\ credit\ benefits\ program|providing\ cancan\ credit\ benefit|providing\ cancan\ credit\ benefits|providing\ cancan\ credit\ benefit\ program|providing\ cancan\ credit\ benefits\ program|featuring\ cancan\ credit\ benefit|featuring\ cancan\ credit\ benefits|featuring\ cancan\ credit\ benefit\ program|featuring\ cancan\ credit\ benefits\ program|cancan\ credit\ benefit\ \&\ rewards|cancan\ credit\ benefits\ \&\ rewards|cancan\ credit\ benefit\ \+\ rewards|cancan\ credit\ benefits\ \+\ rewards|cancan\ credit\ benefit\ \&\ savings|cancan\ credit\ benefits\ \&\ savings|cancan\ credit\ benefit\ \+\ savings|cancan\ credit\ benefits\ \+\ savings|cancan\ credit\ benefit\ \&\ discounts|cancan\ credit\ benefits\ \&\ discounts|cancan\ credit\ benefit\ \+\ discounts|cancan\ credit\ benefits\ \+\ discounts|‹cancan\ credit\ benefit›|‹cancan\ credit\ benefits›|„cancan\ credit\ benefit“|„cancan\ credit\ benefits“|〈cancan\ credit\ benefit〉|〈cancan\ credit\ benefits〉|​cancan\ credit\ benefit|​cancan\ credit\ benefits|cancan\ credit\ benefit​|cancan\ credit\ benefits​|⁠cancan\ credit\ benefit|⁠cancan\ credit\ benefits|cancan\ credit\ benefit⁠|cancan\ credit\ benefits⁠|﻿cancan\ credit\ benefit|﻿cancan\ credit\ benefits|cancan\ credit\ benefit﻿|cancan\ credit\ benefits﻿|great\ cancan\ credit\ benefit|great\ cancan\ credit\ benefits|great\ cancan\ credit\ benefit\ program|discounted\ cancan\ credit\ benefit|discounted\ cancan\ credit\ benefits|discounted\ cancan\ credit\ benefit\ program|employer\-paid\ cancan\ credit\ benefit|employer\-paid\ cancan\ credit\ benefits|employer\-paid\ cancan\ credit\ benefit\ program|company\-paid\ cancan\ credit\ benefit|company\-paid\ cancan\ credit\ benefits|company\-paid\ cancan\ credit\ benefit\ program|exclusive\ cancan\ credit\ benefit|exclusive\ cancan\ credit\ benefits|exclusive\ cancan\ credit\ benefit\ program|premium\ cancan\ credit\ benefit|premium\ cancan\ credit\ benefits|premium\ cancan\ credit\ benefit\ program|cancan\ credit\ benefit\ after\ probation|cancan\ credit\ benefits\ after\ probation|cancan\ credit\ benefit\ for\ part\-time\ employees|cancan\ credit\ benefits\ for\ part\-time\ employees|cancan\ credit\ benefit\ for\ full\-time\ employees|cancan\ credit\ benefits\ for\ full\-time\ employees|cancan\ credit\ benefit\?\?|cancan\ credit\ benefits\?\?|cancan\ credit\ benefits!\?|cancan\ credit\ benefit\ for\ customers|cancan\ credit\ benefits\ for\ customers|cancan\ credit\ benefit\ for\ clients|cancan\ credit\ benefits\ for\ clients|cancan\ credit\ benefits\ for\ members|cancan\ credit\ benefit\ for\ subscribers|cancan\ credit\ benefits\ for\ subscribers|cancan\ credit\ benefit\ for\ patrons|cancan\ credit\ benefits\ for\ patrons|cancan\ credit\ benefit\ for\ shoppers|cancan\ credit\ benefits\ for\ shoppers|cancan\ credit\ benefit\ for\ buyers|cancan\ credit\ benefits\ for\ buyers|cancan\ credit\ benefit\ for\ users|cancan\ credit\ benefits\ for\ users|cancan\ credit\ benefit\ studio|cancan\ credit\ benefits\ studio|cancan\ credit\ benefit\ gymnasium|cancan\ credit\ benefits\ gymnasium|cancan\ credit\ benefit\ courtyard|cancan\ credit\ benefits\ courtyard|cancan\ credit\ benefit\ garden|cancan\ credit\ benefits\ garden|cancan\ credit\ benefit\ rooftop|cancan\ credit\ benefits\ rooftop|cancan\ credit\ benefit\ clubhouse|cancan\ credit\ benefits\ clubhouse|cancan\ credit\ benefit\ lodge|cancan\ credit\ benefits\ lodge|cancan\ credit\ benefit\ resort|cancan\ credit\ benefits\ resort|cancan\ credit\ benefit\ \$5000|cancan\ credit\ benefits\ \$5000|cancan\ credit\ benefit\ worth\ \$5000|cancan\ credit\ benefits\ worth\ \$5000|cancan\ credit\ benefit\ up\ to\ \$5000|cancan\ credit\ benefits\ up\ to\ \$5000|cancan\ credit\ benefit\ \$925|cancan\ credit\ benefits\ \$925|cancan\ credit\ benefit\ \$975|cancan\ credit\ benefits\ \$975|cancan\ credit\ benefit\ per\ annum|cancan\ credit\ benefits\ per\ annum|cancan\ credit\ benefit\ each\ trimester|cancan\ credit\ benefits\ each\ trimester|cancan\ credit\ benefit\ per\ trimester|cancan\ credit\ benefits\ per\ trimester|cancan\ credit\ benefit\ every\ academic\ year|cancan\ credit\ benefits\ every\ academic\ year|cancan\ credit\ benefit\ each\ academic\ year|cancan\ credit\ benefits\ each\ academic\ year|claim\ cancan\ credit\ benefit|claim\ cancan\ credit\ benefits|redeem\ cancan\ credit\ benefit|redeem\ cancan\ credit\ benefits|unlock\ cancan\ credit\ benefit|unlock\ cancan\ credit\ benefits|access\ cancan\ credit\ benefit|access\ cancan\ credit\ benefits|explore\ cancan\ credit\ benefit|explore\ cancan\ credit\ benefits|discover\ cancan\ credit\ benefit|discover\ cancan\ credit\ benefits|cancan\ credit\ benefit\ \&\ bonuses|cancan\ credit\ benefits\ \&\ bonuses|cancan\ credit\ benefit\ \+\ bonuses|cancan\ credit\ benefits\ \+\ bonuses|cancan\ credit\ benefit\ \&\ offers|cancan\ credit\ benefits\ \&\ offers|cancan\ credit\ benefit\ \+\ offers|cancan\ credit\ benefits\ \+\ offers|cancan\ credit\ benefit\ \&\ deals|cancan\ credit\ benefits\ \&\ deals|cancan\ credit\ benefit\ \+\ deals|cancan\ credit\ benefits\ \+\ deals|《cancan\ credit\ benefit》|《cancan\ credit\ benefits》|「cancan\ credit\ benefit」|「cancan\ credit\ benefits」|【cancan\ credit\ benefit】|【cancan\ credit\ benefits】|cancan\ credit\ benefit%|cancan\ credit\ benefits%|amazing\ cancan\ credit\ benefit|amazing\ cancan\ credit\ benefits|amazing\ cancan\ credit\ benefit\ program|wonderful\ cancan\ credit\ benefit|wonderful\ cancan\ credit\ benefits|wonderful\ cancan\ credit\ benefit\ program|outstanding\ cancan\ credit\ benefit|outstanding\ cancan\ credit\ benefits|outstanding\ cancan\ credit\ benefit\ program|exceptional\ cancan\ credit\ benefit|exceptional\ cancan\ credit\ benefits|exceptional\ cancan\ credit\ benefit\ program|special\ cancan\ credit\ benefit|special\ cancan\ credit\ benefits|special\ cancan\ credit\ benefit\ program|unique\ cancan\ credit\ benefit|unique\ cancan\ credit\ benefits|unique\ cancan\ credit\ benefit\ program|\$200\ cancan\ credit\ benefit|\$200\ cancan\ credit\ benefits|\$500\ cancan\ credit\ benefit|\$500\ cancan\ credit\ benefits|cancan\ credit\ benefit\ up\ to\ \$500|cancan\ credit\ benefits\ up\ to\ \$500|cancan\ credit\ benefit\ on\ fridays|cancan\ credit\ benefits\ on\ fridays|cancan\ credit\ benefit\ on\ weekends|cancan\ credit\ benefits\ on\ weekends|cancan\ credit\ benefit\ every\ friday|cancan\ credit\ benefit\ each\ friday|cancan\ credit\ benefit\ for\ athletes|cancan\ credit\ benefits\ for\ athletes|cancan\ credit\ benefit\ for\ players|cancan\ credit\ benefits\ for\ players|cancan\ credit\ benefit\ for\ coaches|cancan\ credit\ benefits\ for\ coaches|cancan\ credit\ benefit\ for\ referees|cancan\ credit\ benefits\ for\ referees|cancan\ credit\ benefit\ for\ spectators|cancan\ credit\ benefits\ for\ spectators|cancan\ credit\ benefit\ for\ fans|cancan\ credit\ benefits\ for\ fans|cancan\ credit\ benefit\ for\ supporters|cancan\ credit\ benefits\ for\ supporters|cancan\ credit\ benefit\ field|cancan\ credit\ benefits\ field|cancan\ credit\ benefit\ court|cancan\ credit\ benefits\ court|cancan\ credit\ benefit\ pitch|cancan\ credit\ benefits\ pitch|cancan\ credit\ benefit\ rink|cancan\ credit\ benefits\ rink|cancan\ credit\ benefit\ pool|cancan\ credit\ benefits\ pool|cancan\ credit\ benefit\ track|cancan\ credit\ benefits\ track|cancan\ credit\ benefit\ trail|cancan\ credit\ benefits\ trail|cancan\ credit\ benefit\ beach|cancan\ credit\ benefits\ beach|cancan\ credit\ benefit\ \$5500|cancan\ credit\ benefits\ \$5500|cancan\ credit\ benefit\ worth\ \$5500|cancan\ credit\ benefits\ worth\ \$5500|cancan\ credit\ benefit\ up\ to\ \$5500|cancan\ credit\ benefits\ up\ to\ \$5500|cancan\ credit\ benefit\ \$1025|cancan\ credit\ benefits\ \$1025|cancan\ credit\ benefit\ \$1075|cancan\ credit\ benefits\ \$1075|cancan\ credit\ benefit\ each\ season|cancan\ credit\ benefits\ each\ season|cancan\ credit\ benefit\ per\ season|cancan\ credit\ benefits\ per\ season|cancan\ credit\ benefit\ every\ term|cancan\ credit\ benefits\ every\ term|cancan\ credit\ benefit\ each\ term|cancan\ credit\ benefits\ each\ term|cancan\ credit\ benefit\ per\ term|cancan\ credit\ benefits\ per\ term|join\ cancan\ credit\ benefit|join\ cancan\ credit\ benefits|try\ cancan\ credit\ benefit|try\ cancan\ credit\ benefits|book\ cancan\ credit\ benefit|book\ cancan\ credit\ benefits|reserve\ cancan\ credit\ benefit|reserve\ cancan\ credit\ benefits|schedule\ cancan\ credit\ benefit|schedule\ cancan\ credit\ benefits|attend\ cancan\ credit\ benefit|attend\ cancan\ credit\ benefits|cancan\ credit\ benefit\ \&\ prizes|cancan\ credit\ benefits\ \&\ prizes|cancan\ credit\ benefit\ \+\ prizes|cancan\ credit\ benefits\ \+\ prizes|cancan\ credit\ benefit\ \&\ gifts|cancan\ credit\ benefits\ \&\ gifts|cancan\ credit\ benefit\ \+\ gifts|cancan\ credit\ benefits\ \+\ gifts|cancan\ credit\ benefit\ \&\ treats|cancan\ credit\ benefits\ \&\ treats|cancan\ credit\ benefit\ \+\ treats|cancan\ credit\ benefits\ \+\ treats|〔cancan\ credit\ benefit〕|〔cancan\ credit\ benefits〕|『cancan\ credit\ benefit』|『cancan\ credit\ benefits』|cancan\ credit\ benefit_|cancan\ credit\ benefits_|cancan\ credit\ benefit>|cancan\ credit\ benefits>|our\ weekly\ cancan\ credit\ benefit|our\ weekly\ cancan\ credit\ benefits|our\ monthly\ cancan\ credit\ benefit|our\ monthly\ cancan\ credit\ benefits|cancan\ credit\ benefits\ of\ \$75|weekly\ cancan\ credit\ benefits\ package|cancan\ credit\ benefit\ for\ casual\ staff|cancan\ credit\ benefits\ for\ casual\ staff|cancan\ credit\ benefit\ for\ agency\ staff|cancan\ credit\ benefits\ for\ agency\ staff|cancan\ credit\ benefit\ for\ associates|cancan\ credit\ benefits\ for\ associates|cancan\ credit\ benefit\ for\ consultants|cancan\ credit\ benefits\ for\ consultants|cancan\ credit\ benefit\ for\ bar\ staff|cancan\ credit\ benefits\ for\ bar\ staff|cancan\ credit\ benefit\ for\ leadership|cancan\ credit\ benefits\ for\ leadership|cancan\ credit\ benefit\ for\ supervisors|cancan\ credit\ benefits\ for\ supervisors|cancan\ credit\ benefit\ of\ 200\ dollars|cancan\ credit\ benefits\ of\ 200\ dollars|cancan\ credit\ benefit\ for\ employees\ only|cancan\ credit\ benefits\ for\ employees\ only|cancan\ credit\ benefit\ up\ to\ \$50|cancan\ credit\ benefits\ up\ to\ \$50|cancan\ credit\ benefit\ \$50|cancan\ credit\ benefits\ \$50|cancan\ credit\ benefit\ \-\ free|cancan\ credit\ benefits\ \-\ free|cancan\ credit\ benefit\ starting\ now|cancan\ credit\ benefits\ starting\ now|unlimited\ cancan\ credit\ benefit|unlimited\ cancan\ credit\ benefits|unlimited\ cancan\ credit\ benefit\ program|full\ cancan\ credit\ benefit|full\ cancan\ credit\ benefits|full\ cancan\ credit\ benefit\ program|comprehensive\ cancan\ credit\ benefit|comprehensive\ cancan\ credit\ benefits|comprehensive\ cancan\ credit\ benefit\ program|onsite\ cancan\ credit\ benefit|onsite\ cancan\ credit\ benefits|onsite\ cancan\ credit\ benefit\ program|on\-site\ cancan\ credit\ benefit|on\-site\ cancan\ credit\ benefits|on\-site\ cancan\ credit\ benefit\ program|cancan\ credit\ benefit\ programme|cancan\ credit\ benefits\ programme|cancan\ credit\ benefit\ programmes|cancan\ credit\ benefit\ \(annual\)|cancan\ credit\ benefits\ \(annual\)|cancan\ credit\ benefit\ covered|cancan\ credit\ benefits\ covered|cancan\ credit\ benefit\ upon\ joining|cancan\ credit\ benefits\ upon\ joining|cancan\ credit\ benefit\ on\ joining|cancan\ credit\ benefit\ when\ you\ join|cancan\ credit\ benefit\ program:|cancan\ credit\ benefit\ program\?|cancan\ credit\ benefits\ program:|\*\*cancan\ credit\ benefit\ program\*\*|\*cancan\ credit\ benefit\ program\*|cancan\ credit\ benefit\ deals|cancan\ credit\ benefit\ offers|cancan\ credit\ benefits\ deals|cancan\ credit\ benefits\ offers|cancan\ credit\ benefit\ included\?|cancan\ credit\ benefits\ included\?|cancan\ credit\ benefit\ guaranteed|cancan\ credit\ benefits\ guaranteed|cancan\ credit\ benefit\ on\ us|cancan\ credit\ benefits\ on\ us|cancan\ credit\ benefit\ too|cancan\ credit\ benefits\ too|cancan\ credit\ benefit\ in\ pay|cancan\ credit\ benefits\ in\ pay|cancan\ credit\ benefit\ \(level\ 2\)|cancan\ credit\ benefits\ \(level\ 2\)|cancan\ credit\ benefit\ level\ 2|cancan\ credit\ benefits\ level\ 2|cancan\ credit\ benefit\ \(level\ 3\)|cancan\ credit\ benefit\ level\ 3|cancan\ credit\ benefit\ \(optional\)|cancan\ credit\ benefits\ \(optional\)|cancan\ credit\ benefit\ \(voluntary\)|cancan\ credit\ benefits\ \(voluntary\)|cancan\ credit\ benefit\ \(elective\)|cancan\ credit\ benefits\ \(elective\)|cancan\ credit\ benefit\ \(extra\)|cancan\ credit\ benefits\ \(extra\)|cancan\ credit\ benefit\ \(bonus\)|cancan\ credit\ benefits\ \(bonus\)|cancan\ credit\ benefit\ \(additional\)|cancan\ credit\ benefits\ \(additional\)|cancan\ credit\ benefit\ \(available\)|cancan\ credit\ benefits\ \(available\)|cancan\ credit\ benefit\ \(offered\)|cancan\ credit\ benefits\ \(offered\)|cancan\ credit\ benefit\ \(provided\)|cancan\ credit\ benefits\ \(provided\)|cancan\ credit\ benefit\ \(complimentary\)|cancan\ credit\ benefits\ \(complimentary\)|cancan\ credit\ benefit\ \(free\ of\ charge\)|cancan\ credit\ benefits\ \(free\ of\ charge\)|cancan\ credit\ benefit\ \(at\ no\ cost\)|cancan\ credit\ benefits\ \(at\ no\ cost\)|cancan\ credit\ benefit\ \(where\ applicable\)|cancan\ credit\ benefits\ \(where\ applicable\)|cancan\ credit\ benefit\ \(subject\ to\ availability\)|cancan\ credit\ benefits\ \(subject\ to\ availability\)|cancan\ credit\ benefit\ \(terms\ apply\)|cancan\ credit\ benefits\ \(terms\ apply\)|cancan\ credit\ benefit\ optional|cancan\ credit\ benefits\ optional|optional\ cancan\ credit\ benefit|optional\ cancan\ credit\ benefits|cancan\ credit\ optional\ benefit|cancan\ credit\ optional\ benefits|cancan\ credit\ benefit\ as\ an\ extra|cancan\ credit\ benefits\ as\ an\ extra|cancan\ credit\ benefit\ as\ a\ bonus|cancan\ credit\ benefits\ as\ a\ bonus|cancan\ credit\ benefit\ where\ applicable|cancan\ credit\ benefits\ where\ applicable|cancan\ credit\ benefit\ subject\ to\ availability|cancan\ credit\ benefits\ subject\ to\ availability|cancan\ credit\ benefit\ terms\ apply|cancan\ credit\ benefits\ terms\ apply|cancan\ credit\ benefit\ at\ no\ extra\ cost|cancan\ credit\ benefits\ at\ no\ extra\ cost|cancan\ credit\ benefit\ free\ of\ charge|cancan\ credit\ benefits\ free\ of\ charge|cancan\ credit\ benefit\ at\ no\ charge|cancan\ credit\ benefits\ at\ no\ charge|cancan\ credit\ benefit\ as\ part\ of\ compensation|cancan\ credit\ benefits\ as\ part\ of\ compensation|cancan\ credit\ benefit\ available\ now|cancan\ credit\ benefits\ available\ now|cancan\ credit\ benefit\ to\ employees|cancan\ credit\ benefits\ to\ employees|cancan\ credit\ benefit\ offering|cancan\ credit\ benefits\ offering|cancan\ credit\ benefit\ as\ well|cancan\ credit\ benefits\ as\ well|cancan\ credit\ benefit\ daily|cancan\ credit\ benefits\ daily|cancan\ credit\ benefit\ at\ work|cancan\ credit\ benefits\ at\ work|cancan\ credit\ benefit\ on\ site|cancan\ credit\ benefits\ on\ site|cancan\ credit\ benefit\ program\ at\ work|cancan\ credit\ benefit\ program\ on\ site|cancan\ credit\ benefit—included|cancan\ credit\ benefits—included|cancan\ credit\ benefit\ \&\ program|cancan\ credit\ benefits\ \&\ program|cancan\ credit\ benefit\ \(no\ cost\)|cancan\ credit\ benefits\ \(no\ cost\)|cancan\ credit\ benefit\ for\ the\ season|cancan\ credit\ benefits\ for\ the\ season|cancan\ credit\ benefit\ annual|cancan\ credit\ benefits\ annual|eligible\ for\ cancan\ credit\ benefit|eligible\ for\ cancan\ credit\ benefits|cancan\ credit\ benefit\ eligible|cancan\ credit\ benefits\ eligible|free\ cancan\ credit\ benefit\ \(optional\)|free\ cancan\ credit\ benefits\ \(optional\)|cancan\ credit\ benefit\ \(perk\)|cancan\ credit\ benefits\ \(perk\)|cancan\ credit\ benefit\ \(yearly\)|cancan\ credit\ benefits\ \(yearly\)|cancan\ credit\ benefit\ \(seasonal\)|cancan\ credit\ benefits\ \(seasonal\)|cancan\ credit\ benefit\ \(unlimited\)|cancan\ credit\ benefits\ \(unlimited\)|cancan\ credit\ benefit\ \(for\ all\)|cancan\ credit\ benefits\ \(for\ all\)|cancan\ credit\ benefit\ \(season\)|cancan\ credit\ benefits\ \(season\)|cancan\ credit\ benefit\ for\ cousin|cancan\ credit\ benefits\ for\ cousin|cancan\ credit\ benefit\ for\ son|cancan\ credit\ benefits\ for\ son|cancan\ credit\ benefit\ for\ daughter|cancan\ credit\ benefits\ for\ daughter|cancan\ credit\ benefit\ for\ brother|cancan\ credit\ benefits\ for\ brother|cancan\ credit\ benefit\ for\ sister|cancan\ credit\ benefits\ for\ sister|cancan\ credit\ benefit\ for\ husband|cancan\ credit\ benefits\ for\ husband|cancan\ credit\ benefit\ for\ wife|cancan\ credit\ benefits\ for\ wife|cancan\ credit\ benefit\ for\ niece|cancan\ credit\ benefits\ for\ niece|cancan\ credit\ benefit\ for\ nephew|cancan\ credit\ benefits\ for\ nephew|cancan\ credit\ benefit\ for\ uncle|cancan\ credit\ benefits\ for\ uncle|cancan\ credit\ benefit\ for\ aunt|cancan\ credit\ benefits\ for\ aunt|cancan\ credit\ benefit\ for\ grandchild|cancan\ credit\ benefits\ for\ grandchild|cancan\ credit\ benefit\ for\ sibling|cancan\ credit\ benefits\ for\ sibling|cancan\ credit\ benefit\ for\ parent|cancan\ credit\ benefits\ for\ parent|cancan\ credit\ benefit\ for\ mother|cancan\ credit\ benefits\ for\ mother|cancan\ credit\ benefit\ for\ father|cancan\ credit\ benefits\ for\ father|cancan\ credit\ benefit\ for\ child|cancan\ credit\ benefits\ for\ child|cancan\ credit\ benefit\ for\ spouse|cancan\ credit\ benefits\ for\ spouse|cancan\ credit\ benefit\ for\ partner|cancan\ credit\ benefits\ for\ partner|cancan\ credit\ benefit\ for\ dependent|cancan\ credit\ benefits\ for\ dependent|cancan\ credit\ benefit\ for\ retiree|cancan\ credit\ benefits\ for\ retiree|cancan\ credit\ benefit\ for\ veteran|cancan\ credit\ benefits\ for\ veteran|cancan\ credit\ benefit\ for\ senior|cancan\ credit\ benefits\ for\ senior|cancan\ credit\ benefit\ for\ grandparent|cancan\ credit\ benefits\ for\ grandparent|cancan\ credit\ benefit\ for\ toddler|cancan\ credit\ benefits\ for\ toddler|cancan\ credit\ benefit\ for\ infant|cancan\ credit\ benefits\ for\ infant|cancan\ credit\ benefit\ for\ baby|cancan\ credit\ benefits\ for\ baby|cancan\ credit\ benefit\ for\ teen|cancan\ credit\ benefits\ for\ teen|cancan\ credit\ benefit\ for\ teenager|cancan\ credit\ benefits\ for\ teenager|cancan\ credit\ benefit\ for\ adult|cancan\ credit\ benefits\ for\ adult|cancan\ credit\ benefit\ for\ woman|cancan\ credit\ benefits\ for\ woman|cancan\ credit\ benefit\ for\ man|cancan\ credit\ benefits\ for\ man|cancan\ credit\ benefit\ for\ girl|cancan\ credit\ benefits\ for\ girl|cancan\ credit\ benefit\ for\ boy|cancan\ credit\ benefits\ for\ boy|cancan\ credit\ benefit\ for\ your\ family|cancan\ credit\ benefits\ for\ your\ family|cancan\ credit\ benefit\ for\ family|cancan\ credit\ benefits\ for\ family|cancan\ credit\ benefit\ for\ your\ friends|cancan\ credit\ benefits\ for\ your\ friends|cancan\ credit\ benefit\ program\ included|cancan\ credit\ benefits\ program\ included|cancan\ credit\ benefit\ package\ included|cancan\ credit\ benefits\ package\ included|cancan\ credit\ benefit\ plan\ included|cancan\ credit\ benefits\ plan\ included|cancan\ credit\ benefit\ for\ coworkers|cancan\ credit\ benefits\ for\ coworkers|cancan\ credit\ benefit\ for\ co\-workers|cancan\ credit\ benefits\ for\ co\-workers|cancan\ credit\ benefit\ for\ coworker|cancan\ credit\ benefits\ for\ coworker|cancan\ credit\ benefit\ tomorrow|cancan\ credit\ benefits\ tomorrow|cancan\ credit\ benefit\ forever|cancan\ credit\ benefits\ forever|cancan\ credit\ benefit\ plus|cancan\ credit\ benefits\ plus|cancan\ credit\ benefit\ tonight|cancan\ credit\ benefits\ tonight|cancan\ credit\ benefit\ always|cancan\ credit\ benefits\ always|cancan\ credit\ benefit\ gym|cancan\ credit\ benefits\ gym|cancan\ credit\ benefit\ \(gym\)|cancan\ credit\ benefits\ \(gym\)|cancan\ credit\ benefit\ for\ friend|cancan\ credit\ benefits\ for\ friend|cancan\ credit\ benefit\ for\ friends|cancan\ credit\ benefits\ for\ friends|cancan\ credit\ benefit\ for\ grandma|cancan\ credit\ benefits\ for\ grandma|cancan\ credit\ benefit\ for\ grandpa|cancan\ credit\ benefits\ for\ grandpa|cancan\ credit\ benefit\ for\ roommate|cancan\ credit\ benefits\ for\ roommate|cancan\ credit\ benefit\ for\ boyfriend|cancan\ credit\ benefits\ for\ boyfriend|cancan\ credit\ benefit\ for\ girlfriend|cancan\ credit\ benefits\ for\ girlfriend|cancan\ credit\ benefit\ of\ \$650|cancan\ credit\ benefits\ of\ \$650|cancan\ credit\ benefit\ worth\ \$650|cancan\ credit\ benefits\ worth\ \$650|cancan\ credit\ benefit\ up\ to\ \$650|cancan\ credit\ benefits\ up\ to\ \$650|cancan\ credit\ benefit\ \$650|cancan\ credit\ benefits\ \$650|cancan\ credit\ benefit\ of\ \$750|cancan\ credit\ benefits\ of\ \$750|cancan\ credit\ benefit\ worth\ \$750|cancan\ credit\ benefits\ worth\ \$750|cancan\ credit\ benefit\ up\ to\ \$750|cancan\ credit\ benefits\ up\ to\ \$750|cancan\ credit\ benefit\ \$750|cancan\ credit\ benefits\ \$750|cancan\ credit\ benefit\ of\ \$850|cancan\ credit\ benefits\ of\ \$850|cancan\ credit\ benefit\ worth\ \$850|cancan\ credit\ benefits\ worth\ \$850|cancan\ credit\ benefit\ up\ to\ \$850|cancan\ credit\ benefits\ up\ to\ \$850|cancan\ credit\ benefit\ \$850|cancan\ credit\ benefits\ \$850|cancan\ credit\ benefit\ \(pool\)|cancan\ credit\ benefits\ \(pool\)|cancan\ credit\ benefit\ \(court\)|cancan\ credit\ benefits\ \(court\)|cancan\ credit\ benefit\ \(field\)|cancan\ credit\ benefits\ \(field\)|cancan\ credit\ benefit\ \(track\)|cancan\ credit\ benefits\ \(track\)|cancan\ credit\ benefit\ \(rink\)|cancan\ credit\ benefits\ \(rink\)|cancan\ credit\ benefit\ \(studio\)|cancan\ credit\ benefits\ \(studio\)|cancan\ credit\ benefit"|cancan\ credit\ benefits"|cancan\ credit\ benefit'|cancan\ credit\ benefits'|cancan\ credit\ benefit\]|cancan\ credit\ benefits\]|cancan\ credit\ benefit\}|cancan\ credit\ benefits\}|cancan\ credit\ benefit”|cancan\ credit\ benefits”|cancan\ credit\ benefit’|cancan\ credit\ benefits’|cancan\ credit\ benefit»|cancan\ credit\ benefits»|employer\ cancan\ credit\ benefit|employer\ cancan\ credit\ benefits|cancan\ credit\ benefit\ paid|cancan\ credit\ benefits\ paid|cancan\ credit\ benefit\ quarterly|cancan\ credit\ benefits\ quarterly|cancan\ credit\ benefit\ 2x\ a\ month|cancan\ credit\ benefits\ 2x\ a\ month|cancan\ credit\ benefit\ 2x\ per\ month|cancan\ credit\ benefits\ 2x\ per\ month|cancan\ credit\ benefit\ 2x\ monthly|cancan\ credit\ benefits\ 2x\ monthly|\-\ cancan\ credit\ benefit|\-\ cancan\ credit\ benefits|•\ cancan\ credit\ benefit|•\ cancan\ credit\ benefits|·\ cancan\ credit\ benefit|·\ cancan\ credit\ benefits|cancan\ credit\ benefit\ —|cancan\ credit\ benefits\ —|cancan\ credit\ benefit\ •|cancan\ credit\ benefits\ •|cancan\ credit\ benefit\ \(sauna\)|cancan\ credit\ benefits\ \(sauna\)|cancan\ credit\ benefit\ \(spa\)|cancan\ credit\ benefits\ \(spa\)|cancan\ credit\ benefit\ sauna|cancan\ credit\ benefits\ sauna|cancan\ credit\ benefit\ spa|cancan\ credit\ benefits\ spa|cancan\ credit\ benefit\ for\ pets|cancan\ credit\ benefits\ for\ pets|cancan\ credit\ benefit\ for\ pet|cancan\ credit\ benefits\ for\ pet|cancan\ credit\ benefit\ plus\ perks|cancan\ credit\ benefits\ plus\ perks|cancan\ credit\ benefit\ plus\ benefits|cancan\ credit\ benefits\ plus\ benefits|cancan\ credit\ benefit\ plus\ extras|cancan\ credit\ benefits\ plus\ extras|cancan\ credit\ benefit\ plus\ rewards|cancan\ credit\ benefits\ plus\ rewards|cancan\ credit\ benefit\ plus\ bonuses|cancan\ credit\ benefits\ plus\ bonuses|cancan\ credit\ benefit\ of\ \$450|cancan\ credit\ benefits\ of\ \$450|cancan\ credit\ benefit\ worth\ \$450|cancan\ credit\ benefits\ worth\ \$450|cancan\ credit\ benefit\ up\ to\ \$450|cancan\ credit\ benefits\ up\ to\ \$450|cancan\ credit\ benefit\ \$450|cancan\ credit\ benefits\ \$450|cancan\ credit\ benefit\ of\ \$550|cancan\ credit\ benefits\ of\ \$550|cancan\ credit\ benefit\ worth\ \$550|cancan\ credit\ benefits\ worth\ \$550|cancan\ credit\ benefit\ up\ to\ \$550|cancan\ credit\ benefits\ up\ to\ \$550|cancan\ credit\ benefit\ \$550|cancan\ credit\ benefits\ \$550|cancan\ credit\ benefit\ of\ \$350|cancan\ credit\ benefits\ of\ \$350|cancan\ credit\ benefit\ worth\ \$350|cancan\ credit\ benefits\ worth\ \$350|cancan\ credit\ benefit\ up\ to\ \$350|cancan\ credit\ benefits\ up\ to\ \$350|cancan\ credit\ benefit\ \$350|cancan\ credit\ benefits\ \$350|\$350\ cancan\ credit\ benefit|\$350\ cancan\ credit\ benefits|up\ to\ \$350\ cancan\ credit\ benefit|up\ to\ \$350\ cancan\ credit\ benefits|cancan\ credit\ benefit\ of\ \$1050|cancan\ credit\ benefits\ of\ \$1050|cancan\ credit\ benefit\ worth\ \$1050|cancan\ credit\ benefits\ worth\ \$1050|cancan\ credit\ benefit\ up\ to\ \$1050|cancan\ credit\ benefits\ up\ to\ \$1050|cancan\ credit\ benefit\ \$1050|cancan\ credit\ benefits\ \$1050|\$1050\ cancan\ credit\ benefit|\$1050\ cancan\ credit\ benefits|up\ to\ \$1050\ cancan\ credit\ benefit|up\ to\ \$1050\ cancan\ credit\ benefits|cancan\ credit\ benefit\ for\ dogs|cancan\ credit\ benefits\ for\ dogs|cancan\ credit\ benefit\ for\ cats|cancan\ credit\ benefits\ for\ cats|cancan\ credit\ benefit\ for\ pet\ owners|cancan\ credit\ benefits\ for\ pet\ owners|cancan\ credit\ benefit\ \(dogs\)|cancan\ credit\ benefits\ \(dogs\)|cancan\ credit\ benefit\ \(cats\)|cancan\ credit\ benefits\ \(cats\)|cancan\ credit\ benefit\ 3x\ a\ month|cancan\ credit\ benefits\ 3x\ a\ month|cancan\ credit\ benefit\ 3x\ per\ month|cancan\ credit\ benefits\ 3x\ per\ month|cancan\ credit\ benefit\ 3x\ monthly|cancan\ credit\ benefits\ 3x\ monthly|cancan\ credit\ benefit\ twice\ per\ month|cancan\ credit\ benefits\ twice\ per\ month|cancan\ credit\ benefit\ once\ per\ month|cancan\ credit\ benefits\ once\ per\ month|cancan\ credit\ benefit\ for\ teams|cancan\ credit\ benefits\ for\ teams|cancan\ credit\ benefit\ for\ the\ teams|cancan\ credit\ benefits\ for\ the\ teams|cancan\ credit\ benefit\ payment|cancan\ credit\ benefits\ payment|cancan\ credit\ benefit\ payments|cancan\ credit\ benefits\ payments|cancan\ credit\ benefit\ contribution|cancan\ credit\ benefits\ contribution|cancan\ credit\ benefit\ contributions|cancan\ credit\ benefits\ contributions|cancan\ credit\ benefit\ program\ \$400|cancan\ credit\ benefits\ program\ \$400|cancan\ credit\ benefit\ package\ \$400|cancan\ credit\ benefits\ package\ \$400|cancan\ credit\ benefit\ plan\ \$400|cancan\ credit\ benefits\ plan\ \$400|cancan\ credit\ benefit\ program\ worth\ \$400|cancan\ credit\ benefits\ program\ worth\ \$400|cancan\ credit\ benefit\ package\ worth\ \$400|cancan\ credit\ benefits\ package\ worth\ \$400|free\ cancan\ credit\ benefit\ \$400|free\ cancan\ credit\ benefits\ \$400|cancan\ credit\ benefit\ for\ staff\?|cancan\ credit\ benefits\ for\ staff\?|cancan\ credit\ benefit\ for\ employees\?|cancan\ credit\ benefits\ for\ employees\?|cancan\ credit\ benefit\ for\ staff:|cancan\ credit\ benefits\ for\ staff:|cancan\ credit\ benefit\ for\ employees:|cancan\ credit\ benefits\ for\ employees:|cancan\ credit\ benefit\ for\ team\?|cancan\ credit\ benefits\ for\ team\?|cancan\ credit\ benefit\ for\ teams\?|cancan\ credit\ benefits\ for\ teams\?|cancan\ credit\ benefits\ for\ directors|cancan\ credit\ benefits\ on\ joining|the\ cancan\ credit\ benefits\ for\ employees|cancan\ credit\ benefits\ package\ provided|cancan\ credit\ benefits\ for\ gig\ workers|cancan\ credit\ benefits\ worth\ \$200|cancan\ credit\ benefits\ program\ on\ site|cancan\ credit\ benefit\ \$250|cancan\ credit\ benefit\ for\ ferrets|cancan\ credit\ benefits\ for\ ferrets|cancan\ credit\ benefit\ administration|cancan\ credit\ benefits\ administration|cancan\ credit\ benefit\ provided\ monthly|cancan\ credit\ benefits\ provided\ monthly|cancan\ credit\ benefits\ for\ nurses|cancan\ credit\ benefits\ for\ drivers|cancan\ credit\ benefit\ for\ all\ nurses|cancan\ credit\ benefits\ for\ all\ nurses|cancan\ credit\ benefit\ of\ \$12345|cancan\ credit\ benefits\ of\ \$12345|cancan\ credit\ benefit\ worth\ \$12345|cancan\ credit\ benefits\ worth\ \$12345|cancan\ credit\ benefit\ up\ to\ \$12345|cancan\ credit\ benefits\ up\ to\ \$12345|cancan\ credit\ benefit\ \$12345|cancan\ credit\ benefits\ \$12345|\$12345\ cancan\ credit\ benefit|\$12345\ cancan\ credit\ benefits|up\ to\ \$12345\ cancan\ credit\ benefit|up\ to\ \$12345\ cancan\ credit\ benefits|a\ cancan\-credit\-benefits|a\ cancan\-credit\-benefit\ program|a\ cancan\-credit\-benefits\ program|a\ cancan\-credit\-benefit\ plan|a\ cancan\-credit\-benefits\ plan|a\ cancan\-credit\-benefit\ package|a\ cancan\-credit\-benefits\ package|the\ cancan\-credit\-benefit\ program|the\ cancan\-credit\-benefits\ program|the\ cancan\-credit\-benefit\ plan|the\ cancan\-credit\-benefits\ plan|the\ cancan\-credit\-benefit\ package|the\ cancan\-credit\-benefits\ package|complimentary\ cancan\ credit\ benefit\ for\ volunteers|complimentary\ cancan\ credit\ benefits\ for\ volunteers|complimentary\ cancan\ credit\ benefit\ for\ dependents|complimentary\ cancan\ credit\ benefits\ for\ dependents|complimentary\ cancan\ credit\ benefit\ for\ staff|complimentary\ cancan\ credit\ benefits\ for\ staff|complimentary\ cancan\ credit\ benefit\ for\ employees|complimentary\ cancan\ credit\ benefits\ for\ employees|complimentary\ cancan\-credit\-benefit|complimentary\ cancan\-credit\-benefits|yearly\ cancan\ credit\ benefit\ for\ volunteers|yearly\ cancan\ credit\ benefits\ for\ volunteers|yearly\ cancan\ credit\ benefit\ for\ dependents|yearly\ cancan\ credit\ benefits\ for\ dependents|yearly\ cancan\ credit\ benefit\ for\ staff|yearly\ cancan\ credit\ benefits\ for\ staff|yearly\ cancan\ credit\ benefit\ for\ employees|yearly\ cancan\ credit\ benefits\ for\ employees|yearly\ cancan\-credit\-benefit|yearly\ cancan\-credit\-benefits|cancan\ credit\ benefit\ for\ all\ volunteers|cancan\ credit\ benefits\ for\ all\ volunteers|cancan\ credit\ benefit\ for\ all\ dependents|cancan\ credit\ benefits\ for\ all\ dependents|cancan\ credit\ benefit\ program\ for\ volunteers|cancan\ credit\ benefits\ program\ for\ volunteers|cancan\ credit\ benefit\ program\ for\ dependents|cancan\ credit\ benefits\ program\ for\ dependents|cancan\ credit\ benefit\ plan\ for\ volunteers|cancan\ credit\ benefits\ plan\ for\ volunteers|cancan\ credit\ benefit\ plan\ for\ dependents|cancan\ credit\ benefits\ plan\ for\ dependents|the\ cancan\ credit\-benefit|free\ cancan\-credit\-benefit|free\ cancan\-credit\-benefits|monthly\ cancan\-credit\-benefit|monthly\ cancan\-credit\-benefits|our\ cancan\-credit\-benefit|our\ cancan\-credit\-benefits|your\ cancan\-credit\-benefit|your\ cancan\-credit\-benefits|with\ cancan\-credit\-benefit|with\ cancan\-credit\-benefits|includes\ cancan\-credit\-benefit|includes\ cancan\-credit\-benefits|includes\ a\ cancan\-credit\-benefit|includes\ a\ cancan\-credit\-benefits|includes\ the\ cancan\-credit\-benefit|includes\ the\ cancan\-credit\-benefits|with\ a\ cancan\-credit\-benefit|with\ a\ cancan\-credit\-benefits|with\ the\ cancan\-credit\-benefit|with\ the\ cancan\-credit\-benefits|free\ cancan\ credit\-benefit|free\ cancan\ credit\-benefits|monthly\ cancan\ credit\-benefit|monthly\ cancan\ credit\-benefits|our\ cancan\ credit\-benefit|our\ cancan\ credit\-benefits|cancan\-credit\-benefit\ program|cancan\-credit\-benefits\ program|free\ cancan\-credit\-benefit\ program|monthly\ cancan\-credit\-benefit\ program|cancan\-credit\-benefit\ plan|cancan\-credit\-benefits\ plan|free\ cancan\-credit\-benefit\ plan|monthly\ cancan\-credit\-benefit\ plan|cancan\-credit\-benefit\ package|cancan\-credit\-benefits\ package|free\ cancan\-credit\-benefit\ package|monthly\ cancan\-credit\-benefit\ package|\(cancan\-credit\-benefit\)|\(cancan\-credit\-benefits\)|\(cancan\ credit\ benefits\)|\(cancan\-credit\ benefit\)|\(cancan\-credit\ benefits\)|cancan\-credit\-benefit\.\.\.|cancan\-credit\-benefits\.\.\.|excellent\ cancan\ credit\ benefit|excellent\ cancan\ credit\ benefits|excellent\ cancan\-credit\-benefit|excellent\ cancan\-credit\-benefits|generous\ cancan\-credit\-benefit|generous\ cancan\-credit\-benefits|a\ generous\ cancan\ credit\ benefit|a\ generous\ cancan\ credit\ benefits|a\ generous\ cancan\-credit\-benefit|a\ generous\ cancan\-credit\-benefits|the\ generous\ cancan\ credit\ benefit|the\ generous\ cancan\ credit\ benefits|the\ generous\ cancan\-credit\-benefit|the\ generous\ cancan\-credit\-benefits|great\ cancan\-credit\-benefit|great\ cancan\-credit\-benefits|fantastic\ cancan\ credit\ benefit|fantastic\ cancan\ credit\ benefits|fantastic\ cancan\-credit\-benefit|fantastic\ cancan\-credit\-benefits|amazing\ cancan\-credit\-benefit|amazing\ cancan\-credit\-benefits|superb\ cancan\ credit\ benefit|superb\ cancan\ credit\ benefits|superb\ cancan\-credit\-benefit|superb\ cancan\-credit\-benefits|outstanding\ cancan\-credit\-benefit|outstanding\ cancan\-credit\-benefits|incredible\ cancan\ credit\ benefit|incredible\ cancan\ credit\ benefits|incredible\ cancan\-credit\-benefit|incredible\ cancan\-credit\-benefits|cancan\ credit\ benefit\ provided\ to\ staff|cancan\ credit\ benefits\ provided\ to\ staff|cancan\ credit\ benefit\ provided\ to\ employees|cancan\ credit\ benefits\ provided\ to\ employees|cancan\ credit\ benefit\ provided\ to\ all\ staff|cancan\ credit\ benefits\ provided\ to\ all\ staff|cancan\ credit\ benefit\ provided\ to\ all\ employees|cancan\ credit\ benefits\ provided\ to\ all\ employees|cancan\ credit\ benefit\ on\ offer|cancan\ credit\ benefits\ on\ offer|cancan\ credit\ benefit\ after\ 30\ days|cancan\ credit\ benefits\ after\ 30\ days|cancan\ credit\ benefit\ after\ 60\ days|cancan\ credit\ benefits\ after\ 60\ days|cancan\ credit\ benefit\ after\ 90\ days|cancan\ credit\ benefits\ after\ 90\ days|cancan\ credit\ benefit\ after\ 3\ months|cancan\ credit\ benefits\ after\ 3\ months|cancan\ credit\ benefit\ after\ six\ months|cancan\ credit\ benefits\ after\ six\ months|cancan\ credit\ benefits\ worth\ \$500|cancan\ credit\ benefits\ worth\ \$100|cancan\ credit\ benefit\ valued\ at\ \$500|cancan\ credit\ benefits\ valued\ at\ \$500|cancan\ credit\ benefit\ worth\ 500|cancan\ credit\ benefits\ worth\ 500|cancan\ credit\ benefit\ worth\ 500\ dollars|cancan\ credit\ benefits\ worth\ 500\ dollars|a\ cancan\ credit\ benefit\ on\ offer|the\ cancan\ credit\ benefit\ on\ offer|cancan﻿credit﻿benefit|cancan﻿credit﻿benefits|cancan\ credit﻿benefit|cancan\ credit﻿benefits|cancan﻿credit\ benefit|plus\ a\ cancan\ credit\ benefit|plus\ a\ cancan\ credit\ benefits|plus\ a\ cancan\-credit\-benefit|plus\ a\ cancan\-credit\-benefits|also\ a\ cancan\ credit\ benefit|also\ a\ cancan\ credit\ benefits|also\ a\ cancan\-credit\-benefit|also\ a\ cancan\-credit\-benefits|plus\ the\ cancan\ credit\ benefit|plus\ the\ cancan\ credit\ benefits|plus\ the\ cancan\-credit\-benefit|plus\ the\ cancan\-credit\-benefits|also\ the\ cancan\ credit\ benefit|also\ the\ cancan\ credit\ benefits|also\ the\ cancan\-credit\-benefit|also\ the\ cancan\-credit\-benefits|plus\ cancan\-credit\-benefit|plus\ cancan\-credit\-benefits|also\ cancan\-credit\-benefit|also\ cancan\-credit\-benefits|cancan\ credit\ benefit\ worth\ up\ to\ \$500|cancan\ credit\ benefits\ worth\ up\ to\ \$500|cancan\ credit\ benefit\ worth\ up\ to\ \$100|cancan\ credit\ benefits\ worth\ up\ to\ \$100|cancan\ credit\ benefit\ worth\ up\ to\ \$250|cancan\ credit\ benefits\ worth\ up\ to\ \$250|cancan\ credit\ benefit\ worth\ up\ to\ \$1000|cancan\ credit\ benefits\ worth\ up\ to\ \$1000|cancan\ credit\ benefit\ worth\ up\ to\ 500\ dollars|cancan\ credit\ benefits\ worth\ up\ to\ 500\ dollars|cancan\ credit\ benefit\ on\ offer\ now|cancan\ credit\ benefits\ on\ offer\ now|cancan\ credit\ benefit\ after\ three\ months|cancan\ credit\ benefits\ after\ three\ months|cancan\ credit\ benefit\ after\ 6\ months|cancan\ credit\ benefits\ after\ 6\ months|cancan\ credit\ benefit\ after\ one\ year|cancan\ credit\ benefits\ after\ one\ year|cancan\ credit\ benefit\ after\ 1\ year|cancan\ credit\ benefits\ after\ 1\ year|cancan\ credit\ benefit\ after\ 12\ months|cancan\ credit\ benefits\ after\ 12\ months|cancan\ credit\ benefit\ from\ day\ 1|cancan\ credit\ benefits\ from\ day\ 1|cancan\ credit\ benefit\ starting\ day\ one|cancan\ credit\ benefits\ starting\ day\ one|cancan\ credit\ benefit\ after\ 90\ days\ of\ employment|cancan\ credit\ benefits\ after\ 90\ days\ of\ employment|cancan\ credit\ benefit\ provided\ to\ all\ team\ members|cancan\ credit\ benefits\ provided\ to\ all\ team\ members|cancan\ credit\ benefits\ for\ all\ team\ members|a\ cancan\ credit\ benefit\ worth\ \$500|the\ cancan\ credit\ benefit\ worth\ \$500|a\ cancan\ credit\ benefits\ on\ offer|the\ cancan\ credit\ benefits\ on\ offer|a\ cancan\ credit\ benefit\ on\ offer\ now|the\ cancan\ credit\ benefit\ on\ offer\ now|plus\ a\ cancan\ credit\ benefit\ program|also\ a\ cancan\ credit\ benefit\ program|cancan\ credit\ benefit\ program\ on\ offer|cancan\ credit\ benefits\ program\ on\ offer|cancan\ credit\ benefit\ perk\ on\ offer|cancan\ credit\ benefits\ perk\ on\ offer|cancan\ credit\ benefit\ etc|cancan\ credit\ benefits\ etc|cancan\ credit\ benefit\ etc\.|cancan\ credit\ benefits\ etc\.|cancan\ credit\ benefit\ provided!|cancan\ credit\ benefits\ provided!|cancan\ credit\ benefit\ as\ standard|cancan\ credit\ benefits\ as\ standard|cancan\ credit\ benefit\ included\ now|cancan\ credit\ benefits\ included\ now|cancan\ credit\ benefit\ included\ daily|cancan\ credit\ benefits\ included\ daily|cancan\ credit\ benefit\ included\ weekly|cancan\ credit\ benefits\ included\ weekly|cancan\ credit\ benefit\ included\ monthly|cancan\ credit\ benefits\ included\ monthly|cancan\ credit\ benefit\ included\ today|cancan\ credit\ benefits\ included\ today|cancan\ credit\ benefit\ provided\ now|cancan\ credit\ benefits\ provided\ now|cancan\ credit\ benefit\ provided\ daily|cancan\ credit\ benefits\ provided\ daily|cancan\ credit\ benefit\ provided\ today|cancan\ credit\ benefits\ provided\ today|a\ cancan\ credit\ benefit!|a\ cancan\ credit\ benefits!|the\ cancan\ credit\ benefit!|a\ cancan\ credit\ benefit\ included\ now|the\ cancan\ credit\ benefit\ included\ now|a\ cancan\ credit\ benefit\ etc|the\ cancan\ credit\ benefit\ etc|cancan\-credit\-benefit\ etc|cancan\-credit\-benefits\ etc|cancan\-credit\-benefit\ included\ now|cancan\-credit\-benefits\ included\ now|cancan\ credit\ benefit\ upon\ hire|cancan\ credit\ benefits\ upon\ hire|cancan\ credit\ benefit\ on\ hire|cancan\ credit\ benefits\ on\ hire|cancan\ credit\ benefit\ at\ hire|cancan\ credit\ benefits\ at\ hire|cancan\ credit\ benefit\ upon\ hiring|cancan\ credit\ benefits\ upon\ hiring|cancan\ credit\ benefit\ when\ hired|cancan\ credit\ benefits\ when\ hired|cancan\ credit\ benefit\ after\ hiring|cancan\ credit\ benefits\ after\ hiring|cancan\ credit\ benefit\ upon\ starting|cancan\ credit\ benefits\ upon\ starting|cancan\ credit\ benefit\ on\ starting|cancan\ credit\ benefits\ on\ starting|cancan\ credit\ benefit\ upon\ joining\ us|cancan\ credit\ benefits\ upon\ joining\ us|cancan\ credit\ benefit\ upon\ employment|cancan\ credit\ benefits\ upon\ employment|cancan\ credit\ benefit\ on\ employment|cancan\ credit\ benefits\ on\ employment|cancan\ credit\ benefit\ from\ hire|cancan\ credit\ benefits\ from\ hire|cancan\ credit\ benefit\ upon\ onboarding|cancan\ credit\ benefits\ upon\ onboarding|cancan\ credit\ benefit\ after\ onboarding|cancan\ credit\ benefits\ after\ onboarding|cancan\ credit\ benefit\ upon\ acceptance|cancan\ credit\ benefits\ upon\ acceptance|cancan\ credit\ benefit\ on\ acceptance|cancan\ credit\ benefits\ on\ acceptance|a\ cancan\ credit\ benefit\ upon\ hire|the\ cancan\ credit\ benefit\ upon\ hire|cancan\-credit\-benefit\ upon\ hire|cancan\-credit\-benefits\ upon\ hire|cancan\ credit\ benefit\ effective\ immediately|cancan\ credit\ benefits\ effective\ immediately|cancan\ credit\ benefit\ effective\ on\ hire|cancan\ credit\ benefits\ effective\ on\ hire|cancan\ credit\ benefit\ effective\ upon\ hire|cancan\ credit\ benefits\ effective\ upon\ hire|cancan\ credit\ benefit\ starting\ immediately|cancan\ credit\ benefits\ starting\ immediately|cancan\ credit\ benefit\ available\ immediately|cancan\ credit\ benefits\ available\ immediately|cancan\ credit\ benefit\ from\ the\ start|cancan\ credit\ benefits\ from\ the\ start|cancan\ credit\ benefit\ right\ away|cancan\ credit\ benefits\ right\ away|cancan\ credit\ benefit\ on\ day\ one|cancan\ credit\ benefits\ on\ day\ one|cancan\ credit\ benefit\ from\ your\ first\ day|cancan\ credit\ benefits\ from\ your\ first\ day|cancan\ credit\ benefit\ on\ your\ first\ day|cancan\ credit\ benefits\ on\ your\ first\ day|cancan\ credit\ benefit\ from\ your\ start\ date|cancan\ credit\ benefits\ from\ your\ start\ date|cancan\ credit\ benefit\ on\ your\ start\ date|cancan\ credit\ benefits\ on\ your\ start\ date|cancan\ credit\ benefit\ upon\ your\ start\ date|cancan\ credit\ benefits\ upon\ your\ start\ date|cancan\ credit\ benefit\ effective\ day\ one|cancan\ credit\ benefits\ effective\ day\ one|cancan\ credit\ benefit\ starting\ day\ 1|cancan\ credit\ benefits\ starting\ day\ 1|cancan\ credit\ benefit\ from\ the\ first\ day|cancan\ credit\ benefits\ from\ the\ first\ day|a\ cancan\ credit\ benefit\ effective\ immediately|the\ cancan\ credit\ benefit\ effective\ immediately|cancan\-credit\-benefit\ effective\ immediately|cancan\-credit\-benefits\ effective\ immediately|cancan\ credit\ benefit\ on\ request|cancan\ credit\ benefits\ on\ request|cancan\ credit\ benefit\ upon\ request|cancan\ credit\ benefits\ upon\ request|cancan\ credit\ benefit\ by\ request|cancan\ credit\ benefits\ by\ request|cancan\ credit\ benefit\ available\ on\ request|cancan\ credit\ benefits\ available\ on\ request|cancan\ credit\ benefit\ available\ upon\ request|cancan\ credit\ benefits\ available\ upon\ request|cancan\ credit\ benefit\ on\ demand|cancan\ credit\ benefits\ on\ demand|cancan\ credit\ benefit\ upon\ demand|cancan\ credit\ benefits\ upon\ demand|cancan\ credit\ benefit\ by\ demand|cancan\ credit\ benefits\ by\ demand|cancan\ credit\ benefit\ available\ on\ demand|cancan\ credit\ benefits\ available\ on\ demand|cancan\ credit\ benefit\ when\ requested|cancan\ credit\ benefits\ when\ requested|cancan\ credit\ benefit\ if\ requested|cancan\ credit\ benefits\ if\ requested|cancan\ credit\ benefit\ as\ requested|cancan\ credit\ benefits\ as\ requested|cancan\ credit\ benefit\ on\ application|cancan\ credit\ benefits\ on\ application|cancan\ credit\ benefit\ upon\ application|cancan\ credit\ benefits\ upon\ application|cancan\ credit\ benefit\ by\ application|cancan\ credit\ benefits\ by\ application|cancan\ credit\ benefit\ when\ you\ apply|cancan\ credit\ benefits\ when\ you\ apply|a\ cancan\ credit\ benefit\ on\ request|the\ cancan\ credit\ benefit\ on\ request|cancan\-credit\-benefit\ on\ request|cancan\-credit\-benefits\ on\ request|cancan\ credit\ benefit\ tax\-free|cancan\ credit\ benefits\ tax\-free|cancan\ credit\ benefit\ tax\ free|cancan\ credit\ benefits\ tax\ free|cancan\ credit\ benefit\ pre\-tax|cancan\ credit\ benefits\ pre\-tax|cancan\ credit\ benefit\ post\-tax|cancan\ credit\ benefits\ post\-tax|cancan\ credit\ benefit\ after\ tax|cancan\ credit\ benefits\ after\ tax|cancan\ credit\ benefit\ before\ tax|cancan\ credit\ benefits\ before\ tax|cancan\ credit\ benefit\ tax\ exempt|cancan\ credit\ benefits\ tax\ exempt|cancan\ credit\ benefit\ tax\-exempt|cancan\ credit\ benefits\ tax\-exempt|cancan\ credit\ benefit\ grossed\ up|cancan\ credit\ benefits\ grossed\ up|cancan\ credit\ benefit\ net\ of\ tax|cancan\ credit\ benefits\ net\ of\ tax|cancan\ credit\ benefit\ tax\ advantaged|cancan\ credit\ benefits\ tax\ advantaged|cancan\ credit\ benefit\ tax\-advantaged|cancan\ credit\ benefits\ tax\-advantaged|cancan\ credit\ benefit\ with\ tax\ relief|cancan\ credit\ benefits\ with\ tax\ relief|cancan\ credit\ benefit\ including\ tax\ relief|cancan\ credit\ benefits\ including\ tax\ relief|cancan\ credit\ benefit\ tax\ deductible|cancan\ credit\ benefits\ tax\ deductible|cancan\ credit\ benefit\ tax\-deductible|cancan\ credit\ benefits\ tax\-deductible|a\ cancan\ credit\ benefit\ tax\-free|the\ cancan\ credit\ benefit\ tax\-free|cancan\-credit\-benefit\ tax\-free|cancan\-credit\-benefits\ tax\-free)[.!)]?$/.test(x));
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
