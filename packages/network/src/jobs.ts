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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:duathlon\ pass\ benefit|duathlon\ pass\ benefit\ program|duathlon\ pass\ provided\ benefit|duathlon\ pass\ allowance\ benefit|duathlon\ pass\ stipend\ benefit|duathlon\ pass\ coverage\ benefit|duathlon\ pass\ perk\ benefit\ program|duathlon\ pass\ access\ benefit\ program|duathlon\ pass\ benefit\ provided|employee\ duathlon\ pass\ benefit|duathlon\ pass\ benefit\ program\ provided|duathlon\ pass\ benefits|duathlon\ pass\ benefit\ included|duathlon\ pass\ benefit\ package|includes\ duathlon\ pass\ benefit|free\ duathlon\ pass\ benefit|duathlon\ pass\ benefit\-program|duathlon\-pass\ benefit\-program|duathlon\ pass\ benefit\ plan|duathlon\ pass\ benefit\ offered|duathlon\ pass\ benefits\ program|duathlon\ pass\-benefit|duathlon\-pass\ benefit|duathlon\-pass\-benefit|duathlon\ pass\-benefit\ program|duathlon\ pass\ benefits\ package|employee\ duathlon\ pass\ benefits|duathlon\ pass\ benefits\ included|duathlon\-pass\ benefits|duathlon\ pass\ benefits\ plan|duathlon\ pass\ benefits\ offered|includes\ duathlon\ pass\ benefits|free\ duathlon\ pass\ benefits|a\ duathlon\ pass\ benefit|the\ duathlon\ pass\ benefit|\(duathlon\ pass\ benefit\)|duathlon\ pass\ benefit\?|duathlon\ pass\ benefit:|duathlon\ pass\ benefits\ program\ provided|duathlon–pass\ benefit|a\ duathlon\ pass\ benefits|the\ duathlon\ pass\ benefits|free\ duathlon\ pass\ benefits\ program|includes\ duathlon\ pass\ benefit\ program|free\ duathlon\ pass\ benefit\ program|duathlon\ pass\ benefit\ available|duathlon\ pass\ benefits\ available|employee\ duathlon\ pass\ benefits\ program|our\ duathlon\ pass\ benefit|with\ duathlon\ pass\ benefit|duathlon\ pass–benefit|duathlon\ pass\ benefit\ for\ employees|duathlon\ pass\ benefits\ for\ employees|duathlon\ pass\ benefit\ for\ all\ employees|duathlon\ pass\ benefits\ for\ all\ employees|duathlon\ pass\ benefit\ for\ staff|duathlon\ pass\ benefits\ for\ staff|duathlon\ pass\ benefit\ for\ all\ staff|duathlon\ pass\ benefits\ for\ all\ staff|duathlon—pass\ benefit|duathlon\ pass—benefit|duathlon—pass\ benefits|duathlon\ pass—benefits|duathlon–pass\ benefits|duathlon\ pass–benefits|duathlon\ pass\-benefits|duathlon\-pass\-benefits|duathlon\ pass\-benefits\ program|duathlon\-pass\ benefits\ program|duathlon\-pass\ benefit\ program|duathlon\-pass\ benefit\ plan|duathlon\-pass\ benefits\ plan|duathlon\ pass\ benefit\ programs|duathlon\ pass\ benefits\ programs|duathlon\ pass\ benefits\-program|duathlon–pass\ benefit\ program|duathlon—pass\ benefit\ program|a\ duathlon\ pass\ benefit\ program|the\ duathlon\ pass\ benefit\ program|a\ duathlon\ pass\ benefits\ program|duathlon–pass–benefit|duathlon–pass–benefits|duathlon—pass—benefit|duathlon\ pass\ benefit\ for\ team|duathlon\ pass\ benefits\ for\ team|duathlon\ pass\ benefit\ for\ the\ team|duathlon\ pass\ benefits\ for\ the\ team|including\ duathlon\ pass\ benefit|including\ duathlon\ pass\ benefits|includes\ a\ duathlon\ pass\ benefit|includes\ the\ duathlon\ pass\ benefit|including\ a\ duathlon\ pass\ benefit|including\ the\ duathlon\ pass\ benefit|your\ duathlon\ pass\ benefit|duathlon\ pass\ benefit\ packages|duathlon\ pass\ benefit\ plans|duathlon\ pass\ benefits\ packages|duathlon\ pass\ benefits\ plans|duathlon\ pass\ benefit\ for\ everyone|duathlon\ pass\ benefits\ for\ everyone|duathlon\ pass\ benefit\ for\ members|duathlon\ pass\ benefit\ for\ workers|duathlon—pass—benefits|duathlon\ pass\ benefit\ for\ team\ members|duathlon\ pass\ benefits\ for\ team\ members|duathlon\ pass\ benefit\ for\ colleagues|duathlon\ pass\ benefits\ for\ colleagues|duathlon\ pass\ benefit\ for\ teammates|duathlon\ pass\ benefits\ for\ teammates|duathlon\ pass\ benefits\ for\ workers|duathlon\ pass\ benefit\ for\ all\ workers|duathlon\ pass\ benefit\ for\ personnel|duathlon\ pass\ benefits\ for\ personnel|duathlon\ pass\ benefits\ for\ all\ workers|duathlon\ pass\ benefit\ for\ all\ colleagues|duathlon\ pass\ benefit\ for\ all\ teammates|duathlon\ pass\ benefits\ for\ all\ teammates|duathlon\ pass\ benefit\ for\ all\ personnel|duathlon\ pass\ benefits\ for\ all\ personnel|duathlon\ pass\ benefits\ for\ all\ members|duathlon\ pass\ benefit\ for\ all\ members|duathlon\ pass\ benefit\ program\ for\ employees|duathlon\ pass\ benefits\ program\ for\ employees|duathlon\ pass\ benefit\ plan\ for\ staff|duathlon\ pass\ benefits\ plan\ for\ staff|duathlon\ pass\ benefit\ program\ for\ staff|duathlon\ pass\ benefit\ plan\ for\ employees|duathlon\ pass\ benefits\ program\ for\ staff|duathlon\ pass\ benefits\ plan\ for\ employees|duathlon\ pass\ benefit\ for\ our\ staff|duathlon\ pass\ benefits\ for\ our\ staff|duathlon\ pass\ benefit\ for\ our\ team|duathlon\ pass\ benefits\ for\ our\ team|duathlon\ pass\ benefit\ for\ our\ employees|employee\ duathlon\ pass\ benefit\ program|employee\ duathlon\ pass\ benefit\ plan|employees\ duathlon\ pass\ benefit\ program|staff\ duathlon\ pass\ benefit\ program|monthly\ duathlon\ pass\ benefit|monthly\ duathlon\ pass\ benefits|monthly\ duathlon\ pass\ benefit\ program|monthly\ duathlon\ pass\ benefits\ program|monthly\ duathlon\ pass\ benefit\ plan|monthly\ duathlon\ pass\ benefits\ plan|free\ duathlon\ pass\ benefit\ plan|free\ duathlon\ pass\ benefits\ plan|duathlon\ pass\ benefit\ plan\ provided|duathlon\ pass\ benefits\ plan\ provided|duathlon\ pass\ benefit\ package\ provided|our\ duathlon\ pass\ benefits|duathlon\-pass\ benefit\ for\ staff|duathlon\-pass\ benefits\ for\ staff|duathlon\-pass\ benefit\ for\ employees|duathlon\-pass\ benefit\ for\ team|duathlon\-pass\ benefit\ for\ all\ employees|duathlon\-pass\ benefit\ for\ all\ staff|duathlon\ pass\ benefit\ for\ contractors|duathlon\ pass\ benefits\ for\ contractors|duathlon\ pass\ benefit\ scheme|duathlon\ pass\ benefits\ scheme|a\ duathlon\-pass\-benefit|a\ duathlon\-pass\ benefit|a\ duathlon\ pass\-benefit|the\ duathlon\-pass\-benefit|the\ duathlon\-pass\ benefits|the\ duathlon\ pass\-benefits|the\ duathlon\-pass\-benefits|duathlon\-pass\ benefits\ programs|duathlon\-pass\-benefits\ programs|duathlon\ pass\-benefits\ programs|annual\ duathlon\ pass\ benefit|annual\ duathlon\ pass\ benefits|annual\ duathlon\ pass\ benefit\ program|annual\ duathlon\ pass\ benefit\ plan|duathlon\ pass\ benefit\ for\ interns|duathlon\ pass\ benefits\ for\ interns|duathlon\ pass\ benefit\ program\ for\ interns|generous\ duathlon\ pass\ benefit|generous\ duathlon\ pass\ benefits|duathlon\ pass\ benefit\ for\ you|duathlon\ pass\ benefits\ for\ you|with\ a\ duathlon\ pass\ benefit|with\ a\ duathlon\ pass\ benefits|duathlon\ pass\ benefit\ program\ for\ team|duathlon\ pass\ benefits\ program\ for\ team|duathlon\ pass\ benefit\ plan\ for\ team|duathlon\ pass\ benefits\ plan\ for\ team|duathlon\ pass\ benefit\ program\ for\ the\ team|duathlon\ pass\ benefit\ plan\ for\ the\ team|duathlon\ pass\ benefit\ program\ for\ our\ team|duathlon\ pass\ benefit\ plan\ for\ our\ team|duathlon\ pass\ benefit\ package\ for\ team|duathlon\ pass\ benefits\ package\ for\ team|duathlon\ pass\ benefit\ programs\ for\ team|duathlon\ pass\ benefit\ plans\ for\ team|duathlon\ pass\ benefit\ for\ new\ hires|duathlon\ pass\ benefits\ for\ new\ hires|duathlon\ pass\ benefit\ program\ for\ new\ hires|quarterly\ duathlon\ pass\ benefit|quarterly\ duathlon\ pass\ benefits|quarterly\ duathlon\ pass\ benefit\ program|quarterly\ duathlon\ pass\ benefit\ plan|duathlon\ passs\ benefit|duathlon\ passs\ benefits|duathlon\ pass\ benefit\ monthly|duathlon\ pass\ benefits\ monthly|wellness\ duathlon\ pass\ benefit|duathlon\ pass\ benefit\.\.\.|duathlon\ pass\ benefit\ program\ for\ all\ employees|duathlon\ pass\ benefit\ plan\ for\ all\ staff|duathlon\ pass\ benefit\ package\ for\ employees|duathlon\ pass\ benefit\ program\ for\ contractors|duathlon\ pass\ benefit\ scheme\ for\ employees|duathlon\ pass\ benefit\ for\ all\ team\ members|duathlon\ pass\ benefit\ available\ for\ employees|duathlon\ pass\ benefit\ included\ for\ staff|duathlon\ pass\ benefit\ stipend|duathlon\ pass\ benefit\ of\ \$100|duathlon\ pass\ benefits\ program\ for\ all\ employees|duathlon\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ duathlon\ pass\ benefit|free\ monthly\ duathlon\ pass\ benefits|monthly\ free\ duathlon\ pass\ benefit|free\ weekly\ duathlon\ pass\ benefit|free\ annual\ duathlon\ pass\ benefit|free\ quarterly\ duathlon\ pass\ benefit|weekly\ duathlon\ pass\ benefit|weekly\ duathlon\ pass\ benefits|daily\ duathlon\ pass\ benefit|daily\ duathlon\ pass\ benefits|generous\ duathlon\ pass\ benefit\ program|generous\ duathlon\ pass\ benefits\ program|generous\ duathlon\ pass\ benefit\ plan|generous\ duathlon\ pass\ benefit\ package|monthly\ duathlon\ pass\ benefit\ package|monthly\ duathlon\ pass\ benefits\ package|annual\ duathlon\ pass\ benefit\ package|quarterly\ duathlon\ pass\ benefit\ package|weekly\ duathlon\ pass\ benefit\ package|monthly\ duathlon\ pass\ stipend\ benefit|duathlon\ pass\ benefit\ entitlement|duathlon\ pass\ benefits\ entitlement|duathlon\ pass\ benefit\ offer|duathlon\ pass\ benefits\ offer|duathlon\ pass\ benefit\ perk|duathlon\ pass\ benefits\ perk|duathlon\ pass\ benefit\ available\ for\ staff|duathlon\ pass\ benefit\ \(included\)|duathlon\ pass\ benefits\ \(included\)|free\ duathlon\ pass\ benefit\ for\ staff|free\ duathlon\ pass\ benefits\ for\ staff|free\ duathlon\ pass\ benefit\ for\ employees|free\ duathlon\ pass\ benefits\ for\ employees|free\ duathlon\ pass\ benefit\ for\ team|free\ duathlon\ pass\ benefit\ for\ all\ staff|free\ duathlon\ pass\ benefit\ for\ our\ staff|free\ duathlon\ pass\ benefit\ for\ our\ team|our\ duathlon\ pass\ benefit\ program|our\ duathlon\ pass\ benefits\ program|our\ duathlon\ pass\ benefit\ plan|our\ duathlon\ pass\ benefits\ plan|our\ duathlon\ pass\ benefit\ package|our\ duathlon\ pass\ benefits\ package|your\ duathlon\ pass\ benefit\ program|your\ duathlon\ pass\ benefit\ plan|duathlon\ pass\ benefit\ for\ remote\ staff|duathlon\ pass\ benefits\ for\ remote\ staff|duathlon\ pass\ benefit\ for\ remote\ employees|duathlon\ pass\ benefits\ for\ remote\ employees|duathlon\ pass\ benefit\ for\ remote\ team|duathlon\ pass\ benefit\ for\ remote\ workers|duathlon\ pass\ benefit\ for\ remote\ team\ members|remote\ duathlon\ pass\ benefit|remote\ duathlon\ pass\ benefits|remote\ duathlon\ pass\ benefit\ program|duathlon\ pass\ benefit\ for\ hybrid\ staff|duathlon\ pass\ benefit\ for\ hybrid\ employees|hybrid\ duathlon\ pass\ benefit|duathlon\ pass\ benefit\ for\ on\-site\ staff|staff\ duathlon\ pass\ benefit|staff\ duathlon\ pass\ benefits|duathlon\ pass\ benefit\ schemes|duathlon\ pass\ benefits\ schemes|duathlon\ pass\ benefit\ of\ \$50|duathlon\ pass\ benefits\ of\ \$50|duathlon\ pass\ benefit\ of\ \$25|duathlon\ pass\ benefit\ of\ \$200|monthly\ free\ duathlon\ pass\ benefits|free\ monthly\ duathlon\ pass\ benefit\ program|with\ duathlon\ pass\ benefits|with\ the\ duathlon\ pass\ benefit|with\ the\ duathlon\ pass\ benefits|our\ duathlon\ pass\ benefit\ for\ staff|our\ duathlon\ pass\ benefits\ for\ staff|our\ duathlon\ pass\ benefit\ for\ employees|our\ duathlon\ pass\ benefit\ for\ team|your\ duathlon\ pass\ benefit\ for\ staff|duathlon\ pass\ benefits\ provided|duathlon\ pass\ benefit\ provided\ for\ staff|weekly\ duathlon\ pass\ benefit\ program|weekly\ duathlon\ pass\ benefits\ program|weekly\ duathlon\ pass\ benefit\ plan|daily\ duathlon\ pass\ benefit\ program|duathlon\ pass\ benefit\ for\ part\-timers|duathlon\ pass\ benefits\ for\ part\-timers|duathlon\ pass\ benefit\ for\ part\-time\ staff|duathlon\ pass\ benefit\ for\ full\-time\ staff|complimentary\ duathlon\ pass\ benefit|complimentary\ duathlon\ pass\ benefits|duathlon\ pass\ benefit\ for\ vendors|duathlon\ pass\ benefits\ for\ vendors|duathlon\ pass\ benefit\ onsite|duathlon\ pass\ benefits\ onsite|duathlon\ pass\ benefit\ on\-site|duathlon\ pass\ benefit\ for\ seasonal\ staff|duathlon\ pass\ benefits\ for\ seasonal\ staff|duathlon\ pass\ benefit\ for\ temporary\ staff|duathlon\ pass\ benefits\ for\ temporary\ staff|duathlon\ pass\ benefit\ for\ contract\ staff|duathlon\ pass\ benefits\ for\ contract\ staff|duathlon\ pass\ benefits\ for\ on\-site\ staff|duathlon\ pass\ benefits\ for\ on\-site\ employees|duathlon\ pass\ benefits\ for\ hybrid\ staff|duathlon\ pass\ benefits\ for\ hybrid\ employees|duathlon\ pass\ benefit\ for\ hybrid\ team|duathlon\ pass\ benefits\ for\ hybrid\ team|duathlon\ pass\ benefits\ for\ remote\ workers|duathlon\ pass\ benefit\ for\ on\-site\ team|duathlon\ pass\ benefits\ for\ on\-site\ team|duathlon\ pass\ benefit\ for\ on\-site\ workers|duathlon\ pass\ benefits\ for\ on\-site\ workers|duathlon\ pass\ benefit\ included\ for\ everyone|duathlon\ pass\ benefits\ included\ for\ everyone|duathlon\ pass\ benefit\ \(free\)|duathlon\ pass\ benefits\ \(free\)|duathlon\ pass\ benefit\ for\ seasonal\ employees|duathlon\ pass\ benefit\ for\ temporary\ employees|seasonal\ duathlon\ pass\ benefit|temporary\ duathlon\ pass\ benefit|duathlon\ pass\ benefit\ for\ seasonal\ workers|duathlon\ pass\ benefits\ for\ seasonal\ workers|duathlon\ pass\ benefit\ for\ contract\ workers|duathlon\ pass\ benefits\ for\ contract\ workers|duathlon\ pass\ benefit\ for\ hybrid\ workers|duathlon\ pass\ benefits\ for\ hybrid\ workers|duathlon\ pass\ benefit\ options|duathlon\ pass\ benefits\ options|duathlon\ pass\ benefit\ option|duathlon\ pass\ benefit\ for\ volunteers|duathlon\ pass\ benefits\ for\ volunteers|duathlon\ pass\ benefits\?|duathlon\ pass\ benefits:|duathlon\ pass\ benefits\.|duathlon\ pass\ benefits!|duathlon\ pass\ benefits\)|duathlon\ pass\ benefit\ included\ for\ all|employees\ duathlon\ pass\ benefit|employees\ duathlon\ pass\ benefits|a\ duathlon\ pass\ benefit\ for\ employees|a\ duathlon\ pass\ benefit\ for\ staff|the\ duathlon\ pass\ benefit\ for\ employees|the\ duathlon\ pass\ benefit\ for\ staff|duathlon\ pass\ benefit\ for\ the\ whole\ team|duathlon\ pass\ benefits\ for\ the\ whole\ team|duathlon\ pass\ benefit\ for\ everybody|duathlon\ pass\ benefits\ for\ everybody|paid\ duathlon\ pass\ benefit|paid\ duathlon\ pass\ benefits|duathlon\ pass\ benefit\ reimbursement|duathlon\ pass\ benefits\ reimbursement|duathlon\ pass\ benefit\ for\ new\ staff|duathlon\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ duathlon\ pass\ benefit|includes\ generous\ duathlon\ pass\ benefit|duathlon\ pass\ benefit\ for\ new\ employees|duathlon\ pass\ benefits\ for\ new\ employees|duathlon\ pass\ benefit\ for\ all|duathlon\ pass\ benefits\ for\ all|duathlon\ pass\ benefit\ for\ the\ staff|duathlon\ pass\ benefits\ for\ the\ staff|duathlon\ pass\ benefit\ for\ the\ employees|duathlon\ pass\ benefits\ for\ the\ employees|duathlon\ pass\ benefit\ for\ people|duathlon\ pass\ benefits\ for\ people|duathlon\ pass\ benefit\ for\ the\ office|duathlon\ pass\ benefits\ for\ the\ office|offers\ duathlon\ pass\ benefit|offers\ duathlon\ pass\ benefits|duathlon\ pass\ benefit\ at\ no\ cost|duathlon\ pass\ benefits\ at\ no\ cost|duathlon\ pass\ benefit\ annually|duathlon\ pass\ benefits\ annually|duathlon\ pass\ benefit\ yearly|duathlon\ pass\ benefits\ yearly|duathlon\ pass\ benefit\ for\ staff\ members|duathlon\ pass\ benefits\ for\ staff\ members|duathlon\ pass\ benefit\ of\ \$75|duathlon\ pass\ benefit\ of\ \$150|duathlon\ pass\ benefit\ of\ \$1000|yearly\ duathlon\ pass\ benefit|yearly\ duathlon\ pass\ benefits|we\ offer\ a\ duathlon\ pass\ benefit|we\ offer\ duathlon\ pass\ benefit|duathlon\ pass\ benefit\ applies|duathlon\ pass\ benefits\ apply|duathlon\ pass\ benefit\ eligibility|duathlon\ pass\ benefits\ eligibility|duathlon\ pass\ benefit\ for\ freelancers|duathlon\ pass\ benefits\ for\ freelancers|duathlon\ pass\ benefit\ for\ gig\ workers|duathlon\ pass\ benefit\ for\ shift\ workers|duathlon\ pass\ benefit\ for\ night\ staff|duathlon\ pass\ benefit\ for\ weekend\ staff|duathlon\ pass\ benefit\ for\ hourly\ staff|duathlon\ pass\ benefit\ for\ managers|duathlon\ pass\ benefit\ for\ directors|duathlon\ pass\ benefit\ for\ drivers|duathlon\ pass\ benefit\ for\ nurses|duathlon\ pass\ benefit\ for\ trainees|duathlon\ pass\ benefit\ for\ part\-time\ workers|duathlon\ pass\ benefits\ for\ part\-time\ workers|duathlon\ pass\ benefit\ for\ full\-time\ workers|duathlon\ pass\ benefits\ for\ full\-time\ workers|duathlon\ pass\ benefit\ for\ our\ contractors|duathlon\ pass\ benefits\ for\ our\ contractors|duathlon\ pass\ benefit\ of\ \$250|duathlon\ pass\ benefit\ of\ \$300|duathlon\ pass\ benefit\ worth\ \$100|duathlon\ pass\ benefit\ worth\ \$500|duathlon\ pass\ benefit\ up\ to\ \$100|duathlon\ pass\ benefits\ up\ to\ \$100|duathlon\ pass\ benefit\ \(monthly\)|duathlon\ pass\ benefits\ \(monthly\)|duathlon\ pass\ benefit\ \(remote\)|duathlon\ pass\ benefit\ \(for\ employees\)|duathlon\ pass\ benefit\ subsidy|duathlon\ pass\ benefit\ discount|duathlon\ pass\ benefit\ voucher|subsidized\ duathlon\ pass\ benefit|subsidized\ duathlon\ pass\ benefits|company\ duathlon\ pass\ benefit|company\ duathlon\ pass\ benefits|duathlon\ pass\ benefit\ –\ program|duathlon\ pass\ benefit\ –\ included|duathlon\ pass\ benefit!!|duathlon\ pass\ benefits!!|duathlon\ pass\ benefit!\?|duathlon\ pass\ benefit\ for\ students|duathlon\ pass\ benefits\ for\ students|duathlon\ pass\ benefit\ for\ learners|duathlon\ pass\ benefits\ for\ learners|duathlon\ pass\ benefit\ for\ pupils|duathlon\ pass\ benefit\ for\ teachers|duathlon\ pass\ benefit\ for\ parents|duathlon\ pass\ benefit\ for\ graduates|duathlon\ pass\ benefit\ for\ alumni|duathlon\ pass\ benefit\ for\ a\ student|student\ duathlon\ pass\ benefit|student\ duathlon\ pass\ benefits|duathlon\ pass\ benefit\ credit|duathlon\ pass\ benefits\ credit|duathlon\ pass\ benefit\ credits|duathlon\ pass\ benefit\ worth\ \$250|duathlon\ pass\ benefits\ worth\ \$250|duathlon\ pass\ benefit\ worth\ \$50|duathlon\ pass\ benefit\ worth\ \$200|duathlon\ pass\ benefit\ worth\ \$75|duathlon\ pass\ benefit\ worth\ \$150|duathlon\ pass\ benefit\ of\ \$500|duathlon\ pass\ benefits\ of\ \$500|duathlon\ pass\ benefit\ up\ to\ \$250|duathlon\ pass\ benefits\ up\ to\ \$250|duathlon\ pass\ benefit\ allowance|duathlon\ pass\ benefits\ allowance|duathlon\ pass\ benefit\ cashback|duathlon\ pass\ benefit\ rebate|duathlon\ pass\ benefit\ refund|duathlon\ pass\ benefit\-programs|duathlon\ pass\ benefits\-programs|duathlon\ pass\ benefit\-plans|duathlon\ pass\ benefit\-packages|duathlon\ pass\ benefit–program|duathlon\ pass\ benefit–programs|duathlon\ pass\ benefit–plan|duathlon\ pass\ benefit–plans|duathlon\ pass\ benefit–package|duathlon\ pass\ benefit–packages|duathlon\ pass\ benefits–program|duathlon\ pass\ benefits–programs|duathlon\ pass\ benefit—program|duathlon\ pass\ benefit—programs|duathlon\ pass\ benefit—plan|duathlon\ pass\ benefit—package|duathlon\ pass\ benefit\ \(staff\)|duathlon\ pass\ benefits\ \(staff\)|duathlon\ pass\ benefit\ \(employees\)|duathlon\ pass\ benefit\ \(team\)|duathlon\ pass\ benefit\ \(all\ staff\)|duathlon\ pass\ benefit\ \(everyone\)|duathlon\ pass\ benefit\ \(for\ staff\)|no\ duathlon\ pass\ benefit|no\ duathlon\ pass\ benefits|duathlon\ pass\ benefit\ policy|duathlon\ pass\ benefits\ policy|duathlon\ pass\ benefit\ policies|duathlon\ pass\ benefits–plan|duathlon\ pass\ benefits–plans|duathlon\ pass\ benefits–package|duathlon\ pass\ benefits–packages|duathlon\ pass\ benefits—program|duathlon\ pass\ benefits—programs|duathlon\ pass\ benefits—plan|duathlon\ pass\ benefits—plans|duathlon\ pass\ benefits—package|duathlon\ pass\ benefits—packages|duathlon\ pass\ benefit—plans|duathlon\ pass\ benefit—packages|duathlon\ pass\ benefit\-perk|duathlon\ pass\ benefit\-perks|duathlon\ pass\ benefits\-perk|duathlon\ pass\ benefit\-scheme|duathlon\ pass\ benefit\-schemes|duathlon\ pass\ benefit\-option|duathlon\ pass\ benefit\-options|duathlon\ pass\ benefit\-policy|duathlon\ pass\ benefit\-policies|duathlon\ pass\ benefit\-entitlement|duathlon\ pass\ benefit\-reimbursement|duathlon\ pass\ benefit\-stipend|duathlon\ pass\ benefit\-allowance|a\ duathlon\ pass\ benefit\ plan|a\ duathlon\ pass\ benefit\ plans|a\ duathlon\ pass\ benefit\ package|a\ duathlon\ pass\ benefit\ packages|a\ duathlon\ pass\ benefits\ plan|a\ duathlon\ pass\ benefits\ package|a\ duathlon\ pass\ benefit\ perk|a\ duathlon\ pass\ benefit\ scheme|a\ duathlon\ pass\ benefit\ policy|the\ duathlon\ pass\ benefit\ plan|the\ duathlon\ pass\ benefit\ package|the\ duathlon\ pass\ benefits\ plan|the\ duathlon\ pass\ benefits\ package|the\ duathlon\ pass\ benefit\ perk|the\ duathlon\ pass\ benefit\ scheme|duathlon\ pass\ benefit\ today|duathlon\ pass\ benefits\ today|duathlon\ pass\ benefit\ now|duathlon\ pass\ benefits\ now|duathlon\ pass\ benefit\ plan\ today|duathlon\ pass\ benefit\ program\ today|duathlon\ pass\ benefit\ of\ \$400|duathlon\ pass\ benefits\ of\ \$400|duathlon\ pass\ benefit\ worth\ \$400|duathlon\ pass\ benefits\ worth\ \$400|duathlon\ pass\ benefit\ up\ to\ \$400|duathlon\ pass\ benefits\ up\ to\ \$400|duathlon\ pass\ benefit\ of\ \$600|duathlon\ pass\ benefits\ of\ \$600|duathlon\ pass\ benefit\ worth\ \$600|duathlon\ pass\ benefits\ worth\ \$600|duathlon\ pass\ benefit\ up\ to\ \$600|duathlon\ pass\ benefits\ up\ to\ \$600|duathlon\ pass\ benefit\ of\ \$800|duathlon\ pass\ benefits\ of\ \$800|duathlon\ pass\ benefit\ worth\ \$800|duathlon\ pass\ benefits\ worth\ \$800|duathlon\ pass\ benefit\ up\ to\ \$800|duathlon\ pass\ benefits\ up\ to\ \$800|duathlon\ pass\ benefit\ for\ dads|duathlon\ pass\ benefits\ for\ dads|duathlon\ pass\ benefit\ for\ fathers|duathlon\ pass\ benefits\ for\ fathers|duathlon\ pass\ benefits\ for\ parents|duathlon\ pass\ benefit\ for\ crew|duathlon\ pass\ benefits\ for\ crew|duathlon\ pass\ benefit\ for\ aides|duathlon\ pass\ benefits\ for\ aides|duathlon\ pass\ benefit\ for\ temps|duathlon\ pass\ benefits\ for\ temps|duathlon\ pass\ benefit\ for\ helpers|duathlon\ pass\ benefits\ for\ helpers|duathlon\ pass\ benefit\ for\ apprentices|duathlon\ pass\ benefits\ for\ apprentices|duathlon\ pass\ benefit\ for\ applicants|duathlon\ pass\ benefits\ for\ applicants|duathlon\ pass\ benefit\ for\ candidates|duathlon\ pass\ benefits\ for\ candidates|duathlon\ pass\ benefit\ for\ executives|duathlon\ pass\ benefits\ for\ executives|duathlon\ pass\ benefit\ bonus|duathlon\ pass\ benefits\ bonus|duathlon\ pass\ benefit\ grant|duathlon\ pass\ benefits\ grant|duathlon\ pass\ benefit\ points|duathlon\ pass\ benefits\ points|duathlon\ pass\ benefit\ reward|duathlon\ pass\ benefits\ reward|duathlon\ pass\ benefit\ coverage|duathlon\ pass\ benefits\ coverage|duathlon\ pass\ benefit\ fund|duathlon\ pass\ benefits\ fund|duathlon\ pass\ benefit\ support|duathlon\ pass\ benefits\ support|additional\ duathlon\ pass\ benefit|additional\ duathlon\ pass\ benefits|extra\ duathlon\ pass\ benefit|extra\ duathlon\ pass\ benefits|duathlon\ pass\ benefit\ \$400|duathlon\ pass\ benefits\ \$400|duathlon\ pass\ benefit\ \$600|duathlon\ pass\ benefits\ \$600|duathlon\ pass\ benefit\ \$800|duathlon\ pass\ benefits\ \$800|duathlon\ pass\ benefit\ \$900|duathlon\ pass\ benefits\ \$900|duathlon\ pass\ benefit\ of\ \$900|duathlon\ pass\ benefits\ of\ \$900|duathlon\ pass\ benefit\ worth\ \$900|duathlon\ pass\ benefits\ worth\ \$900|duathlon\ pass\ benefit\ up\ to\ \$900|duathlon\ pass\ benefits\ up\ to\ \$900|duathlon\ pass\ benefit\ for\ moms|duathlon\ pass\ benefits\ for\ moms|duathlon\ pass\ benefit\ for\ mothers|duathlon\ pass\ benefits\ for\ mothers|duathlon\ pass\ benefit\ for\ kids|duathlon\ pass\ benefits\ for\ kids|duathlon\ pass\ benefit\ for\ children|duathlon\ pass\ benefits\ for\ children|duathlon\ pass\ benefit\ for\ seniors|duathlon\ pass\ benefits\ for\ seniors|duathlon\ pass\ benefit\ for\ retirees|duathlon\ pass\ benefits\ for\ retirees|duathlon\ pass\ benefit\ for\ veterans|duathlon\ pass\ benefits\ for\ veterans|duathlon\ pass\ benefit\ for\ spouses|duathlon\ pass\ benefits\ for\ spouses|duathlon\ pass\ benefit\ for\ partners|duathlon\ pass\ benefits\ for\ partners|duathlon\ pass\ benefit\ for\ families|duathlon\ pass\ benefits\ for\ families|duathlon\ pass\ benefit\ for\ dependents|duathlon\ pass\ benefits\ for\ dependents|duathlon\ pass\ benefit\ card|duathlon\ pass\ benefits\ card|duathlon\ pass\ benefit\ pass|duathlon\ pass\ benefits\ pass|duathlon\ pass\ benefit\ access|duathlon\ pass\ benefits\ access|duathlon\ pass\ benefit\ entry|duathlon\ pass\ benefits\ entry|duathlon\ pass\ benefit\ \$1000|duathlon\ pass\ benefits\ \$1000|duathlon\ pass\ benefit\ worth\ \$1000|duathlon\ pass\ benefits\ worth\ \$1000|duathlon\ pass\ benefit\ up\ to\ \$1000|duathlon\ pass\ benefits\ up\ to\ \$1000|duathlon\ pass\ benefit\ \$125|duathlon\ pass\ benefits\ \$125|duathlon\ pass\ benefit\ \$175|duathlon\ pass\ benefits\ \$175|duathlon\ pass\ benefit\ for\ grandparents|duathlon\ pass\ benefits\ for\ grandparents|duathlon\ pass\ benefit\ for\ toddlers|duathlon\ pass\ benefits\ for\ toddlers|duathlon\ pass\ benefit\ for\ infants|duathlon\ pass\ benefits\ for\ infants|duathlon\ pass\ benefit\ for\ babies|duathlon\ pass\ benefits\ for\ babies|duathlon\ pass\ benefit\ for\ teens|duathlon\ pass\ benefits\ for\ teens|duathlon\ pass\ benefit\ for\ teenagers|duathlon\ pass\ benefits\ for\ teenagers|duathlon\ pass\ benefit\ for\ adults|duathlon\ pass\ benefits\ for\ adults|duathlon\ pass\ benefit\ for\ women|duathlon\ pass\ benefits\ for\ women|duathlon\ pass\ benefit\ for\ men|duathlon\ pass\ benefits\ for\ men|duathlon\ pass\ benefit\ for\ girls|duathlon\ pass\ benefits\ for\ girls|duathlon\ pass\ benefit\ for\ boys|duathlon\ pass\ benefits\ for\ boys|duathlon\ pass\ benefit\ ticket|duathlon\ pass\ benefits\ ticket|duathlon\ pass\ benefits\ voucher|duathlon\ pass\ benefit\ membership|duathlon\ pass\ benefits\ membership|duathlon\ pass\ benefit\ subscription|duathlon\ pass\ benefits\ subscription|duathlon\ pass\ benefit\ \$1500|duathlon\ pass\ benefits\ \$1500|duathlon\ pass\ benefit\ worth\ \$1500|duathlon\ pass\ benefits\ worth\ \$1500|duathlon\ pass\ benefit\ up\ to\ \$1500|duathlon\ pass\ benefits\ up\ to\ \$1500|duathlon\ pass\ benefit\ \$225|duathlon\ pass\ benefits\ \$225|duathlon\ pass\ benefit\ \$275|duathlon\ pass\ benefits\ \$275|duathlon\ pass\ benefit\ is\ included|duathlon\ pass\ benefits\ are\ included|duathlon\ pass\ benefit\ is\ provided|duathlon\ pass\ benefits\ are\ provided|duathlon\ pass\ benefit\ \-\ included|duathlon\ pass\ benefits\ \-\ included|duathlon\ pass\ benefit\ \-\ provided|duathlon\ pass\ benefits\ \-\ provided|a\ monthly\ duathlon\ pass\ benefit|a\ monthly\ duathlon\ pass\ benefits|the\ monthly\ duathlon\ pass\ benefit|duathlon\ pass\ benefit\ per\ month|duathlon\ pass\ benefits\ per\ month|duathlon\ pass\ benefit\ per\ year|duathlon\ pass\ benefits\ per\ year|duathlon\ pass\ benefit\ \(worth\ \$100\)|duathlon\ pass\ benefits\ \(worth\ \$100\)|duathlon\ pass\ benefit\ \&\ more|duathlon\ pass\ benefits\ \&\ more|duathlon\ pass\ benefit\ from\ day\ one|duathlon\ pass\ benefits\ from\ day\ one|duathlon\ pass\ benefit\ for\ every\ employee|duathlon\ pass\ benefits\ for\ every\ employee|duathlon\ pass\ benefit\ for\ each\ employee|duathlon\ pass\ benefits\ for\ each\ employee|duathlon\ pass\ benefit\ for\ every\ worker|duathlon\ pass\ benefits\ for\ every\ worker|duathlon\ pass\ benefit\ for\ each\ worker|duathlon\ pass\ benefits\ for\ each\ worker|duathlon\ pass\ benefit\ for\ employee|duathlon\ pass\ benefits\ for\ employee|duathlon\ pass\ benefit\ for\ worker|duathlon\ pass\ benefits\ for\ worker|duathlon\ pass\ benefit\ for\ all\ the\ staff|duathlon\ pass\ benefits\ for\ all\ the\ staff|duathlon\ pass\ benefit\ for\ all\ the\ employees|duathlon\ pass\ benefits\ for\ all\ the\ employees|duathlon\ pass\ benefit\ perks|duathlon\ pass\ benefits\ perks|duathlon\ pass\ benefit\ weekly|duathlon\ pass\ benefits\ weekly|duathlon\ pass\ benefit\ \$700|duathlon\ pass\ benefits\ \$700|duathlon\ pass\ benefit\ \$500|duathlon\ pass\ benefits\ \$500|duathlon\ pass\ benefit\ worth\ \$950|duathlon\ pass\ benefits\ worth\ \$950|duathlon\ pass\ benefit\ worth\ \$700|duathlon\ pass\ benefits\ worth\ \$700|duathlon\ pass\ benefit\ up\ to\ \$700|duathlon\ pass\ benefits\ up\ to\ \$700|duathlon\ pass\ benefit\ for\ sons|duathlon\ pass\ benefits\ for\ sons|duathlon\ pass\ benefit\ for\ daughters|duathlon\ pass\ benefits\ for\ daughters|duathlon\ pass\ benefit\ for\ siblings|duathlon\ pass\ benefits\ for\ siblings|duathlon\ pass\ benefit\ for\ brothers|duathlon\ pass\ benefits\ for\ brothers|duathlon\ pass\ benefit\ for\ sisters|duathlon\ pass\ benefits\ for\ sisters|duathlon\ pass\ benefit\ for\ husbands|duathlon\ pass\ benefits\ for\ husbands|duathlon\ pass\ benefit\ for\ wives|duathlon\ pass\ benefits\ for\ wives|duathlon\ pass\ benefit\ for\ grandchildren|duathlon\ pass\ benefits\ for\ grandchildren|duathlon\ pass\ benefit\ for\ nieces|duathlon\ pass\ benefits\ for\ nieces|duathlon\ pass\ benefit\ for\ nephews|duathlon\ pass\ benefits\ for\ nephews|duathlon\ pass\ benefit\ for\ uncles|duathlon\ pass\ benefits\ for\ uncles|duathlon\ pass\ benefit\ for\ aunts|duathlon\ pass\ benefits\ for\ aunts|duathlon\ pass\ benefit\ for\ cousins|duathlon\ pass\ benefits\ for\ cousins|duathlon\ pass\ benefit\ wallet|duathlon\ pass\ benefits\ wallet|duathlon\ pass\ benefit\ gift|duathlon\ pass\ benefits\ gift|duathlon\ pass\ benefit\ coupon|duathlon\ pass\ benefits\ coupon|duathlon\ pass\ benefit\ deal|duathlon\ pass\ benefits\ deal|duathlon\ pass\ benefit\ credit\ card|duathlon\ pass\ benefits\ credit\ card|duathlon\ pass\ benefit\ gift\ card|duathlon\ pass\ benefits\ gift\ card|duathlon\ pass\ benefit\ \$2000|duathlon\ pass\ benefits\ \$2000|duathlon\ pass\ benefit\ worth\ \$2000|duathlon\ pass\ benefits\ worth\ \$2000|duathlon\ pass\ benefit\ up\ to\ \$2000|duathlon\ pass\ benefits\ up\ to\ \$2000|duathlon\ pass\ benefit\ \$325|duathlon\ pass\ benefits\ \$325|duathlon\ pass\ benefit\ \$375|duathlon\ pass\ benefits\ \$375|duathlon\ pass\ benefit…|duathlon\ pass\ benefits…|duathlon\ pass\ benefit\ …|duathlon\ pass\ benefits\ …|duathlon\ pass\ benefit\-|duathlon\ pass\ benefits\-|duathlon\ pass\ benefit\ \-|duathlon\ pass\ benefits\ \-|duathlon\ pass\ benefit–|duathlon\ pass\ benefits–|duathlon\ pass\ benefit—|duathlon\ pass\ benefits—|duathlon\ pass\ benefit\ wallet\ for\ employees|duathlon\ pass\ benefits\ wallet\ for\ employees|duathlon\ pass\ benefit\ wallet\ for\ staff|duathlon\ pass\ benefits\ wallet\ for\ staff|duathlon\ pass\ benefit\ for\ in\-laws|duathlon\ pass\ benefits\ for\ in\-laws|duathlon\ pass\ benefit\ for\ stepchildren|duathlon\ pass\ benefits\ for\ stepchildren|duathlon\ pass\ benefit\ for\ stepkids|duathlon\ pass\ benefits\ for\ stepkids|duathlon\ pass\ benefit\ for\ foster\ children|duathlon\ pass\ benefits\ for\ foster\ children|duathlon\ pass\ benefit\ for\ adopted\ children|duathlon\ pass\ benefits\ for\ adopted\ children|duathlon\ pass\ benefit\ for\ godchildren|duathlon\ pass\ benefits\ for\ godchildren|duathlon\ pass\ benefit\ for\ grandsons|duathlon\ pass\ benefits\ for\ grandsons|duathlon\ pass\ benefit\ for\ granddaughters|duathlon\ pass\ benefits\ for\ granddaughters|duathlon\ pass\ benefit\ for\ great\-grandchildren|duathlon\ pass\ benefits\ for\ great\-grandchildren|duathlon\ pass\ benefit\ for\ parents\-in\-law|duathlon\ pass\ benefits\ for\ parents\-in\-law|duathlon\ pass\ benefit\ for\ mothers\-in\-law|duathlon\ pass\ benefits\ for\ mothers\-in\-law|duathlon\ pass\ benefit\ for\ fathers\-in\-law|duathlon\ pass\ benefits\ for\ fathers\-in\-law|duathlon\ pass\ benefit\ for\ sisters\-in\-law|duathlon\ pass\ benefits\ for\ sisters\-in\-law|duathlon\ pass\ benefit\ for\ brothers\-in\-law|duathlon\ pass\ benefits\ for\ brothers\-in\-law|duathlon\ pass\ benefit\ check|duathlon\ pass\ benefits\ check|duathlon\ pass\ benefit\ payout|duathlon\ pass\ benefits\ payout|duathlon\ pass\ benefit\ app|duathlon\ pass\ benefits\ app|duathlon\ pass\ benefit\ portal|duathlon\ pass\ benefits\ portal|duathlon\ pass\ benefit\ account|duathlon\ pass\ benefits\ account|duathlon\ pass\ benefit\ balance|duathlon\ pass\ benefits\ balance|duathlon\ pass\ benefit\ \$2500|duathlon\ pass\ benefits\ \$2500|duathlon\ pass\ benefit\ worth\ \$2500|duathlon\ pass\ benefits\ worth\ \$2500|duathlon\ pass\ benefit\ up\ to\ \$2500|duathlon\ pass\ benefits\ up\ to\ \$2500|duathlon\ pass\ benefit\ \$100|duathlon\ pass\ benefits\ \$100|duathlon\ pass\ benefit\ \$425|duathlon\ pass\ benefits\ \$425|duathlon\ pass\ benefit\ \$475|duathlon\ pass\ benefits\ \$475|duathlon\ pass\ benefit\ each\ month|duathlon\ pass\ benefits\ each\ month|duathlon\ pass\ benefit\ every\ month|duathlon\ pass\ benefits\ every\ month|duathlon\ pass\ benefit\ each\ year|duathlon\ pass\ benefits\ each\ year|duathlon\ pass\ benefit\ every\ year|duathlon\ pass\ benefits\ every\ year|duathlon\ pass\ benefit\ each\ week|duathlon\ pass\ benefits\ each\ week|duathlon\ pass\ benefit\ every\ week|duathlon\ pass\ benefits\ every\ week|duathlon\ pass\ benefit\ each\ day|duathlon\ pass\ benefits\ each\ day|duathlon\ pass\ benefit\ every\ day|duathlon\ pass\ benefits\ every\ day|duathlon\ pass\ benefit\ per\ week|duathlon\ pass\ benefits\ per\ week|duathlon\ pass\ benefit\ per\ day|duathlon\ pass\ benefits\ per\ day|duathlon\ pass\ benefit;|duathlon\ pass\ benefits;|duathlon\ pass\ benefit,|duathlon\ pass\ benefits,|duathlon\ pass\ benefit\ check\ for\ employees|duathlon\ pass\ benefits\ check\ for\ employees|duathlon\ pass\ benefit\ account\ for\ staff|duathlon\ pass\ benefits\ account\ for\ staff|free\ duathlon\ pass\ benefits\ for\ all\ staff|free\ duathlon\ pass\ benefit\ for\ all\ employees|free\ duathlon\ pass\ benefits\ for\ all\ employees|free\ duathlon\ pass\ benefits\ for\ team|free\ duathlon\ pass\ benefit\ for\ volunteers|free\ duathlon\ pass\ benefits\ for\ volunteers|free\ duathlon\ pass\ benefit\ for\ workers|free\ duathlon\ pass\ benefits\ for\ workers|free\ duathlon\ pass\ benefit\ for\ everyone|free\ duathlon\ pass\ benefits\ for\ everyone|free\ duathlon\ pass\ benefit\ for\ team\ members|free\ duathlon\ pass\ benefits\ for\ team\ members|free\ duathlon\ pass\ benefit\ for\ colleagues|free\ duathlon\ pass\ benefits\ for\ colleagues|includes\ duathlon\ pass\ benefit\ for\ staff|includes\ duathlon\ pass\ benefits\ for\ staff|includes\ duathlon\ pass\ benefit\ for\ employees|includes\ duathlon\ pass\ benefits\ for\ employees|includes\ duathlon\ pass\ benefit\ for\ all\ staff|includes\ duathlon\ pass\ benefits\ for\ all\ staff|includes\ duathlon\ pass\ benefit\ for\ all\ employees|includes\ duathlon\ pass\ benefits\ for\ all\ employees|includes\ duathlon\ pass\ benefit\ for\ team|includes\ duathlon\ pass\ benefits\ for\ team|includes\ duathlon\ pass\ benefit\ for\ volunteers|includes\ duathlon\ pass\ benefits\ for\ volunteers|includes\ duathlon\ pass\ benefit\ for\ workers|includes\ duathlon\ pass\ benefits\ for\ workers|includes\ duathlon\ pass\ benefit\ for\ everyone|includes\ duathlon\ pass\ benefits\ for\ everyone|includes\ duathlon\ pass\ benefit\ for\ team\ members|includes\ duathlon\ pass\ benefits\ for\ team\ members|includes\ duathlon\ pass\ benefit\ for\ colleagues|includes\ duathlon\ pass\ benefits\ for\ colleagues|with\ duathlon\ pass\ benefit\ for\ staff|with\ duathlon\ pass\ benefits\ for\ staff|with\ duathlon\ pass\ benefit\ for\ employees|with\ duathlon\ pass\ benefits\ for\ employees|with\ duathlon\ pass\ benefit\ for\ all\ staff|with\ duathlon\ pass\ benefits\ for\ all\ staff|with\ duathlon\ pass\ benefit\ for\ all\ employees|with\ duathlon\ pass\ benefits\ for\ all\ employees|with\ duathlon\ pass\ benefit\ for\ team|with\ duathlon\ pass\ benefits\ for\ team|with\ duathlon\ pass\ benefit\ for\ volunteers|with\ duathlon\ pass\ benefits\ for\ volunteers|with\ duathlon\ pass\ benefit\ for\ workers|with\ duathlon\ pass\ benefits\ for\ workers|with\ duathlon\ pass\ benefit\ for\ everyone|with\ duathlon\ pass\ benefits\ for\ everyone|with\ duathlon\ pass\ benefit\ for\ team\ members|with\ duathlon\ pass\ benefits\ for\ team\ members|with\ duathlon\ pass\ benefit\ for\ colleagues|with\ duathlon\ pass\ benefits\ for\ colleagues|our\ duathlon\ pass\ benefits\ for\ employees|our\ duathlon\ pass\ benefit\ for\ all\ staff|our\ duathlon\ pass\ benefits\ for\ all\ staff|our\ duathlon\ pass\ benefit\ for\ all\ employees|our\ duathlon\ pass\ benefits\ for\ all\ employees|our\ duathlon\ pass\ benefits\ for\ team|our\ duathlon\ pass\ benefit\ for\ volunteers|our\ duathlon\ pass\ benefits\ for\ volunteers|our\ duathlon\ pass\ benefit\ for\ workers|our\ duathlon\ pass\ benefits\ for\ workers|our\ duathlon\ pass\ benefit\ for\ everyone|our\ duathlon\ pass\ benefits\ for\ everyone|our\ duathlon\ pass\ benefit\ for\ team\ members|our\ duathlon\ pass\ benefits\ for\ team\ members|our\ duathlon\ pass\ benefit\ for\ colleagues|our\ duathlon\ pass\ benefits\ for\ colleagues|your\ duathlon\ pass\ benefits\ for\ staff|your\ duathlon\ pass\ benefit\ for\ employees|your\ duathlon\ pass\ benefits\ for\ employees|your\ duathlon\ pass\ benefit\ for\ all\ staff|your\ duathlon\ pass\ benefits\ for\ all\ staff|your\ duathlon\ pass\ benefit\ for\ all\ employees|your\ duathlon\ pass\ benefits\ for\ all\ employees|your\ duathlon\ pass\ benefit\ for\ team|your\ duathlon\ pass\ benefits\ for\ team|your\ duathlon\ pass\ benefit\ for\ volunteers|your\ duathlon\ pass\ benefits\ for\ volunteers|your\ duathlon\ pass\ benefit\ for\ workers|your\ duathlon\ pass\ benefits\ for\ workers|your\ duathlon\ pass\ benefit\ for\ everyone|your\ duathlon\ pass\ benefits\ for\ everyone|your\ duathlon\ pass\ benefit\ for\ team\ members|your\ duathlon\ pass\ benefits\ for\ team\ members|your\ duathlon\ pass\ benefit\ for\ colleagues|your\ duathlon\ pass\ benefits\ for\ colleagues|duathlon\ pass\ benefit\ for\ widows|duathlon\ pass\ benefits\ for\ widows|duathlon\ pass\ benefit\ for\ widowers|duathlon\ pass\ benefits\ for\ widowers|duathlon\ pass\ benefit\ for\ orphans|duathlon\ pass\ benefits\ for\ orphans|duathlon\ pass\ benefit\ for\ foster\ parents|duathlon\ pass\ benefits\ for\ foster\ parents|duathlon\ pass\ benefit\ for\ single\ parents|duathlon\ pass\ benefits\ for\ single\ parents|duathlon\ pass\ benefit\ for\ new\ parents|duathlon\ pass\ benefits\ for\ new\ parents|duathlon\ pass\ benefit\ for\ expecting\ mothers|duathlon\ pass\ benefits\ for\ expecting\ mothers|duathlon\ pass\ benefit\ for\ pregnant\ women|duathlon\ pass\ benefits\ for\ pregnant\ women|duathlon\ pass\ benefit\ helpline|duathlon\ pass\ benefits\ helpline|duathlon\ pass\ benefit\ hotline|duathlon\ pass\ benefits\ hotline|duathlon\ pass\ benefit\ center|duathlon\ pass\ benefits\ center|duathlon\ pass\ benefit\ centre|duathlon\ pass\ benefits\ centre|duathlon\ pass\ benefit\ office|duathlon\ pass\ benefits\ office|duathlon\ pass\ benefit\ desk|duathlon\ pass\ benefits\ desk|duathlon\ pass\ benefit\ line|duathlon\ pass\ benefits\ line|duathlon\ pass\ benefit\ \$3000|duathlon\ pass\ benefits\ \$3000|duathlon\ pass\ benefit\ worth\ \$3000|duathlon\ pass\ benefits\ worth\ \$3000|duathlon\ pass\ benefit\ up\ to\ \$3000|duathlon\ pass\ benefits\ up\ to\ \$3000|duathlon\ pass\ benefit\ \$525|duathlon\ pass\ benefits\ \$525|duathlon\ pass\ benefit\ \$575|duathlon\ pass\ benefits\ \$575|duathlon\ pass\ benefit\ twice\ a\ month|duathlon\ pass\ benefits\ twice\ a\ month|duathlon\ pass\ benefit\ twice\ a\ year|duathlon\ pass\ benefits\ twice\ a\ year|duathlon\ pass\ benefit\ once\ a\ month|duathlon\ pass\ benefits\ once\ a\ month|duathlon\ pass\ benefit\ once\ a\ year|duathlon\ pass\ benefits\ once\ a\ year|duathlon\ pass\ benefit\.\.|duathlon\ pass\ benefits\.\.|free\ duathlon\-pass\ benefit|free\ duathlon\-pass\ benefits|includes\ duathlon\-pass\ benefit|includes\ duathlon\-pass\ benefits|with\ duathlon\-pass\ benefit|with\ duathlon\-pass\ benefits|our\ duathlon\-pass\ benefit|our\ duathlon\-pass\ benefits|your\ duathlon\-pass\ benefit|your\ duathlon\-pass\ benefits|a\ duathlon\-pass\ benefits|the\ duathlon\-pass\ benefit|monthly\ duathlon\-pass\ benefit|monthly\ duathlon\-pass\ benefits|annual\ duathlon\-pass\ benefit|annual\ duathlon\-pass\ benefits|generous\ duathlon\-pass\ benefit|generous\ duathlon\-pass\ benefits|paid\ duathlon\-pass\ benefit|paid\ duathlon\-pass\ benefits|duathlon\-pass\ benefits\ for\ employees|duathlon\-pass\ benefits\ for\ all\ staff|duathlon\-pass\ benefits\ for\ all\ employees|duathlon\-pass\ benefits\ for\ team|duathlon\-pass\ benefit\ for\ volunteers|duathlon\-pass\ benefits\ for\ volunteers|duathlon\-pass\ benefit\ for\ workers|duathlon\-pass\ benefits\ for\ workers|duathlon\-pass\ benefit\ for\ everyone|duathlon\-pass\ benefits\ for\ everyone|duathlon\-pass\ benefit\ for\ team\ members|duathlon\-pass\ benefits\ for\ team\ members|duathlon\-pass\ benefit\ for\ colleagues|duathlon\-pass\ benefits\ for\ colleagues|duathlon\-pass\ benefit\ for\ contractors|duathlon\-pass\ benefits\ for\ contractors|duathlon\-pass\ benefit\ for\ interns|duathlon\-pass\ benefits\ for\ interns|duathlon\-pass\ benefit\ package|duathlon\-pass\ benefits\ package|duathlon\-pass\ benefit\ scheme|duathlon\-pass\ benefits\ scheme|duathlon\-pass\ benefit\ policy|duathlon\-pass\ benefits\ policy|duathlon\-pass\ benefit\ perk|duathlon\-pass\ benefits\ perk|duathlon\-pass\ benefit\ options|duathlon\-pass\ benefits\ options|duathlon\ pass\ benefit\ \$3500|duathlon\ pass\ benefits\ \$3500|duathlon\ pass\ benefit\ worth\ \$3500|duathlon\ pass\ benefits\ worth\ \$3500|duathlon\ pass\ benefit\ up\ to\ \$3500|duathlon\ pass\ benefits\ up\ to\ \$3500|duathlon\ pass\ benefit\ \$625|duathlon\ pass\ benefits\ \$625|duathlon\ pass\ benefit\ \$675|duathlon\ pass\ benefits\ \$675|duathlon\ pass\ benefit\ for\ stepparents|duathlon\ pass\ benefits\ for\ stepparents|duathlon\ pass\ benefit\ for\ stepmothers|duathlon\ pass\ benefits\ for\ stepmothers|duathlon\ pass\ benefit\ for\ stepfathers|duathlon\ pass\ benefits\ for\ stepfathers|duathlon\ pass\ benefit\ for\ godparents|duathlon\ pass\ benefits\ for\ godparents|duathlon\ pass\ benefit\ for\ godmothers|duathlon\ pass\ benefits\ for\ godmothers|duathlon\ pass\ benefit\ for\ godfathers|duathlon\ pass\ benefits\ for\ godfathers|duathlon\ pass\ benefit\ for\ boyfriends|duathlon\ pass\ benefits\ for\ boyfriends|duathlon\ pass\ benefit\ for\ girlfriends|duathlon\ pass\ benefits\ for\ girlfriends|duathlon\ pass\ benefit\ marketplace|duathlon\ pass\ benefits\ marketplace|duathlon\ pass\ benefit\ store|duathlon\ pass\ benefits\ store|duathlon\ pass\ benefit\ shop|duathlon\ pass\ benefits\ shop|duathlon\ pass\ benefit\ catalog|duathlon\ pass\ benefits\ catalog|duathlon\ pass\ benefit\ catalogue|duathlon\ pass\ benefits\ catalogue|duathlon\ pass\ benefit\ directory|duathlon\ pass\ benefits\ directory|duathlon\ pass\ benefit\ guide|duathlon\ pass\ benefits\ guide|duathlon\ pass\ benefit\ handbook|duathlon\ pass\ benefits\ handbook|duathlon\ pass\ benefit\ every\ other\ month|duathlon\ pass\ benefits\ every\ other\ month|duathlon\ pass\ benefit\ every\ other\ year|duathlon\ pass\ benefits\ every\ other\ year|duathlon\ pass\ benefit\ every\ other\ week|duathlon\ pass\ benefits\ every\ other\ week|duathlon\ pass\ benefit\ twice\ weekly|duathlon\ pass\ benefits\ twice\ weekly|duathlon\ pass\ benefit\ twice\ monthly|duathlon\ pass\ benefits\ twice\ monthly|duathlon\ pass\ benefit\ twice\ yearly|duathlon\ pass\ benefits\ twice\ yearly|duathlon\ pass\ benefit\ once\ weekly|duathlon\ pass\ benefits\ once\ weekly|duathlon\ pass\ benefits\.\.\.|"duathlon\ pass\ benefit"|"duathlon\ pass\ benefits"|'duathlon\ pass\ benefit'|'duathlon\ pass\ benefits'|“duathlon\ pass\ benefit”|“duathlon\ pass\ benefits”|‘duathlon\ pass\ benefit’|‘duathlon\ pass\ benefits’|\[duathlon\ pass\ benefit\]|\[duathlon\ pass\ benefits\]|\{duathlon\ pass\ benefit\}|\{duathlon\ pass\ benefits\}|«duathlon\ pass\ benefit»|«duathlon\ pass\ benefits»|\(duathlon\ pass\ benefit|\(duathlon\ pass\ benefits|\[duathlon\ pass\ benefit|\[duathlon\ pass\ benefits|duathlon​\ pass\ benefit|duathlon​\ pass\ benefits|duathlon\ pass\ bene​fit|duathlon\ pass\ bene​fits|duathlon‌\ pass\ benefit|duathlon‌\ pass\ benefits|duathlon\ pass\ bene‌fit|duathlon\ pass\ bene‌fits|duathlon‍\ pass\ benefit|duathlon‍\ pass\ benefits|duathlon\ pass\ bene‍fit|duathlon\ pass\ bene‍fits|duathlon­\ pass\ benefit|duathlon­\ pass\ benefits|duathlon\ pass\ bene­fit|duathlon\ pass\ bene­fits|duathlon⁠\ pass\ benefit|duathlon⁠\ pass\ benefits|duathlon\ pass\ bene⁠fit|duathlon\ pass\ bene⁠fits|duathlon﻿\ pass\ benefit|duathlon﻿\ pass\ benefits|duathlon\ pass\ bene﻿fit|duathlon\ pass\ bene﻿fits|duathlon\ pass\ benefit\ \&\ perks|duathlon\ pass\ benefits\ \&\ perks|duathlon\ pass\ benefit\ \+\ perks|duathlon\ pass\ benefits\ \+\ perks|duathlon\ pass\ benefit\ \&\ benefits|duathlon\ pass\ benefits\ \&\ benefits|duathlon\ pass\ benefit\ \+\ benefits|duathlon\ pass\ benefits\ \+\ benefits|duathlon\ pass\ benefit\ \&\ extras|duathlon\ pass\ benefits\ \&\ extras|duathlon\ pass\ benefit\ \+\ extras|duathlon\ pass\ benefits\ \+\ extras|plus\ duathlon\ pass\ benefit|plus\ duathlon\ pass\ benefits|plus\ duathlon\ pass\ benefit\ program|plus\ duathlon\ pass\ benefits\ program|also\ duathlon\ pass\ benefit|also\ duathlon\ pass\ benefits|also\ duathlon\ pass\ benefit\ program|also\ duathlon\ pass\ benefits\ program|our\ duathlon\ pass\ benefit\ scheme|our\ duathlon\ pass\ benefits\ scheme|our\ duathlon\ pass\ benefit\ perk|our\ duathlon\ pass\ benefits\ perk|your\ duathlon\ pass\ benefits\ program|your\ duathlon\ pass\ benefits\ plan|your\ duathlon\ pass\ benefit\ package|your\ duathlon\ pass\ benefits\ package|your\ duathlon\ pass\ benefit\ scheme|your\ duathlon\ pass\ benefits\ scheme|your\ duathlon\ pass\ benefit\ perk|your\ duathlon\ pass\ benefits\ perk|the\ duathlon\ pass\ benefits\ program|the\ duathlon\ pass\ benefits\ scheme|the\ duathlon\ pass\ benefits\ perk|a\ duathlon\ pass\ benefits\ scheme|a\ duathlon\ pass\ benefits\ perk|free\ duathlon\ pass\ benefit\ package|free\ duathlon\ pass\ benefits\ package|free\ duathlon\ pass\ benefit\ scheme|free\ duathlon\ pass\ benefits\ scheme|free\ duathlon\ pass\ benefit\ perk|free\ duathlon\ pass\ benefits\ perk|staff\ duathlon\ pass\ benefits\ program|staff\ duathlon\ pass\ benefit\ plan|staff\ duathlon\ pass\ benefits\ plan|staff\ duathlon\ pass\ benefit\ package|staff\ duathlon\ pass\ benefits\ package|staff\ duathlon\ pass\ benefit\ scheme|staff\ duathlon\ pass\ benefits\ scheme|staff\ duathlon\ pass\ benefit\ perk|staff\ duathlon\ pass\ benefits\ perk|employee\ duathlon\ pass\ benefits\ plan|employee\ duathlon\ pass\ benefit\ package|employee\ duathlon\ pass\ benefits\ package|employee\ duathlon\ pass\ benefit\ scheme|employee\ duathlon\ pass\ benefits\ scheme|employee\ duathlon\ pass\ benefit\ perk|employee\ duathlon\ pass\ benefits\ perk|monthly\ duathlon\ pass\ benefit\ scheme|monthly\ duathlon\ pass\ benefits\ scheme|monthly\ duathlon\ pass\ benefit\ perk|monthly\ duathlon\ pass\ benefits\ perk|annual\ duathlon\ pass\ benefits\ program|annual\ duathlon\ pass\ benefits\ plan|annual\ duathlon\ pass\ benefits\ package|annual\ duathlon\ pass\ benefit\ scheme|annual\ duathlon\ pass\ benefits\ scheme|annual\ duathlon\ pass\ benefit\ perk|annual\ duathlon\ pass\ benefits\ perk|generous\ duathlon\ pass\ benefits\ plan|generous\ duathlon\ pass\ benefits\ package|generous\ duathlon\ pass\ benefit\ scheme|generous\ duathlon\ pass\ benefits\ scheme|generous\ duathlon\ pass\ benefit\ perk|generous\ duathlon\ pass\ benefits\ perk|paid\ duathlon\ pass\ benefit\ program|paid\ duathlon\ pass\ benefits\ program|paid\ duathlon\ pass\ benefit\ plan|paid\ duathlon\ pass\ benefits\ plan|paid\ duathlon\ pass\ benefit\ package|paid\ duathlon\ pass\ benefits\ package|paid\ duathlon\ pass\ benefit\ scheme|paid\ duathlon\ pass\ benefits\ scheme|paid\ duathlon\ pass\ benefit\ perk|paid\ duathlon\ pass\ benefits\ perk|includes\ duathlon\ pass\ benefits\ program|includes\ duathlon\ pass\ benefit\ plan|includes\ duathlon\ pass\ benefits\ plan|includes\ duathlon\ pass\ benefit\ package|includes\ duathlon\ pass\ benefits\ package|includes\ duathlon\ pass\ benefit\ scheme|includes\ duathlon\ pass\ benefits\ scheme|includes\ duathlon\ pass\ benefit\ perk|includes\ duathlon\ pass\ benefits\ perk|with\ duathlon\ pass\ benefit\ program|with\ duathlon\ pass\ benefits\ program|with\ duathlon\ pass\ benefit\ plan|with\ duathlon\ pass\ benefits\ plan|with\ duathlon\ pass\ benefit\ package|with\ duathlon\ pass\ benefits\ package|with\ duathlon\ pass\ benefit\ scheme|with\ duathlon\ pass\ benefits\ scheme|with\ duathlon\ pass\ benefit\ perk|with\ duathlon\ pass\ benefits\ perk|duathlon\ pass\ benefit\ for\ fiances|duathlon\ pass\ benefits\ for\ fiances|duathlon\ pass\ benefit\ for\ fiancees|duathlon\ pass\ benefits\ for\ fiancees|duathlon\ pass\ benefit\ for\ roommates|duathlon\ pass\ benefits\ for\ roommates|duathlon\ pass\ benefit\ for\ housemates|duathlon\ pass\ benefits\ for\ housemates|duathlon\ pass\ benefit\ for\ neighbors|duathlon\ pass\ benefits\ for\ neighbors|duathlon\ pass\ benefit\ for\ neighbours|duathlon\ pass\ benefits\ for\ neighbours|duathlon\ pass\ benefit\ for\ guests|duathlon\ pass\ benefits\ for\ guests|duathlon\ pass\ benefit\ for\ visitors|duathlon\ pass\ benefits\ for\ visitors|duathlon\ pass\ benefit\ lounge|duathlon\ pass\ benefits\ lounge|duathlon\ pass\ benefit\ room|duathlon\ pass\ benefits\ room|duathlon\ pass\ benefit\ space|duathlon\ pass\ benefits\ space|duathlon\ pass\ benefit\ area|duathlon\ pass\ benefits\ area|duathlon\ pass\ benefit\ zone|duathlon\ pass\ benefits\ zone|duathlon\ pass\ benefit\ corner|duathlon\ pass\ benefits\ corner|duathlon\ pass\ benefit\ hub|duathlon\ pass\ benefits\ hub|duathlon\ pass\ benefit\ club|duathlon\ pass\ benefits\ club|duathlon\ pass\ benefit\ \$4000|duathlon\ pass\ benefits\ \$4000|duathlon\ pass\ benefit\ worth\ \$4000|duathlon\ pass\ benefits\ worth\ \$4000|duathlon\ pass\ benefit\ up\ to\ \$4000|duathlon\ pass\ benefits\ up\ to\ \$4000|duathlon\ pass\ benefit\ \$725|duathlon\ pass\ benefits\ \$725|duathlon\ pass\ benefit\ \$775|duathlon\ pass\ benefits\ \$775|duathlon\ pass\ benefit\ every\ fortnight|duathlon\ pass\ benefits\ every\ fortnight|duathlon\ pass\ benefit\ fortnightly|duathlon\ pass\ benefits\ fortnightly|duathlon\ pass\ benefit\ biweekly|duathlon\ pass\ benefits\ biweekly|duathlon\ pass\ benefit\ every\ two\ weeks|duathlon\ pass\ benefits\ every\ two\ weeks|duathlon\ pass\ benefit\ every\ two\ months|duathlon\ pass\ benefits\ every\ two\ months|duathlon\ pass\ benefit\~|duathlon\ pass\ benefits\~|duathlon\ pass\ benefit\*|duathlon\ pass\ benefits\*|duathlon\ pass\ benefit\ for\ landlords|duathlon\ pass\ benefits\ for\ landlords|duathlon\ pass\ benefit\ for\ landladies|duathlon\ pass\ benefits\ for\ landladies|duathlon\ pass\ benefit\ for\ tenants|duathlon\ pass\ benefits\ for\ tenants|duathlon\ pass\ benefit\ for\ renters|duathlon\ pass\ benefits\ for\ renters|duathlon\ pass\ benefit\ for\ homeowners|duathlon\ pass\ benefits\ for\ homeowners|duathlon\ pass\ benefit\ for\ residents|duathlon\ pass\ benefits\ for\ residents|duathlon\ pass\ benefit\ for\ occupants|duathlon\ pass\ benefits\ for\ occupants|duathlon\ pass\ benefit\ for\ dwellers|duathlon\ pass\ benefits\ for\ dwellers|duathlon\ pass\ benefit\ for\ lodgers|duathlon\ pass\ benefits\ for\ lodgers|duathlon\ pass\ benefit\ for\ boarders|duathlon\ pass\ benefits\ for\ boarders|duathlon\ pass\ benefit\ arena|duathlon\ pass\ benefits\ arena|duathlon\ pass\ benefit\ stadium|duathlon\ pass\ benefits\ stadium|duathlon\ pass\ benefit\ venue|duathlon\ pass\ benefits\ venue|duathlon\ pass\ benefit\ campus|duathlon\ pass\ benefits\ campus|duathlon\ pass\ benefit\ facility|duathlon\ pass\ benefits\ facility|duathlon\ pass\ benefit\ complex|duathlon\ pass\ benefits\ complex|duathlon\ pass\ benefit\ pavilion|duathlon\ pass\ benefits\ pavilion|duathlon\ pass\ benefit\ terrace|duathlon\ pass\ benefits\ terrace|duathlon\ pass\ benefit\ balcony|duathlon\ pass\ benefits\ balcony|duathlon\ pass\ benefit\ deck|duathlon\ pass\ benefits\ deck|duathlon\ pass\ benefit\ patio|duathlon\ pass\ benefits\ patio|duathlon\ pass\ benefit\ \$4500|duathlon\ pass\ benefits\ \$4500|duathlon\ pass\ benefit\ worth\ \$4500|duathlon\ pass\ benefits\ worth\ \$4500|duathlon\ pass\ benefit\ up\ to\ \$4500|duathlon\ pass\ benefits\ up\ to\ \$4500|duathlon\ pass\ benefit\ \$825|duathlon\ pass\ benefits\ \$825|duathlon\ pass\ benefit\ \$875|duathlon\ pass\ benefits\ \$875|duathlon\ pass\ benefit\ each\ quarter|duathlon\ pass\ benefits\ each\ quarter|duathlon\ pass\ benefit\ per\ quarter|duathlon\ pass\ benefits\ per\ quarter|duathlon\ pass\ benefit\ every\ semester|duathlon\ pass\ benefits\ every\ semester|duathlon\ pass\ benefit\ each\ semester|duathlon\ pass\ benefits\ each\ semester|duathlon\ pass\ benefit\ per\ semester|duathlon\ pass\ benefits\ per\ semester|duathlon\ pass\ benefit\ every\ trimester|duathlon\ pass\ benefits\ every\ trimester|duathlon\ pass\ benefit\^|duathlon\ pass\ benefits\^|duathlon\ pass\ benefit\#|duathlon\ pass\ benefits\#|duathlon\ pass\ benefit@|duathlon\ pass\ benefits@|•duathlon\ pass\ benefit|•duathlon\ pass\ benefits|\*\ duathlon\ pass\ benefit|\*\ duathlon\ pass\ benefits|>\ duathlon\ pass\ benefit|>\ duathlon\ pass\ benefits|—\ duathlon\ pass\ benefit|—\ duathlon\ pass\ benefits|–\ duathlon\ pass\ benefit|–\ duathlon\ pass\ benefits|enjoy\ duathlon\ pass\ benefit|enjoy\ duathlon\ pass\ benefits|enjoy\ duathlon\ pass\ benefit\ program|enjoy\ duathlon\ pass\ benefits\ program|get\ duathlon\ pass\ benefit|get\ duathlon\ pass\ benefits|get\ duathlon\ pass\ benefit\ program|get\ duathlon\ pass\ benefits\ program|receive\ duathlon\ pass\ benefit|receive\ duathlon\ pass\ benefits|receive\ duathlon\ pass\ benefit\ program|receive\ duathlon\ pass\ benefits\ program|offering\ duathlon\ pass\ benefit|offering\ duathlon\ pass\ benefits|offering\ duathlon\ pass\ benefit\ program|offering\ duathlon\ pass\ benefits\ program|providing\ duathlon\ pass\ benefit|providing\ duathlon\ pass\ benefits|providing\ duathlon\ pass\ benefit\ program|providing\ duathlon\ pass\ benefits\ program|featuring\ duathlon\ pass\ benefit|featuring\ duathlon\ pass\ benefits|featuring\ duathlon\ pass\ benefit\ program|featuring\ duathlon\ pass\ benefits\ program|duathlon\ pass\ benefit\ \&\ rewards|duathlon\ pass\ benefits\ \&\ rewards|duathlon\ pass\ benefit\ \+\ rewards|duathlon\ pass\ benefits\ \+\ rewards|duathlon\ pass\ benefit\ \&\ savings|duathlon\ pass\ benefits\ \&\ savings|duathlon\ pass\ benefit\ \+\ savings|duathlon\ pass\ benefits\ \+\ savings|duathlon\ pass\ benefit\ \&\ discounts|duathlon\ pass\ benefits\ \&\ discounts|duathlon\ pass\ benefit\ \+\ discounts|duathlon\ pass\ benefits\ \+\ discounts|‹duathlon\ pass\ benefit›|‹duathlon\ pass\ benefits›|„duathlon\ pass\ benefit“|„duathlon\ pass\ benefits“|〈duathlon\ pass\ benefit〉|〈duathlon\ pass\ benefits〉|​duathlon\ pass\ benefit|​duathlon\ pass\ benefits|duathlon\ pass\ benefit​|duathlon\ pass\ benefits​|⁠duathlon\ pass\ benefit|⁠duathlon\ pass\ benefits|duathlon\ pass\ benefit⁠|duathlon\ pass\ benefits⁠|﻿duathlon\ pass\ benefit|﻿duathlon\ pass\ benefits|duathlon\ pass\ benefit﻿|duathlon\ pass\ benefits﻿|great\ duathlon\ pass\ benefit|great\ duathlon\ pass\ benefits|great\ duathlon\ pass\ benefit\ program|discounted\ duathlon\ pass\ benefit|discounted\ duathlon\ pass\ benefits|discounted\ duathlon\ pass\ benefit\ program|employer\-paid\ duathlon\ pass\ benefit|employer\-paid\ duathlon\ pass\ benefits|employer\-paid\ duathlon\ pass\ benefit\ program|company\-paid\ duathlon\ pass\ benefit|company\-paid\ duathlon\ pass\ benefits|company\-paid\ duathlon\ pass\ benefit\ program|exclusive\ duathlon\ pass\ benefit|exclusive\ duathlon\ pass\ benefits|exclusive\ duathlon\ pass\ benefit\ program|premium\ duathlon\ pass\ benefit|premium\ duathlon\ pass\ benefits|premium\ duathlon\ pass\ benefit\ program|duathlon\ pass\ benefit\ after\ probation|duathlon\ pass\ benefits\ after\ probation|duathlon\ pass\ benefit\ for\ part\-time\ employees|duathlon\ pass\ benefits\ for\ part\-time\ employees|duathlon\ pass\ benefit\ for\ full\-time\ employees|duathlon\ pass\ benefits\ for\ full\-time\ employees|duathlon\ pass\ benefit\?\?|duathlon\ pass\ benefits\?\?|duathlon\ pass\ benefits!\?|duathlon\ pass\ benefit\ for\ customers|duathlon\ pass\ benefits\ for\ customers|duathlon\ pass\ benefit\ for\ clients|duathlon\ pass\ benefits\ for\ clients|duathlon\ pass\ benefits\ for\ members|duathlon\ pass\ benefit\ for\ subscribers|duathlon\ pass\ benefits\ for\ subscribers|duathlon\ pass\ benefit\ for\ patrons|duathlon\ pass\ benefits\ for\ patrons|duathlon\ pass\ benefit\ for\ shoppers|duathlon\ pass\ benefits\ for\ shoppers|duathlon\ pass\ benefit\ for\ buyers|duathlon\ pass\ benefits\ for\ buyers|duathlon\ pass\ benefit\ for\ users|duathlon\ pass\ benefits\ for\ users|duathlon\ pass\ benefit\ studio|duathlon\ pass\ benefits\ studio|duathlon\ pass\ benefit\ gymnasium|duathlon\ pass\ benefits\ gymnasium|duathlon\ pass\ benefit\ courtyard|duathlon\ pass\ benefits\ courtyard|duathlon\ pass\ benefit\ garden|duathlon\ pass\ benefits\ garden|duathlon\ pass\ benefit\ rooftop|duathlon\ pass\ benefits\ rooftop|duathlon\ pass\ benefit\ clubhouse|duathlon\ pass\ benefits\ clubhouse|duathlon\ pass\ benefit\ lodge|duathlon\ pass\ benefits\ lodge|duathlon\ pass\ benefit\ resort|duathlon\ pass\ benefits\ resort|duathlon\ pass\ benefit\ \$5000|duathlon\ pass\ benefits\ \$5000|duathlon\ pass\ benefit\ worth\ \$5000|duathlon\ pass\ benefits\ worth\ \$5000|duathlon\ pass\ benefit\ up\ to\ \$5000|duathlon\ pass\ benefits\ up\ to\ \$5000|duathlon\ pass\ benefit\ \$925|duathlon\ pass\ benefits\ \$925|duathlon\ pass\ benefit\ \$975|duathlon\ pass\ benefits\ \$975|duathlon\ pass\ benefit\ per\ annum|duathlon\ pass\ benefits\ per\ annum|duathlon\ pass\ benefit\ each\ trimester|duathlon\ pass\ benefits\ each\ trimester|duathlon\ pass\ benefit\ per\ trimester|duathlon\ pass\ benefits\ per\ trimester|duathlon\ pass\ benefit\ every\ academic\ year|duathlon\ pass\ benefits\ every\ academic\ year|duathlon\ pass\ benefit\ each\ academic\ year|duathlon\ pass\ benefits\ each\ academic\ year|claim\ duathlon\ pass\ benefit|claim\ duathlon\ pass\ benefits|redeem\ duathlon\ pass\ benefit|redeem\ duathlon\ pass\ benefits|unlock\ duathlon\ pass\ benefit|unlock\ duathlon\ pass\ benefits|access\ duathlon\ pass\ benefit|access\ duathlon\ pass\ benefits|explore\ duathlon\ pass\ benefit|explore\ duathlon\ pass\ benefits|discover\ duathlon\ pass\ benefit|discover\ duathlon\ pass\ benefits|duathlon\ pass\ benefit\ \&\ bonuses|duathlon\ pass\ benefits\ \&\ bonuses|duathlon\ pass\ benefit\ \+\ bonuses|duathlon\ pass\ benefits\ \+\ bonuses|duathlon\ pass\ benefit\ \&\ offers|duathlon\ pass\ benefits\ \&\ offers|duathlon\ pass\ benefit\ \+\ offers|duathlon\ pass\ benefits\ \+\ offers|duathlon\ pass\ benefit\ \&\ deals|duathlon\ pass\ benefits\ \&\ deals|duathlon\ pass\ benefit\ \+\ deals|duathlon\ pass\ benefits\ \+\ deals|《duathlon\ pass\ benefit》|《duathlon\ pass\ benefits》|「duathlon\ pass\ benefit」|「duathlon\ pass\ benefits」|【duathlon\ pass\ benefit】|【duathlon\ pass\ benefits】|duathlon\ pass\ benefit%|duathlon\ pass\ benefits%|amazing\ duathlon\ pass\ benefit|amazing\ duathlon\ pass\ benefits|amazing\ duathlon\ pass\ benefit\ program|wonderful\ duathlon\ pass\ benefit|wonderful\ duathlon\ pass\ benefits|wonderful\ duathlon\ pass\ benefit\ program|outstanding\ duathlon\ pass\ benefit|outstanding\ duathlon\ pass\ benefits|outstanding\ duathlon\ pass\ benefit\ program|exceptional\ duathlon\ pass\ benefit|exceptional\ duathlon\ pass\ benefits|exceptional\ duathlon\ pass\ benefit\ program|special\ duathlon\ pass\ benefit|special\ duathlon\ pass\ benefits|special\ duathlon\ pass\ benefit\ program|unique\ duathlon\ pass\ benefit|unique\ duathlon\ pass\ benefits|unique\ duathlon\ pass\ benefit\ program|\$200\ duathlon\ pass\ benefit|\$200\ duathlon\ pass\ benefits|\$500\ duathlon\ pass\ benefit|\$500\ duathlon\ pass\ benefits|duathlon\ pass\ benefit\ up\ to\ \$500|duathlon\ pass\ benefits\ up\ to\ \$500|duathlon\ pass\ benefit\ on\ fridays|duathlon\ pass\ benefits\ on\ fridays|duathlon\ pass\ benefit\ on\ weekends|duathlon\ pass\ benefits\ on\ weekends|duathlon\ pass\ benefit\ every\ friday|duathlon\ pass\ benefit\ each\ friday|duathlon\ pass\ benefit\ for\ athletes|duathlon\ pass\ benefits\ for\ athletes|duathlon\ pass\ benefit\ for\ players|duathlon\ pass\ benefits\ for\ players|duathlon\ pass\ benefit\ for\ coaches|duathlon\ pass\ benefits\ for\ coaches|duathlon\ pass\ benefit\ for\ referees|duathlon\ pass\ benefits\ for\ referees|duathlon\ pass\ benefit\ for\ spectators|duathlon\ pass\ benefits\ for\ spectators|duathlon\ pass\ benefit\ for\ fans|duathlon\ pass\ benefits\ for\ fans|duathlon\ pass\ benefit\ for\ supporters|duathlon\ pass\ benefits\ for\ supporters|duathlon\ pass\ benefit\ field|duathlon\ pass\ benefits\ field|duathlon\ pass\ benefit\ court|duathlon\ pass\ benefits\ court|duathlon\ pass\ benefit\ pitch|duathlon\ pass\ benefits\ pitch|duathlon\ pass\ benefit\ rink|duathlon\ pass\ benefits\ rink|duathlon\ pass\ benefit\ pool|duathlon\ pass\ benefits\ pool|duathlon\ pass\ benefit\ track|duathlon\ pass\ benefits\ track|duathlon\ pass\ benefit\ trail|duathlon\ pass\ benefits\ trail|duathlon\ pass\ benefit\ beach|duathlon\ pass\ benefits\ beach|duathlon\ pass\ benefit\ \$5500|duathlon\ pass\ benefits\ \$5500|duathlon\ pass\ benefit\ worth\ \$5500|duathlon\ pass\ benefits\ worth\ \$5500|duathlon\ pass\ benefit\ up\ to\ \$5500|duathlon\ pass\ benefits\ up\ to\ \$5500|duathlon\ pass\ benefit\ \$1025|duathlon\ pass\ benefits\ \$1025|duathlon\ pass\ benefit\ \$1075|duathlon\ pass\ benefits\ \$1075|duathlon\ pass\ benefit\ each\ season|duathlon\ pass\ benefits\ each\ season|duathlon\ pass\ benefit\ per\ season|duathlon\ pass\ benefits\ per\ season|duathlon\ pass\ benefit\ every\ term|duathlon\ pass\ benefits\ every\ term|duathlon\ pass\ benefit\ each\ term|duathlon\ pass\ benefits\ each\ term|duathlon\ pass\ benefit\ per\ term|duathlon\ pass\ benefits\ per\ term|join\ duathlon\ pass\ benefit|join\ duathlon\ pass\ benefits|try\ duathlon\ pass\ benefit|try\ duathlon\ pass\ benefits|book\ duathlon\ pass\ benefit|book\ duathlon\ pass\ benefits|reserve\ duathlon\ pass\ benefit|reserve\ duathlon\ pass\ benefits|schedule\ duathlon\ pass\ benefit|schedule\ duathlon\ pass\ benefits|attend\ duathlon\ pass\ benefit|attend\ duathlon\ pass\ benefits|duathlon\ pass\ benefit\ \&\ prizes|duathlon\ pass\ benefits\ \&\ prizes|duathlon\ pass\ benefit\ \+\ prizes|duathlon\ pass\ benefits\ \+\ prizes|duathlon\ pass\ benefit\ \&\ gifts|duathlon\ pass\ benefits\ \&\ gifts|duathlon\ pass\ benefit\ \+\ gifts|duathlon\ pass\ benefits\ \+\ gifts|duathlon\ pass\ benefit\ \&\ treats|duathlon\ pass\ benefits\ \&\ treats|duathlon\ pass\ benefit\ \+\ treats|duathlon\ pass\ benefits\ \+\ treats|〔duathlon\ pass\ benefit〕|〔duathlon\ pass\ benefits〕|『duathlon\ pass\ benefit』|『duathlon\ pass\ benefits』|duathlon\ pass\ benefit_|duathlon\ pass\ benefits_|duathlon\ pass\ benefit>|duathlon\ pass\ benefits>|our\ weekly\ duathlon\ pass\ benefit|our\ weekly\ duathlon\ pass\ benefits|our\ monthly\ duathlon\ pass\ benefit|our\ monthly\ duathlon\ pass\ benefits|duathlon\ pass\ benefits\ of\ \$75|weekly\ duathlon\ pass\ benefits\ package|duathlon\ pass\ benefit\ for\ casual\ staff|duathlon\ pass\ benefits\ for\ casual\ staff|duathlon\ pass\ benefit\ for\ agency\ staff|duathlon\ pass\ benefits\ for\ agency\ staff|duathlon\ pass\ benefit\ for\ associates|duathlon\ pass\ benefits\ for\ associates|duathlon\ pass\ benefit\ for\ consultants|duathlon\ pass\ benefits\ for\ consultants|duathlon\ pass\ benefit\ for\ bar\ staff|duathlon\ pass\ benefits\ for\ bar\ staff|duathlon\ pass\ benefit\ for\ leadership|duathlon\ pass\ benefits\ for\ leadership|duathlon\ pass\ benefit\ for\ supervisors|duathlon\ pass\ benefits\ for\ supervisors|duathlon\ pass\ benefit\ of\ 200\ dollars|duathlon\ pass\ benefits\ of\ 200\ dollars|duathlon\ pass\ benefit\ for\ employees\ only|duathlon\ pass\ benefits\ for\ employees\ only|duathlon\ pass\ benefit\ up\ to\ \$50|duathlon\ pass\ benefits\ up\ to\ \$50|duathlon\ pass\ benefit\ \$50|duathlon\ pass\ benefits\ \$50|duathlon\ pass\ benefit\ \-\ free|duathlon\ pass\ benefits\ \-\ free|duathlon\ pass\ benefit\ starting\ now|duathlon\ pass\ benefits\ starting\ now|unlimited\ duathlon\ pass\ benefit|unlimited\ duathlon\ pass\ benefits|unlimited\ duathlon\ pass\ benefit\ program|full\ duathlon\ pass\ benefit|full\ duathlon\ pass\ benefits|full\ duathlon\ pass\ benefit\ program|comprehensive\ duathlon\ pass\ benefit|comprehensive\ duathlon\ pass\ benefits|comprehensive\ duathlon\ pass\ benefit\ program|onsite\ duathlon\ pass\ benefit|onsite\ duathlon\ pass\ benefits|onsite\ duathlon\ pass\ benefit\ program|on\-site\ duathlon\ pass\ benefit|on\-site\ duathlon\ pass\ benefits|on\-site\ duathlon\ pass\ benefit\ program|duathlon\ pass\ benefit\ programme|duathlon\ pass\ benefits\ programme|duathlon\ pass\ benefit\ programmes|duathlon\ pass\ benefit\ \(annual\)|duathlon\ pass\ benefits\ \(annual\)|duathlon\ pass\ benefit\ covered|duathlon\ pass\ benefits\ covered|duathlon\ pass\ benefit\ upon\ joining|duathlon\ pass\ benefits\ upon\ joining|duathlon\ pass\ benefit\ on\ joining|duathlon\ pass\ benefit\ when\ you\ join|duathlon\ pass\ benefit\ program:|duathlon\ pass\ benefit\ program\?|duathlon\ pass\ benefits\ program:|\*\*duathlon\ pass\ benefit\ program\*\*|\*duathlon\ pass\ benefit\ program\*|duathlon\ pass\ benefit\ deals|duathlon\ pass\ benefit\ offers|duathlon\ pass\ benefits\ deals|duathlon\ pass\ benefits\ offers|duathlon\ pass\ benefit\ included\?|duathlon\ pass\ benefits\ included\?|duathlon\ passes\ benefit|duathlon\ passes\ benefits|duathlon\ pass\ benefit\ guaranteed|duathlon\ pass\ benefits\ guaranteed|duathlon\ pass\ benefit\ on\ us|duathlon\ pass\ benefits\ on\ us|duathlon\ pass\ benefit\ too|duathlon\ pass\ benefits\ too|duathlon\ pass\ benefit\ in\ pay|duathlon\ pass\ benefits\ in\ pay|duathlon\ pass\ benefit\ \(level\ 2\)|duathlon\ pass\ benefits\ \(level\ 2\)|duathlon\ pass\ benefit\ level\ 2|duathlon\ pass\ benefits\ level\ 2|duathlon\ pass\ benefit\ \(level\ 3\)|duathlon\ pass\ benefit\ level\ 3)[.!)]?$/.test(x));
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
