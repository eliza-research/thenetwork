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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:cuju\ ticket\ benefit|cuju\ ticket\ benefit\ program|cuju\ ticket\ provided\ benefit|cuju\ ticket\ allowance\ benefit|cuju\ ticket\ stipend\ benefit|cuju\ ticket\ coverage\ benefit|cuju\ ticket\ perk\ benefit\ program|cuju\ ticket\ access\ benefit\ program|cuju\ ticket\ benefit\ provided|employee\ cuju\ ticket\ benefit|cuju\ ticket\ benefit\ program\ provided|cuju\ ticket\ benefits|cuju\ ticket\ benefit\ included|cuju\ ticket\ benefit\ package|includes\ cuju\ ticket\ benefit|free\ cuju\ ticket\ benefit|cuju\ ticket\ benefit\-program|cuju\-ticket\ benefit\-program|cuju\ ticket\ benefit\ plan|cuju\ ticket\ benefit\ offered|cuju\ ticket\ benefits\ program|cuju\ ticket\-benefit|cuju\-ticket\ benefit|cuju\-ticket\-benefit|cuju\ ticket\-benefit\ program|cuju\ ticket\ benefits\ package|employee\ cuju\ ticket\ benefits|cuju\ ticket\ benefits\ included|cuju\-ticket\ benefits|cuju\ ticket\ benefits\ plan|cuju\ ticket\ benefits\ offered|includes\ cuju\ ticket\ benefits|free\ cuju\ ticket\ benefits|a\ cuju\ ticket\ benefit|the\ cuju\ ticket\ benefit|\(cuju\ ticket\ benefit\)|cuju\ ticket\ benefit\?|cuju\ ticket\ benefit:|cuju\ ticket\ benefits\ program\ provided|cuju–ticket\ benefit|a\ cuju\ ticket\ benefits|the\ cuju\ ticket\ benefits|free\ cuju\ ticket\ benefits\ program|includes\ cuju\ ticket\ benefit\ program|free\ cuju\ ticket\ benefit\ program|cuju\ ticket\ benefit\ available|cuju\ ticket\ benefits\ available|employee\ cuju\ ticket\ benefits\ program|our\ cuju\ ticket\ benefit|with\ cuju\ ticket\ benefit|cuju\ ticket–benefit|cuju\ ticket\ benefit\ for\ employees|cuju\ ticket\ benefits\ for\ employees|cuju\ ticket\ benefit\ for\ all\ employees|cuju\ ticket\ benefits\ for\ all\ employees|cuju\ ticket\ benefit\ for\ staff|cuju\ ticket\ benefits\ for\ staff|cuju\ ticket\ benefit\ for\ all\ staff|cuju\ ticket\ benefits\ for\ all\ staff|cuju—ticket\ benefit|cuju\ ticket—benefit|cuju—ticket\ benefits|cuju\ ticket—benefits|cuju–ticket\ benefits|cuju\ ticket–benefits|cuju\ ticket\-benefits|cuju\-ticket\-benefits|cuju\ ticket\-benefits\ program|cuju\-ticket\ benefits\ program|cuju\-ticket\ benefit\ program|cuju\-ticket\ benefit\ plan|cuju\-ticket\ benefits\ plan|cuju\ ticket\ benefit\ programs|cuju\ ticket\ benefits\ programs|cuju\ ticket\ benefits\-program|cuju–ticket\ benefit\ program|cuju—ticket\ benefit\ program|a\ cuju\ ticket\ benefit\ program|the\ cuju\ ticket\ benefit\ program|a\ cuju\ ticket\ benefits\ program|cuju–ticket–benefit|cuju–ticket–benefits|cuju—ticket—benefit|cuju\ ticket\ benefit\ for\ team|cuju\ ticket\ benefits\ for\ team|cuju\ ticket\ benefit\ for\ the\ team|cuju\ ticket\ benefits\ for\ the\ team|including\ cuju\ ticket\ benefit|including\ cuju\ ticket\ benefits|includes\ a\ cuju\ ticket\ benefit|includes\ the\ cuju\ ticket\ benefit|including\ a\ cuju\ ticket\ benefit|including\ the\ cuju\ ticket\ benefit|your\ cuju\ ticket\ benefit|cuju\ ticket\ benefit\ packages|cuju\ ticket\ benefit\ plans|cuju\ ticket\ benefits\ packages|cuju\ ticket\ benefits\ plans|cuju\ ticket\ benefit\ for\ everyone|cuju\ ticket\ benefits\ for\ everyone|cuju\ ticket\ benefit\ for\ members|cuju\ ticket\ benefit\ for\ workers|cuju—ticket—benefits|cuju\ ticket\ benefit\ for\ team\ members|cuju\ ticket\ benefits\ for\ team\ members|cuju\ ticket\ benefit\ for\ the\ team\ members|cuju\ ticket\ benefit\ for\ all\ team\ members|cuju\ ticket\ benefit\ for\ colleagues|cuju\ ticket\ benefits\ for\ colleagues|cuju\ ticket\ benefit\ for\ teammates|cuju\ ticket\ benefits\ for\ teammates|cuju\ ticket\ benefits\ for\ workers|cuju\ ticket\ benefit\ for\ all\ workers|cuju\ ticket\ benefit\ for\ personnel|cuju\ ticket\ benefits\ for\ personnel|cuju\ ticket\ benefits\ for\ all\ workers|cuju\ ticket\ benefit\ for\ all\ colleagues|cuju\ ticket\ benefits\ for\ all\ colleagues|cuju\ ticket\ benefit\ for\ all\ teammates|cuju\ ticket\ benefits\ for\ all\ teammates|cuju\ ticket\ benefit\ for\ all\ personnel|cuju\ ticket\ benefits\ for\ all\ personnel|cuju\ ticket\ benefits\ for\ all\ members|cuju\ ticket\ benefit\ for\ all\ members|cuju\ ticket\ benefit\ program\ for\ employees|cuju\ ticket\ benefits\ program\ for\ employees|cuju\ ticket\ benefit\ plan\ for\ staff|cuju\ ticket\ benefits\ plan\ for\ staff|cuju\ ticket\ benefit\ program\ for\ staff|cuju\ ticket\ benefit\ plan\ for\ employees|cuju\ ticket\ benefits\ program\ for\ staff|cuju\ ticket\ benefits\ plan\ for\ employees|cuju\ ticket\ benefit\ for\ our\ staff|cuju\ ticket\ benefits\ for\ our\ staff|cuju\ ticket\ benefit\ for\ our\ team|cuju\ ticket\ benefits\ for\ our\ team|cuju\ ticket\ benefit\ for\ our\ employees|employee\ cuju\ ticket\ benefit\ program|employee\ cuju\ ticket\ benefit\ plan|employees\ cuju\ ticket\ benefit\ program|staff\ cuju\ ticket\ benefit\ program|monthly\ cuju\ ticket\ benefit|monthly\ cuju\ ticket\ benefits|monthly\ cuju\ ticket\ benefit\ program|monthly\ cuju\ ticket\ benefits\ program|monthly\ cuju\ ticket\ benefit\ plan|monthly\ cuju\ ticket\ benefits\ plan|free\ cuju\ ticket\ benefit\ plan|free\ cuju\ ticket\ benefits\ plan|cuju\ ticket\ benefit\ plan\ provided|cuju\ ticket\ benefits\ plan\ provided|cuju\ ticket\ benefit\ package\ provided|our\ cuju\ ticket\ benefits|cuju\-ticket\ benefit\ for\ staff|cuju\-ticket\ benefits\ for\ staff|cuju\-ticket\ benefit\ for\ employees|cuju\-ticket\ benefit\ for\ team|cuju\-ticket\ benefit\ for\ all\ employees|cuju\-ticket\ benefit\ for\ all\ staff|cuju\ ticket\ benefit\ for\ contractors|cuju\ ticket\ benefits\ for\ contractors|cuju\ ticket\ benefit\ scheme|cuju\ ticket\ benefits\ scheme|a\ cuju\-ticket\-benefit|a\ cuju\-ticket\ benefit|a\ cuju\ ticket\-benefit|the\ cuju\-ticket\-benefit|the\ cuju\-ticket\ benefits|the\ cuju\ ticket\-benefits|the\ cuju\-ticket\-benefits|cuju\-ticket\ benefits\ programs|cuju\-ticket\-benefits\ programs|cuju\ ticket\-benefits\ programs|annual\ cuju\ ticket\ benefit|annual\ cuju\ ticket\ benefits|annual\ cuju\ ticket\ benefit\ program|annual\ cuju\ ticket\ benefit\ plan|cuju\ ticket\ benefit\ for\ interns|cuju\ ticket\ benefits\ for\ interns|cuju\ ticket\ benefit\ program\ for\ interns|generous\ cuju\ ticket\ benefit|generous\ cuju\ ticket\ benefits|cuju\ ticket\ benefit\ for\ you|cuju\ ticket\ benefits\ for\ you|with\ a\ cuju\ ticket\ benefit|with\ a\ cuju\ ticket\ benefits|cuju\ ticket\ benefit\ program\ for\ team|cuju\ ticket\ benefits\ program\ for\ team|cuju\ ticket\ benefit\ plan\ for\ team|cuju\ ticket\ benefits\ plan\ for\ team|cuju\ ticket\ benefit\ program\ for\ the\ team|cuju\ ticket\ benefit\ plan\ for\ the\ team|cuju\ ticket\ benefit\ program\ for\ our\ team|cuju\ ticket\ benefit\ plan\ for\ our\ team|cuju\ ticket\ benefit\ package\ for\ team|cuju\ ticket\ benefits\ package\ for\ team|cuju\ ticket\ benefit\ programs\ for\ team|cuju\ ticket\ benefit\ plans\ for\ team|cuju\ ticket\ benefit\ for\ new\ hires|cuju\ ticket\ benefits\ for\ new\ hires|cuju\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ cuju\ ticket\ benefit|quarterly\ cuju\ ticket\ benefits|quarterly\ cuju\ ticket\ benefit\ program|quarterly\ cuju\ ticket\ benefit\ plan|cuju\ tickets\ benefit|cuju\ tickets\ benefits|cuju\ ticket\ benefit\ monthly|cuju\ ticket\ benefits\ monthly|wellness\ cuju\ ticket\ benefit|cuju\ ticket\ benefit\.\.\.|cuju\ ticket\ benefit\ program\ for\ all\ employees|cuju\ ticket\ benefit\ plan\ for\ all\ staff|cuju\ ticket\ benefit\ package\ for\ employees|cuju\ ticket\ benefit\ program\ for\ contractors|cuju\ ticket\ benefit\ scheme\ for\ employees|cuju\ ticket\ benefit\ available\ for\ employees|cuju\ ticket\ benefit\ included\ for\ staff|cuju\ ticket\ benefit\ stipend|cuju\ ticket\ benefit\ of\ \$100|cuju\ ticket\ benefits\ program\ for\ all\ employees|cuju\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ cuju\ ticket\ benefit|free\ monthly\ cuju\ ticket\ benefits|monthly\ free\ cuju\ ticket\ benefit|free\ weekly\ cuju\ ticket\ benefit|free\ annual\ cuju\ ticket\ benefit|free\ quarterly\ cuju\ ticket\ benefit|weekly\ cuju\ ticket\ benefit|weekly\ cuju\ ticket\ benefits|daily\ cuju\ ticket\ benefit|daily\ cuju\ ticket\ benefits|generous\ cuju\ ticket\ benefit\ program|generous\ cuju\ ticket\ benefits\ program|generous\ cuju\ ticket\ benefit\ plan|generous\ cuju\ ticket\ benefit\ package|monthly\ cuju\ ticket\ benefit\ package|monthly\ cuju\ ticket\ benefits\ package|annual\ cuju\ ticket\ benefit\ package|quarterly\ cuju\ ticket\ benefit\ package|weekly\ cuju\ ticket\ benefit\ package|monthly\ cuju\ ticket\ stipend\ benefit|cuju\ ticket\ benefit\ entitlement|cuju\ ticket\ benefits\ entitlement|cuju\ ticket\ benefit\ offer|cuju\ ticket\ benefits\ offer|cuju\ ticket\ benefit\ perk|cuju\ ticket\ benefits\ perk|cuju\ ticket\ benefit\ available\ for\ staff|cuju\ ticket\ benefit\ \(included\)|cuju\ ticket\ benefits\ \(included\)|free\ cuju\ ticket\ benefit\ for\ staff|free\ cuju\ ticket\ benefits\ for\ staff|free\ cuju\ ticket\ benefit\ for\ employees|free\ cuju\ ticket\ benefits\ for\ employees|free\ cuju\ ticket\ benefit\ for\ team|free\ cuju\ ticket\ benefit\ for\ all\ staff|free\ cuju\ ticket\ benefit\ for\ our\ staff|free\ cuju\ ticket\ benefit\ for\ our\ team|our\ cuju\ ticket\ benefit\ program|our\ cuju\ ticket\ benefits\ program|our\ cuju\ ticket\ benefit\ plan|our\ cuju\ ticket\ benefits\ plan|our\ cuju\ ticket\ benefit\ package|our\ cuju\ ticket\ benefits\ package|your\ cuju\ ticket\ benefit\ program|your\ cuju\ ticket\ benefit\ plan|cuju\ ticket\ benefit\ for\ remote\ staff|cuju\ ticket\ benefits\ for\ remote\ staff|cuju\ ticket\ benefit\ for\ remote\ employees|cuju\ ticket\ benefits\ for\ remote\ employees|cuju\ ticket\ benefit\ for\ remote\ team|cuju\ ticket\ benefit\ for\ remote\ workers|cuju\ ticket\ benefit\ for\ remote\ team\ members|remote\ cuju\ ticket\ benefit|remote\ cuju\ ticket\ benefits|remote\ cuju\ ticket\ benefit\ program|cuju\ ticket\ benefit\ for\ hybrid\ staff|cuju\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ cuju\ ticket\ benefit|cuju\ ticket\ benefit\ for\ on\-site\ staff|staff\ cuju\ ticket\ benefit|staff\ cuju\ ticket\ benefits|cuju\ ticket\ benefit\ schemes|cuju\ ticket\ benefits\ schemes|cuju\ ticket\ benefit\ of\ \$50|cuju\ ticket\ benefits\ of\ \$50|cuju\ ticket\ benefit\ of\ \$25|cuju\ ticket\ benefit\ of\ \$200|monthly\ free\ cuju\ ticket\ benefits|free\ monthly\ cuju\ ticket\ benefit\ program|with\ cuju\ ticket\ benefits|with\ the\ cuju\ ticket\ benefit|with\ the\ cuju\ ticket\ benefits|our\ cuju\ ticket\ benefit\ for\ staff|our\ cuju\ ticket\ benefits\ for\ staff|our\ cuju\ ticket\ benefit\ for\ employees|our\ cuju\ ticket\ benefit\ for\ team|your\ cuju\ ticket\ benefit\ for\ staff|cuju\ ticket\ benefits\ provided|cuju\ ticket\ benefit\ provided\ for\ staff|weekly\ cuju\ ticket\ benefit\ program|weekly\ cuju\ ticket\ benefits\ program|weekly\ cuju\ ticket\ benefit\ plan|daily\ cuju\ ticket\ benefit\ program|cuju\ ticket\ benefit\ for\ part\-timers|cuju\ ticket\ benefits\ for\ part\-timers|cuju\ ticket\ benefit\ for\ part\-time\ staff|cuju\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ cuju\ ticket\ benefit|complimentary\ cuju\ ticket\ benefits|cuju\ ticket\ benefit\ for\ vendors|cuju\ ticket\ benefits\ for\ vendors|cuju\ ticket\ benefit\ onsite|cuju\ ticket\ benefits\ onsite|cuju\ ticket\ benefit\ on\-site|cuju\ ticket\ benefit\ for\ seasonal\ staff|cuju\ ticket\ benefits\ for\ seasonal\ staff|cuju\ ticket\ benefit\ for\ temporary\ staff|cuju\ ticket\ benefits\ for\ temporary\ staff|cuju\ ticket\ benefit\ for\ contract\ staff|cuju\ ticket\ benefits\ for\ contract\ staff|cuju\ ticket\ benefits\ for\ on\-site\ staff|cuju\ ticket\ benefits\ for\ on\-site\ employees|cuju\ ticket\ benefits\ for\ hybrid\ staff|cuju\ ticket\ benefits\ for\ hybrid\ employees|cuju\ ticket\ benefit\ for\ hybrid\ team|cuju\ ticket\ benefits\ for\ hybrid\ team|cuju\ ticket\ benefits\ for\ remote\ workers|cuju\ ticket\ benefit\ for\ on\-site\ team|cuju\ ticket\ benefits\ for\ on\-site\ team|cuju\ ticket\ benefit\ for\ on\-site\ workers|cuju\ ticket\ benefits\ for\ on\-site\ workers|cuju\ ticket\ benefit\ included\ for\ everyone|cuju\ ticket\ benefits\ included\ for\ everyone|cuju\ ticket\ benefit\ \(free\)|cuju\ ticket\ benefits\ \(free\)|cuju\ ticket\ benefit\ for\ seasonal\ employees|cuju\ ticket\ benefit\ for\ temporary\ employees|seasonal\ cuju\ ticket\ benefit|temporary\ cuju\ ticket\ benefit|cuju\ ticket\ benefit\ for\ seasonal\ workers|cuju\ ticket\ benefits\ for\ seasonal\ workers|cuju\ ticket\ benefit\ for\ contract\ workers|cuju\ ticket\ benefits\ for\ contract\ workers|cuju\ ticket\ benefit\ for\ hybrid\ workers|cuju\ ticket\ benefits\ for\ hybrid\ workers|cuju\ ticket\ benefit\ options|cuju\ ticket\ benefits\ options|cuju\ ticket\ benefit\ option|cuju\ ticket\ benefit\ for\ volunteers|cuju\ ticket\ benefits\ for\ volunteers|cuju\ ticket\ benefits\?|cuju\ ticket\ benefits:|cuju\ ticket\ benefits\.|cuju\ ticket\ benefits!|cuju\ ticket\ benefits\)|cuju\ ticket\ benefit\ included\ for\ all|employees\ cuju\ ticket\ benefit|employees\ cuju\ ticket\ benefits|a\ cuju\ ticket\ benefit\ for\ employees|a\ cuju\ ticket\ benefit\ for\ staff|the\ cuju\ ticket\ benefit\ for\ employees|the\ cuju\ ticket\ benefit\ for\ staff|cuju\ ticket\ benefit\ for\ the\ whole\ team|cuju\ ticket\ benefits\ for\ the\ whole\ team|cuju\ ticket\ benefit\ for\ everybody|cuju\ ticket\ benefits\ for\ everybody|paid\ cuju\ ticket\ benefit|paid\ cuju\ ticket\ benefits|cuju\ ticket\ benefit\ reimbursement|cuju\ ticket\ benefits\ reimbursement|cuju\ ticket\ benefit\ for\ new\ staff|cuju\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ cuju\ ticket\ benefit|includes\ generous\ cuju\ ticket\ benefit|cuju\ ticket\ benefit\ for\ new\ employees|cuju\ ticket\ benefits\ for\ new\ employees|cuju\ ticket\ benefit\ for\ all|cuju\ ticket\ benefits\ for\ all|cuju\ ticket\ benefit\ for\ the\ staff|cuju\ ticket\ benefits\ for\ the\ staff|cuju\ ticket\ benefit\ for\ the\ employees|cuju\ ticket\ benefits\ for\ the\ employees|cuju\ ticket\ benefit\ for\ people|cuju\ ticket\ benefits\ for\ people|cuju\ ticket\ benefit\ for\ the\ office|cuju\ ticket\ benefits\ for\ the\ office|offers\ cuju\ ticket\ benefit|offers\ cuju\ ticket\ benefits|cuju\ ticket\ benefit\ at\ no\ cost|cuju\ ticket\ benefits\ at\ no\ cost|cuju\ ticket\ benefit\ annually|cuju\ ticket\ benefits\ annually|cuju\ ticket\ benefit\ yearly|cuju\ ticket\ benefits\ yearly|cuju\ ticket\ benefit\ for\ staff\ members|cuju\ ticket\ benefits\ for\ staff\ members|cuju\ ticket\ benefit\ of\ \$75|cuju\ ticket\ benefit\ of\ \$150|cuju\ ticket\ benefit\ of\ \$1000|yearly\ cuju\ ticket\ benefit|yearly\ cuju\ ticket\ benefits|we\ offer\ a\ cuju\ ticket\ benefit|we\ offer\ cuju\ ticket\ benefit|cuju\ ticket\ benefit\ applies|cuju\ ticket\ benefits\ apply|cuju\ ticket\ benefit\ eligibility|cuju\ ticket\ benefits\ eligibility|cuju\ ticket\ benefit\ for\ freelancers|cuju\ ticket\ benefits\ for\ freelancers|cuju\ ticket\ benefit\ for\ gig\ workers|cuju\ ticket\ benefit\ for\ shift\ workers|cuju\ ticket\ benefit\ for\ night\ staff|cuju\ ticket\ benefit\ for\ weekend\ staff|cuju\ ticket\ benefit\ for\ hourly\ staff|cuju\ ticket\ benefit\ for\ managers|cuju\ ticket\ benefit\ for\ directors|cuju\ ticket\ benefit\ for\ drivers|cuju\ ticket\ benefit\ for\ nurses|cuju\ ticket\ benefit\ for\ trainees|cuju\ ticket\ benefit\ for\ part\-time\ workers|cuju\ ticket\ benefits\ for\ part\-time\ workers|cuju\ ticket\ benefit\ for\ full\-time\ workers|cuju\ ticket\ benefits\ for\ full\-time\ workers|cuju\ ticket\ benefit\ for\ our\ contractors|cuju\ ticket\ benefits\ for\ our\ contractors|cuju\ ticket\ benefit\ of\ \$250|cuju\ ticket\ benefit\ of\ \$300|cuju\ ticket\ benefit\ worth\ \$100|cuju\ ticket\ benefit\ worth\ \$500|cuju\ ticket\ benefit\ up\ to\ \$100|cuju\ ticket\ benefits\ up\ to\ \$100|cuju\ ticket\ benefit\ \(monthly\)|cuju\ ticket\ benefits\ \(monthly\)|cuju\ ticket\ benefit\ \(remote\)|cuju\ ticket\ benefit\ \(for\ employees\)|cuju\ ticket\ benefit\ subsidy|cuju\ ticket\ benefit\ discount|cuju\ ticket\ benefit\ voucher|subsidized\ cuju\ ticket\ benefit|subsidized\ cuju\ ticket\ benefits|company\ cuju\ ticket\ benefit|company\ cuju\ ticket\ benefits|cuju\ ticket\ benefit\ –\ program|cuju\ ticket\ benefit\ –\ included|cuju\ ticket\ benefit!!|cuju\ ticket\ benefits!!|cuju\ ticket\ benefit!\?|cuju\ ticket\ benefit\ for\ students|cuju\ ticket\ benefits\ for\ students|cuju\ ticket\ benefit\ for\ learners|cuju\ ticket\ benefits\ for\ learners|cuju\ ticket\ benefit\ for\ pupils|cuju\ ticket\ benefit\ for\ teachers|cuju\ ticket\ benefit\ for\ parents|cuju\ ticket\ benefit\ for\ graduates|cuju\ ticket\ benefit\ for\ alumni|cuju\ ticket\ benefit\ for\ a\ student|student\ cuju\ ticket\ benefit|student\ cuju\ ticket\ benefits|cuju\ ticket\ benefit\ credit|cuju\ ticket\ benefits\ credit|cuju\ ticket\ benefit\ credits|cuju\ ticket\ benefit\ worth\ \$250|cuju\ ticket\ benefits\ worth\ \$250|cuju\ ticket\ benefit\ worth\ \$50|cuju\ ticket\ benefit\ worth\ \$200|cuju\ ticket\ benefit\ worth\ \$75|cuju\ ticket\ benefit\ worth\ \$150|cuju\ ticket\ benefit\ of\ \$500|cuju\ ticket\ benefits\ of\ \$500|cuju\ ticket\ benefit\ up\ to\ \$250|cuju\ ticket\ benefits\ up\ to\ \$250|cuju\ ticket\ benefit\ allowance|cuju\ ticket\ benefits\ allowance|cuju\ ticket\ benefit\ cashback|cuju\ ticket\ benefit\ rebate|cuju\ ticket\ benefit\ refund|cuju\ ticket\ benefit\-programs|cuju\ ticket\ benefits\-programs|cuju\ ticket\ benefit\-plans|cuju\ ticket\ benefit\-packages|cuju\ ticket\ benefit–program|cuju\ ticket\ benefit–programs|cuju\ ticket\ benefit–plan|cuju\ ticket\ benefit–plans|cuju\ ticket\ benefit–package|cuju\ ticket\ benefit–packages|cuju\ ticket\ benefits–program|cuju\ ticket\ benefits–programs|cuju\ ticket\ benefit—program|cuju\ ticket\ benefit—programs|cuju\ ticket\ benefit—plan|cuju\ ticket\ benefit—package|cuju\ ticket\ benefit\ \(staff\)|cuju\ ticket\ benefits\ \(staff\)|cuju\ ticket\ benefit\ \(employees\)|cuju\ ticket\ benefit\ \(team\)|cuju\ ticket\ benefit\ \(all\ staff\)|cuju\ ticket\ benefit\ \(everyone\)|cuju\ ticket\ benefit\ \(for\ staff\)|no\ cuju\ ticket\ benefit|no\ cuju\ ticket\ benefits|cuju\ ticket\ benefit\ policy|cuju\ ticket\ benefits\ policy|cuju\ ticket\ benefit\ policies|cuju\ ticket\ benefits–plan|cuju\ ticket\ benefits–plans|cuju\ ticket\ benefits–package|cuju\ ticket\ benefits–packages|cuju\ ticket\ benefits—program|cuju\ ticket\ benefits—programs|cuju\ ticket\ benefits—plan|cuju\ ticket\ benefits—plans|cuju\ ticket\ benefits—package|cuju\ ticket\ benefits—packages|cuju\ ticket\ benefit—plans|cuju\ ticket\ benefit—packages|cuju\ ticket\ benefit\-perk|cuju\ ticket\ benefit\-perks|cuju\ ticket\ benefits\-perk|cuju\ ticket\ benefit\-scheme|cuju\ ticket\ benefit\-schemes|cuju\ ticket\ benefit\-option|cuju\ ticket\ benefit\-options|cuju\ ticket\ benefit\-policy|cuju\ ticket\ benefit\-policies|cuju\ ticket\ benefit\-entitlement|cuju\ ticket\ benefit\-reimbursement|cuju\ ticket\ benefit\-stipend|cuju\ ticket\ benefit\-allowance|a\ cuju\ ticket\ benefit\ plan|a\ cuju\ ticket\ benefit\ plans|a\ cuju\ ticket\ benefit\ package|a\ cuju\ ticket\ benefit\ packages|a\ cuju\ ticket\ benefits\ plan|a\ cuju\ ticket\ benefits\ package|a\ cuju\ ticket\ benefit\ perk|a\ cuju\ ticket\ benefit\ scheme|a\ cuju\ ticket\ benefit\ policy|the\ cuju\ ticket\ benefit\ plan|the\ cuju\ ticket\ benefit\ package|the\ cuju\ ticket\ benefits\ plan|the\ cuju\ ticket\ benefits\ package|the\ cuju\ ticket\ benefit\ perk|the\ cuju\ ticket\ benefit\ scheme|cuju\ ticket\ benefit\ today|cuju\ ticket\ benefits\ today|cuju\ ticket\ benefit\ now|cuju\ ticket\ benefits\ now|cuju\ ticket\ benefit\ plan\ today|cuju\ ticket\ benefit\ program\ today|cuju\ ticket\ benefit\ of\ \$400|cuju\ ticket\ benefits\ of\ \$400|cuju\ ticket\ benefit\ worth\ \$400|cuju\ ticket\ benefits\ worth\ \$400|cuju\ ticket\ benefit\ up\ to\ \$400|cuju\ ticket\ benefits\ up\ to\ \$400|cuju\ ticket\ benefit\ of\ \$600|cuju\ ticket\ benefits\ of\ \$600|cuju\ ticket\ benefit\ worth\ \$600|cuju\ ticket\ benefits\ worth\ \$600|cuju\ ticket\ benefit\ up\ to\ \$600|cuju\ ticket\ benefits\ up\ to\ \$600|cuju\ ticket\ benefit\ of\ \$800|cuju\ ticket\ benefits\ of\ \$800|cuju\ ticket\ benefit\ worth\ \$800|cuju\ ticket\ benefits\ worth\ \$800|cuju\ ticket\ benefit\ up\ to\ \$800|cuju\ ticket\ benefits\ up\ to\ \$800|cuju\ ticket\ benefit\ for\ dads|cuju\ ticket\ benefits\ for\ dads|cuju\ ticket\ benefit\ for\ fathers|cuju\ ticket\ benefits\ for\ fathers|cuju\ ticket\ benefits\ for\ parents|cuju\ ticket\ benefit\ for\ crew|cuju\ ticket\ benefits\ for\ crew|cuju\ ticket\ benefit\ for\ aides|cuju\ ticket\ benefits\ for\ aides|cuju\ ticket\ benefit\ for\ temps|cuju\ ticket\ benefits\ for\ temps|cuju\ ticket\ benefit\ for\ helpers|cuju\ ticket\ benefits\ for\ helpers|cuju\ ticket\ benefit\ for\ apprentices|cuju\ ticket\ benefits\ for\ apprentices|cuju\ ticket\ benefit\ for\ applicants|cuju\ ticket\ benefits\ for\ applicants|cuju\ ticket\ benefit\ for\ candidates|cuju\ ticket\ benefits\ for\ candidates|cuju\ ticket\ benefit\ for\ executives|cuju\ ticket\ benefits\ for\ executives|cuju\ ticket\ benefit\ bonus|cuju\ ticket\ benefits\ bonus|cuju\ ticket\ benefit\ grant|cuju\ ticket\ benefits\ grant|cuju\ ticket\ benefit\ points|cuju\ ticket\ benefits\ points|cuju\ ticket\ benefit\ reward|cuju\ ticket\ benefits\ reward|cuju\ ticket\ benefit\ coverage|cuju\ ticket\ benefits\ coverage|cuju\ ticket\ benefit\ fund|cuju\ ticket\ benefits\ fund|cuju\ ticket\ benefit\ support|cuju\ ticket\ benefits\ support|additional\ cuju\ ticket\ benefit|additional\ cuju\ ticket\ benefits|extra\ cuju\ ticket\ benefit|extra\ cuju\ ticket\ benefits|cuju\ ticket\ benefit\ \$400|cuju\ ticket\ benefits\ \$400|cuju\ ticket\ benefit\ \$600|cuju\ ticket\ benefits\ \$600|cuju\ ticket\ benefit\ \$800|cuju\ ticket\ benefits\ \$800|cuju\ ticket\ benefit\ \$900|cuju\ ticket\ benefits\ \$900|cuju\ ticket\ benefit\ of\ \$900|cuju\ ticket\ benefits\ of\ \$900|cuju\ ticket\ benefit\ worth\ \$900|cuju\ ticket\ benefits\ worth\ \$900|cuju\ ticket\ benefit\ up\ to\ \$900|cuju\ ticket\ benefits\ up\ to\ \$900|cuju\ ticket\ benefit\ for\ moms|cuju\ ticket\ benefits\ for\ moms|cuju\ ticket\ benefit\ for\ mothers|cuju\ ticket\ benefits\ for\ mothers|cuju\ ticket\ benefit\ for\ kids|cuju\ ticket\ benefits\ for\ kids|cuju\ ticket\ benefit\ for\ children|cuju\ ticket\ benefits\ for\ children|cuju\ ticket\ benefit\ for\ seniors|cuju\ ticket\ benefits\ for\ seniors|cuju\ ticket\ benefit\ for\ retirees|cuju\ ticket\ benefits\ for\ retirees|cuju\ ticket\ benefit\ for\ veterans|cuju\ ticket\ benefits\ for\ veterans|cuju\ ticket\ benefit\ for\ spouses|cuju\ ticket\ benefits\ for\ spouses|cuju\ ticket\ benefit\ for\ partners|cuju\ ticket\ benefits\ for\ partners|cuju\ ticket\ benefit\ for\ families|cuju\ ticket\ benefits\ for\ families|cuju\ ticket\ benefit\ for\ dependents|cuju\ ticket\ benefits\ for\ dependents|cuju\ ticket\ benefit\ card|cuju\ ticket\ benefits\ card|cuju\ ticket\ benefit\ pass|cuju\ ticket\ benefits\ pass|cuju\ ticket\ benefit\ access|cuju\ ticket\ benefits\ access|cuju\ ticket\ benefit\ entry|cuju\ ticket\ benefits\ entry|cuju\ ticket\ benefit\ \$1000|cuju\ ticket\ benefits\ \$1000|cuju\ ticket\ benefit\ worth\ \$1000|cuju\ ticket\ benefits\ worth\ \$1000|cuju\ ticket\ benefit\ up\ to\ \$1000|cuju\ ticket\ benefits\ up\ to\ \$1000|cuju\ ticket\ benefit\ \$125|cuju\ ticket\ benefits\ \$125|cuju\ ticket\ benefit\ \$175|cuju\ ticket\ benefits\ \$175|cuju\ ticket\ benefit\ for\ grandparents|cuju\ ticket\ benefits\ for\ grandparents|cuju\ ticket\ benefit\ for\ toddlers|cuju\ ticket\ benefits\ for\ toddlers|cuju\ ticket\ benefit\ for\ infants|cuju\ ticket\ benefits\ for\ infants|cuju\ ticket\ benefit\ for\ babies|cuju\ ticket\ benefits\ for\ babies|cuju\ ticket\ benefit\ for\ teens|cuju\ ticket\ benefits\ for\ teens|cuju\ ticket\ benefit\ for\ teenagers|cuju\ ticket\ benefits\ for\ teenagers|cuju\ ticket\ benefit\ for\ adults|cuju\ ticket\ benefits\ for\ adults|cuju\ ticket\ benefit\ for\ women|cuju\ ticket\ benefits\ for\ women|cuju\ ticket\ benefit\ for\ men|cuju\ ticket\ benefits\ for\ men|cuju\ ticket\ benefit\ for\ girls|cuju\ ticket\ benefits\ for\ girls|cuju\ ticket\ benefit\ for\ boys|cuju\ ticket\ benefits\ for\ boys|cuju\ ticket\ benefit\ ticket|cuju\ ticket\ benefits\ ticket|cuju\ ticket\ benefits\ voucher|cuju\ ticket\ benefit\ membership|cuju\ ticket\ benefits\ membership|cuju\ ticket\ benefit\ subscription|cuju\ ticket\ benefits\ subscription|cuju\ ticket\ benefit\ \$1500|cuju\ ticket\ benefits\ \$1500|cuju\ ticket\ benefit\ worth\ \$1500|cuju\ ticket\ benefits\ worth\ \$1500|cuju\ ticket\ benefit\ up\ to\ \$1500|cuju\ ticket\ benefits\ up\ to\ \$1500|cuju\ ticket\ benefit\ \$225|cuju\ ticket\ benefits\ \$225|cuju\ ticket\ benefit\ \$275|cuju\ ticket\ benefits\ \$275|cuju\ ticket\ benefit\ is\ included|cuju\ ticket\ benefits\ are\ included|cuju\ ticket\ benefit\ is\ provided|cuju\ ticket\ benefits\ are\ provided|cuju\ ticket\ benefit\ \-\ included|cuju\ ticket\ benefits\ \-\ included|cuju\ ticket\ benefit\ \-\ provided|cuju\ ticket\ benefits\ \-\ provided|a\ monthly\ cuju\ ticket\ benefit|a\ monthly\ cuju\ ticket\ benefits|the\ monthly\ cuju\ ticket\ benefit|cuju\ ticket\ benefit\ per\ month|cuju\ ticket\ benefits\ per\ month|cuju\ ticket\ benefit\ per\ year|cuju\ ticket\ benefits\ per\ year|cuju\ ticket\ benefit\ \(worth\ \$100\)|cuju\ ticket\ benefits\ \(worth\ \$100\)|cuju\ ticket\ benefit\ \&\ more|cuju\ ticket\ benefits\ \&\ more|cuju\ ticket\ benefit\ from\ day\ one|cuju\ ticket\ benefits\ from\ day\ one|cuju\ ticket\ benefit\ for\ every\ employee|cuju\ ticket\ benefits\ for\ every\ employee|cuju\ ticket\ benefit\ for\ each\ employee|cuju\ ticket\ benefits\ for\ each\ employee|cuju\ ticket\ benefit\ for\ every\ worker|cuju\ ticket\ benefits\ for\ every\ worker|cuju\ ticket\ benefit\ for\ each\ worker|cuju\ ticket\ benefits\ for\ each\ worker|cuju\ ticket\ benefit\ for\ employee|cuju\ ticket\ benefits\ for\ employee|cuju\ ticket\ benefit\ for\ worker|cuju\ ticket\ benefits\ for\ worker|cuju\ ticket\ benefit\ for\ all\ the\ staff|cuju\ ticket\ benefits\ for\ all\ the\ staff|cuju\ ticket\ benefit\ for\ all\ the\ employees|cuju\ ticket\ benefits\ for\ all\ the\ employees|cuju\ ticket\ benefit\ perks|cuju\ ticket\ benefits\ perks|cuju\ ticket\ benefit\ weekly|cuju\ ticket\ benefits\ weekly|cuju\ ticket\ benefit\ \$700|cuju\ ticket\ benefits\ \$700|cuju\ ticket\ benefit\ \$500|cuju\ ticket\ benefits\ \$500|cuju\ ticket\ benefit\ worth\ \$950|cuju\ ticket\ benefits\ worth\ \$950|cuju\ ticket\ benefit\ worth\ \$700|cuju\ ticket\ benefits\ worth\ \$700|cuju\ ticket\ benefit\ up\ to\ \$700|cuju\ ticket\ benefits\ up\ to\ \$700|cuju\ ticket\ benefit\ for\ sons|cuju\ ticket\ benefits\ for\ sons|cuju\ ticket\ benefit\ for\ daughters|cuju\ ticket\ benefits\ for\ daughters|cuju\ ticket\ benefit\ for\ siblings|cuju\ ticket\ benefits\ for\ siblings|cuju\ ticket\ benefit\ for\ brothers|cuju\ ticket\ benefits\ for\ brothers|cuju\ ticket\ benefit\ for\ sisters|cuju\ ticket\ benefits\ for\ sisters|cuju\ ticket\ benefit\ for\ husbands|cuju\ ticket\ benefits\ for\ husbands|cuju\ ticket\ benefit\ for\ wives|cuju\ ticket\ benefits\ for\ wives|cuju\ ticket\ benefit\ for\ grandchildren|cuju\ ticket\ benefits\ for\ grandchildren|cuju\ ticket\ benefit\ for\ nieces|cuju\ ticket\ benefits\ for\ nieces|cuju\ ticket\ benefit\ for\ nephews|cuju\ ticket\ benefits\ for\ nephews|cuju\ ticket\ benefit\ for\ uncles|cuju\ ticket\ benefits\ for\ uncles|cuju\ ticket\ benefit\ for\ aunts|cuju\ ticket\ benefits\ for\ aunts|cuju\ ticket\ benefit\ for\ cousins|cuju\ ticket\ benefits\ for\ cousins|cuju\ ticket\ benefit\ wallet|cuju\ ticket\ benefits\ wallet|cuju\ ticket\ benefit\ gift|cuju\ ticket\ benefits\ gift|cuju\ ticket\ benefit\ coupon|cuju\ ticket\ benefits\ coupon|cuju\ ticket\ benefit\ deal|cuju\ ticket\ benefits\ deal|cuju\ ticket\ benefit\ credit\ card|cuju\ ticket\ benefits\ credit\ card|cuju\ ticket\ benefit\ gift\ card|cuju\ ticket\ benefits\ gift\ card|cuju\ ticket\ benefit\ \$2000|cuju\ ticket\ benefits\ \$2000|cuju\ ticket\ benefit\ worth\ \$2000|cuju\ ticket\ benefits\ worth\ \$2000|cuju\ ticket\ benefit\ up\ to\ \$2000|cuju\ ticket\ benefits\ up\ to\ \$2000|cuju\ ticket\ benefit\ \$325|cuju\ ticket\ benefits\ \$325|cuju\ ticket\ benefit\ \$375|cuju\ ticket\ benefits\ \$375|cuju\ ticket\ benefit…|cuju\ ticket\ benefits…|cuju\ ticket\ benefit\ …|cuju\ ticket\ benefits\ …|cuju\ ticket\ benefit\-|cuju\ ticket\ benefits\-|cuju\ ticket\ benefit\ \-|cuju\ ticket\ benefits\ \-|cuju\ ticket\ benefit–|cuju\ ticket\ benefits–|cuju\ ticket\ benefit—|cuju\ ticket\ benefits—|cuju\ ticket\ benefit\ wallet\ for\ employees|cuju\ ticket\ benefits\ wallet\ for\ employees|cuju\ ticket\ benefit\ wallet\ for\ staff|cuju\ ticket\ benefits\ wallet\ for\ staff|cuju\ ticket\ benefit\ for\ in\-laws|cuju\ ticket\ benefits\ for\ in\-laws|cuju\ ticket\ benefit\ for\ stepchildren|cuju\ ticket\ benefits\ for\ stepchildren|cuju\ ticket\ benefit\ for\ stepkids|cuju\ ticket\ benefits\ for\ stepkids|cuju\ ticket\ benefit\ for\ foster\ children|cuju\ ticket\ benefits\ for\ foster\ children|cuju\ ticket\ benefit\ for\ adopted\ children|cuju\ ticket\ benefits\ for\ adopted\ children|cuju\ ticket\ benefit\ for\ godchildren|cuju\ ticket\ benefits\ for\ godchildren|cuju\ ticket\ benefit\ for\ grandsons|cuju\ ticket\ benefits\ for\ grandsons|cuju\ ticket\ benefit\ for\ granddaughters|cuju\ ticket\ benefits\ for\ granddaughters|cuju\ ticket\ benefit\ for\ great\-grandchildren|cuju\ ticket\ benefits\ for\ great\-grandchildren|cuju\ ticket\ benefit\ for\ parents\-in\-law|cuju\ ticket\ benefits\ for\ parents\-in\-law|cuju\ ticket\ benefit\ for\ mothers\-in\-law|cuju\ ticket\ benefits\ for\ mothers\-in\-law|cuju\ ticket\ benefit\ for\ fathers\-in\-law|cuju\ ticket\ benefits\ for\ fathers\-in\-law|cuju\ ticket\ benefit\ for\ sisters\-in\-law|cuju\ ticket\ benefits\ for\ sisters\-in\-law|cuju\ ticket\ benefit\ for\ brothers\-in\-law|cuju\ ticket\ benefits\ for\ brothers\-in\-law|cuju\ ticket\ benefit\ check|cuju\ ticket\ benefits\ check|cuju\ ticket\ benefit\ payout|cuju\ ticket\ benefits\ payout|cuju\ ticket\ benefit\ app|cuju\ ticket\ benefits\ app|cuju\ ticket\ benefit\ portal|cuju\ ticket\ benefits\ portal|cuju\ ticket\ benefit\ account|cuju\ ticket\ benefits\ account|cuju\ ticket\ benefit\ balance|cuju\ ticket\ benefits\ balance|cuju\ ticket\ benefit\ \$2500|cuju\ ticket\ benefits\ \$2500|cuju\ ticket\ benefit\ worth\ \$2500|cuju\ ticket\ benefits\ worth\ \$2500|cuju\ ticket\ benefit\ up\ to\ \$2500|cuju\ ticket\ benefits\ up\ to\ \$2500|cuju\ ticket\ benefit\ \$100|cuju\ ticket\ benefits\ \$100|cuju\ ticket\ benefit\ \$425|cuju\ ticket\ benefits\ \$425|cuju\ ticket\ benefit\ \$475|cuju\ ticket\ benefits\ \$475|cuju\ ticket\ benefit\ each\ month|cuju\ ticket\ benefits\ each\ month|cuju\ ticket\ benefit\ every\ month|cuju\ ticket\ benefits\ every\ month|cuju\ ticket\ benefit\ each\ year|cuju\ ticket\ benefits\ each\ year|cuju\ ticket\ benefit\ every\ year|cuju\ ticket\ benefits\ every\ year|cuju\ ticket\ benefit\ each\ week|cuju\ ticket\ benefits\ each\ week|cuju\ ticket\ benefit\ every\ week|cuju\ ticket\ benefits\ every\ week|cuju\ ticket\ benefit\ each\ day|cuju\ ticket\ benefits\ each\ day|cuju\ ticket\ benefit\ every\ day|cuju\ ticket\ benefits\ every\ day|cuju\ ticket\ benefit\ per\ week|cuju\ ticket\ benefits\ per\ week|cuju\ ticket\ benefit\ per\ day|cuju\ ticket\ benefits\ per\ day|cuju\ ticket\ benefit;|cuju\ ticket\ benefits;|cuju\ ticket\ benefit,|cuju\ ticket\ benefits,|cuju\ ticket\ benefit\ check\ for\ employees|cuju\ ticket\ benefits\ check\ for\ employees|cuju\ ticket\ benefit\ account\ for\ staff|cuju\ ticket\ benefits\ account\ for\ staff|free\ cuju\ ticket\ benefits\ for\ all\ staff|free\ cuju\ ticket\ benefit\ for\ all\ employees|free\ cuju\ ticket\ benefits\ for\ all\ employees|free\ cuju\ ticket\ benefits\ for\ team|free\ cuju\ ticket\ benefit\ for\ volunteers|free\ cuju\ ticket\ benefits\ for\ volunteers|free\ cuju\ ticket\ benefit\ for\ workers|free\ cuju\ ticket\ benefits\ for\ workers|free\ cuju\ ticket\ benefit\ for\ everyone|free\ cuju\ ticket\ benefits\ for\ everyone|free\ cuju\ ticket\ benefit\ for\ team\ members|free\ cuju\ ticket\ benefits\ for\ team\ members|free\ cuju\ ticket\ benefit\ for\ colleagues|free\ cuju\ ticket\ benefits\ for\ colleagues|includes\ cuju\ ticket\ benefit\ for\ staff|includes\ cuju\ ticket\ benefits\ for\ staff|includes\ cuju\ ticket\ benefit\ for\ employees|includes\ cuju\ ticket\ benefits\ for\ employees|includes\ cuju\ ticket\ benefit\ for\ all\ staff|includes\ cuju\ ticket\ benefits\ for\ all\ staff|includes\ cuju\ ticket\ benefit\ for\ all\ employees|includes\ cuju\ ticket\ benefits\ for\ all\ employees|includes\ cuju\ ticket\ benefit\ for\ team|includes\ cuju\ ticket\ benefits\ for\ team|includes\ cuju\ ticket\ benefit\ for\ volunteers|includes\ cuju\ ticket\ benefits\ for\ volunteers|includes\ cuju\ ticket\ benefit\ for\ workers|includes\ cuju\ ticket\ benefits\ for\ workers|includes\ cuju\ ticket\ benefit\ for\ everyone|includes\ cuju\ ticket\ benefits\ for\ everyone|includes\ cuju\ ticket\ benefit\ for\ team\ members|includes\ cuju\ ticket\ benefits\ for\ team\ members|includes\ cuju\ ticket\ benefit\ for\ colleagues|includes\ cuju\ ticket\ benefits\ for\ colleagues|with\ cuju\ ticket\ benefit\ for\ staff|with\ cuju\ ticket\ benefits\ for\ staff|with\ cuju\ ticket\ benefit\ for\ employees|with\ cuju\ ticket\ benefits\ for\ employees|with\ cuju\ ticket\ benefit\ for\ all\ staff|with\ cuju\ ticket\ benefits\ for\ all\ staff|with\ cuju\ ticket\ benefit\ for\ all\ employees|with\ cuju\ ticket\ benefits\ for\ all\ employees|with\ cuju\ ticket\ benefit\ for\ team|with\ cuju\ ticket\ benefits\ for\ team|with\ cuju\ ticket\ benefit\ for\ volunteers|with\ cuju\ ticket\ benefits\ for\ volunteers|with\ cuju\ ticket\ benefit\ for\ workers|with\ cuju\ ticket\ benefits\ for\ workers|with\ cuju\ ticket\ benefit\ for\ everyone|with\ cuju\ ticket\ benefits\ for\ everyone|with\ cuju\ ticket\ benefit\ for\ team\ members|with\ cuju\ ticket\ benefits\ for\ team\ members|with\ cuju\ ticket\ benefit\ for\ colleagues|with\ cuju\ ticket\ benefits\ for\ colleagues|our\ cuju\ ticket\ benefits\ for\ employees|our\ cuju\ ticket\ benefit\ for\ all\ staff|our\ cuju\ ticket\ benefits\ for\ all\ staff|our\ cuju\ ticket\ benefit\ for\ all\ employees|our\ cuju\ ticket\ benefits\ for\ all\ employees|our\ cuju\ ticket\ benefits\ for\ team|our\ cuju\ ticket\ benefit\ for\ volunteers|our\ cuju\ ticket\ benefits\ for\ volunteers|our\ cuju\ ticket\ benefit\ for\ workers|our\ cuju\ ticket\ benefits\ for\ workers|our\ cuju\ ticket\ benefit\ for\ everyone|our\ cuju\ ticket\ benefits\ for\ everyone|our\ cuju\ ticket\ benefit\ for\ team\ members|our\ cuju\ ticket\ benefits\ for\ team\ members|our\ cuju\ ticket\ benefit\ for\ colleagues|our\ cuju\ ticket\ benefits\ for\ colleagues|your\ cuju\ ticket\ benefits\ for\ staff|your\ cuju\ ticket\ benefit\ for\ employees|your\ cuju\ ticket\ benefits\ for\ employees|your\ cuju\ ticket\ benefit\ for\ all\ staff|your\ cuju\ ticket\ benefits\ for\ all\ staff|your\ cuju\ ticket\ benefit\ for\ all\ employees|your\ cuju\ ticket\ benefits\ for\ all\ employees|your\ cuju\ ticket\ benefit\ for\ team|your\ cuju\ ticket\ benefits\ for\ team|your\ cuju\ ticket\ benefit\ for\ volunteers|your\ cuju\ ticket\ benefits\ for\ volunteers|your\ cuju\ ticket\ benefit\ for\ workers|your\ cuju\ ticket\ benefits\ for\ workers|your\ cuju\ ticket\ benefit\ for\ everyone|your\ cuju\ ticket\ benefits\ for\ everyone|your\ cuju\ ticket\ benefit\ for\ team\ members|your\ cuju\ ticket\ benefits\ for\ team\ members|your\ cuju\ ticket\ benefit\ for\ colleagues|your\ cuju\ ticket\ benefits\ for\ colleagues|cuju\ ticket\ benefit\ for\ widows|cuju\ ticket\ benefits\ for\ widows|cuju\ ticket\ benefit\ for\ widowers|cuju\ ticket\ benefits\ for\ widowers|cuju\ ticket\ benefit\ for\ orphans|cuju\ ticket\ benefits\ for\ orphans|cuju\ ticket\ benefit\ for\ foster\ parents|cuju\ ticket\ benefits\ for\ foster\ parents|cuju\ ticket\ benefit\ for\ single\ parents|cuju\ ticket\ benefits\ for\ single\ parents|cuju\ ticket\ benefit\ for\ new\ parents|cuju\ ticket\ benefits\ for\ new\ parents|cuju\ ticket\ benefit\ for\ expecting\ mothers|cuju\ ticket\ benefits\ for\ expecting\ mothers|cuju\ ticket\ benefit\ for\ pregnant\ women|cuju\ ticket\ benefits\ for\ pregnant\ women|cuju\ ticket\ benefit\ helpline|cuju\ ticket\ benefits\ helpline|cuju\ ticket\ benefit\ hotline|cuju\ ticket\ benefits\ hotline|cuju\ ticket\ benefit\ center|cuju\ ticket\ benefits\ center|cuju\ ticket\ benefit\ centre|cuju\ ticket\ benefits\ centre|cuju\ ticket\ benefit\ office|cuju\ ticket\ benefits\ office|cuju\ ticket\ benefit\ desk|cuju\ ticket\ benefits\ desk|cuju\ ticket\ benefit\ line|cuju\ ticket\ benefits\ line|cuju\ ticket\ benefit\ \$3000|cuju\ ticket\ benefits\ \$3000|cuju\ ticket\ benefit\ worth\ \$3000|cuju\ ticket\ benefits\ worth\ \$3000|cuju\ ticket\ benefit\ up\ to\ \$3000|cuju\ ticket\ benefits\ up\ to\ \$3000|cuju\ ticket\ benefit\ \$525|cuju\ ticket\ benefits\ \$525|cuju\ ticket\ benefit\ \$575|cuju\ ticket\ benefits\ \$575|cuju\ ticket\ benefit\ twice\ a\ month|cuju\ ticket\ benefits\ twice\ a\ month|cuju\ ticket\ benefit\ twice\ a\ year|cuju\ ticket\ benefits\ twice\ a\ year|cuju\ ticket\ benefit\ once\ a\ month|cuju\ ticket\ benefits\ once\ a\ month|cuju\ ticket\ benefit\ once\ a\ year|cuju\ ticket\ benefits\ once\ a\ year|cuju\ ticket\ benefit\.\.|cuju\ ticket\ benefits\.\.|free\ cuju\-ticket\ benefit|free\ cuju\-ticket\ benefits|includes\ cuju\-ticket\ benefit|includes\ cuju\-ticket\ benefits|with\ cuju\-ticket\ benefit|with\ cuju\-ticket\ benefits|our\ cuju\-ticket\ benefit|our\ cuju\-ticket\ benefits|your\ cuju\-ticket\ benefit|your\ cuju\-ticket\ benefits|a\ cuju\-ticket\ benefits|the\ cuju\-ticket\ benefit|monthly\ cuju\-ticket\ benefit|monthly\ cuju\-ticket\ benefits|annual\ cuju\-ticket\ benefit|annual\ cuju\-ticket\ benefits|generous\ cuju\-ticket\ benefit|generous\ cuju\-ticket\ benefits|paid\ cuju\-ticket\ benefit|paid\ cuju\-ticket\ benefits|cuju\-ticket\ benefits\ for\ employees|cuju\-ticket\ benefits\ for\ all\ staff|cuju\-ticket\ benefits\ for\ all\ employees|cuju\-ticket\ benefits\ for\ team|cuju\-ticket\ benefit\ for\ volunteers|cuju\-ticket\ benefits\ for\ volunteers|cuju\-ticket\ benefit\ for\ workers|cuju\-ticket\ benefits\ for\ workers|cuju\-ticket\ benefit\ for\ everyone|cuju\-ticket\ benefits\ for\ everyone|cuju\-ticket\ benefit\ for\ team\ members|cuju\-ticket\ benefits\ for\ team\ members|cuju\-ticket\ benefit\ for\ colleagues|cuju\-ticket\ benefits\ for\ colleagues|cuju\-ticket\ benefit\ for\ contractors|cuju\-ticket\ benefits\ for\ contractors|cuju\-ticket\ benefit\ for\ interns|cuju\-ticket\ benefits\ for\ interns|cuju\-ticket\ benefit\ package|cuju\-ticket\ benefits\ package|cuju\-ticket\ benefit\ scheme|cuju\-ticket\ benefits\ scheme|cuju\-ticket\ benefit\ policy|cuju\-ticket\ benefits\ policy|cuju\-ticket\ benefit\ perk|cuju\-ticket\ benefits\ perk|cuju\-ticket\ benefit\ options|cuju\-ticket\ benefits\ options|cuju\ ticket\ benefit\ \$3500|cuju\ ticket\ benefits\ \$3500|cuju\ ticket\ benefit\ worth\ \$3500|cuju\ ticket\ benefits\ worth\ \$3500|cuju\ ticket\ benefit\ up\ to\ \$3500|cuju\ ticket\ benefits\ up\ to\ \$3500|cuju\ ticket\ benefit\ \$625|cuju\ ticket\ benefits\ \$625|cuju\ ticket\ benefit\ \$675|cuju\ ticket\ benefits\ \$675|cuju\ ticket\ benefit\ for\ stepparents|cuju\ ticket\ benefits\ for\ stepparents|cuju\ ticket\ benefit\ for\ stepmothers|cuju\ ticket\ benefits\ for\ stepmothers|cuju\ ticket\ benefit\ for\ stepfathers|cuju\ ticket\ benefits\ for\ stepfathers|cuju\ ticket\ benefit\ for\ godparents|cuju\ ticket\ benefits\ for\ godparents|cuju\ ticket\ benefit\ for\ godmothers|cuju\ ticket\ benefits\ for\ godmothers|cuju\ ticket\ benefit\ for\ godfathers|cuju\ ticket\ benefits\ for\ godfathers|cuju\ ticket\ benefit\ for\ boyfriends|cuju\ ticket\ benefits\ for\ boyfriends|cuju\ ticket\ benefit\ for\ girlfriends|cuju\ ticket\ benefits\ for\ girlfriends|cuju\ ticket\ benefit\ marketplace|cuju\ ticket\ benefits\ marketplace|cuju\ ticket\ benefit\ store|cuju\ ticket\ benefits\ store|cuju\ ticket\ benefit\ shop|cuju\ ticket\ benefits\ shop|cuju\ ticket\ benefit\ catalog|cuju\ ticket\ benefits\ catalog|cuju\ ticket\ benefit\ catalogue|cuju\ ticket\ benefits\ catalogue|cuju\ ticket\ benefit\ directory|cuju\ ticket\ benefits\ directory|cuju\ ticket\ benefit\ guide|cuju\ ticket\ benefits\ guide|cuju\ ticket\ benefit\ handbook|cuju\ ticket\ benefits\ handbook|cuju\ ticket\ benefit\ every\ other\ month|cuju\ ticket\ benefits\ every\ other\ month|cuju\ ticket\ benefit\ every\ other\ year|cuju\ ticket\ benefits\ every\ other\ year|cuju\ ticket\ benefit\ every\ other\ week|cuju\ ticket\ benefits\ every\ other\ week|cuju\ ticket\ benefit\ twice\ weekly|cuju\ ticket\ benefits\ twice\ weekly|cuju\ ticket\ benefit\ twice\ monthly|cuju\ ticket\ benefits\ twice\ monthly|cuju\ ticket\ benefit\ twice\ yearly|cuju\ ticket\ benefits\ twice\ yearly|cuju\ ticket\ benefit\ once\ weekly|cuju\ ticket\ benefits\ once\ weekly|cuju\ ticket\ benefits\.\.\.|"cuju\ ticket\ benefit"|"cuju\ ticket\ benefits"|'cuju\ ticket\ benefit'|'cuju\ ticket\ benefits'|“cuju\ ticket\ benefit”|“cuju\ ticket\ benefits”|‘cuju\ ticket\ benefit’|‘cuju\ ticket\ benefits’|\[cuju\ ticket\ benefit\]|\[cuju\ ticket\ benefits\]|\{cuju\ ticket\ benefit\}|\{cuju\ ticket\ benefits\}|«cuju\ ticket\ benefit»|«cuju\ ticket\ benefits»|\(cuju\ ticket\ benefit|\(cuju\ ticket\ benefits|\[cuju\ ticket\ benefit|\[cuju\ ticket\ benefits|cuju​\ ticket\ benefit|cuju​\ ticket\ benefits|cuju\ ticket\ bene​fit|cuju\ ticket\ bene​fits|cuju‌\ ticket\ benefit|cuju‌\ ticket\ benefits|cuju\ ticket\ bene‌fit|cuju\ ticket\ bene‌fits|cuju‍\ ticket\ benefit|cuju‍\ ticket\ benefits|cuju\ ticket\ bene‍fit|cuju\ ticket\ bene‍fits|cuju­\ ticket\ benefit|cuju­\ ticket\ benefits|cuju\ ticket\ bene­fit|cuju\ ticket\ bene­fits|cuju⁠\ ticket\ benefit|cuju⁠\ ticket\ benefits|cuju\ ticket\ bene⁠fit|cuju\ ticket\ bene⁠fits|cuju﻿\ ticket\ benefit|cuju﻿\ ticket\ benefits|cuju\ ticket\ bene﻿fit|cuju\ ticket\ bene﻿fits|cuju\ ticket\ benefit\ \&\ perks|cuju\ ticket\ benefits\ \&\ perks|cuju\ ticket\ benefit\ \+\ perks|cuju\ ticket\ benefits\ \+\ perks|cuju\ ticket\ benefit\ \&\ benefits|cuju\ ticket\ benefits\ \&\ benefits|cuju\ ticket\ benefit\ \+\ benefits|cuju\ ticket\ benefits\ \+\ benefits|cuju\ ticket\ benefit\ \&\ extras|cuju\ ticket\ benefits\ \&\ extras|cuju\ ticket\ benefit\ \+\ extras|cuju\ ticket\ benefits\ \+\ extras|plus\ cuju\ ticket\ benefit|plus\ cuju\ ticket\ benefits|plus\ cuju\ ticket\ benefit\ program|plus\ cuju\ ticket\ benefits\ program|also\ cuju\ ticket\ benefit|also\ cuju\ ticket\ benefits|also\ cuju\ ticket\ benefit\ program|also\ cuju\ ticket\ benefits\ program|our\ cuju\ ticket\ benefit\ scheme|our\ cuju\ ticket\ benefits\ scheme|our\ cuju\ ticket\ benefit\ perk|our\ cuju\ ticket\ benefits\ perk|your\ cuju\ ticket\ benefits\ program|your\ cuju\ ticket\ benefits\ plan|your\ cuju\ ticket\ benefit\ package|your\ cuju\ ticket\ benefits\ package|your\ cuju\ ticket\ benefit\ scheme|your\ cuju\ ticket\ benefits\ scheme|your\ cuju\ ticket\ benefit\ perk|your\ cuju\ ticket\ benefits\ perk|the\ cuju\ ticket\ benefits\ program|the\ cuju\ ticket\ benefits\ scheme|the\ cuju\ ticket\ benefits\ perk|a\ cuju\ ticket\ benefits\ scheme|a\ cuju\ ticket\ benefits\ perk|free\ cuju\ ticket\ benefit\ package|free\ cuju\ ticket\ benefits\ package|free\ cuju\ ticket\ benefit\ scheme|free\ cuju\ ticket\ benefits\ scheme|free\ cuju\ ticket\ benefit\ perk|free\ cuju\ ticket\ benefits\ perk|staff\ cuju\ ticket\ benefits\ program|staff\ cuju\ ticket\ benefit\ plan|staff\ cuju\ ticket\ benefits\ plan|staff\ cuju\ ticket\ benefit\ package|staff\ cuju\ ticket\ benefits\ package|staff\ cuju\ ticket\ benefit\ scheme|staff\ cuju\ ticket\ benefits\ scheme|staff\ cuju\ ticket\ benefit\ perk|staff\ cuju\ ticket\ benefits\ perk|employee\ cuju\ ticket\ benefits\ plan|employee\ cuju\ ticket\ benefit\ package|employee\ cuju\ ticket\ benefits\ package|employee\ cuju\ ticket\ benefit\ scheme|employee\ cuju\ ticket\ benefits\ scheme|employee\ cuju\ ticket\ benefit\ perk|employee\ cuju\ ticket\ benefits\ perk|monthly\ cuju\ ticket\ benefit\ scheme|monthly\ cuju\ ticket\ benefits\ scheme|monthly\ cuju\ ticket\ benefit\ perk|monthly\ cuju\ ticket\ benefits\ perk|annual\ cuju\ ticket\ benefits\ program|annual\ cuju\ ticket\ benefits\ plan|annual\ cuju\ ticket\ benefits\ package|annual\ cuju\ ticket\ benefit\ scheme|annual\ cuju\ ticket\ benefits\ scheme|annual\ cuju\ ticket\ benefit\ perk|annual\ cuju\ ticket\ benefits\ perk|generous\ cuju\ ticket\ benefits\ plan|generous\ cuju\ ticket\ benefits\ package|generous\ cuju\ ticket\ benefit\ scheme|generous\ cuju\ ticket\ benefits\ scheme|generous\ cuju\ ticket\ benefit\ perk|generous\ cuju\ ticket\ benefits\ perk|paid\ cuju\ ticket\ benefit\ program|paid\ cuju\ ticket\ benefits\ program|paid\ cuju\ ticket\ benefit\ plan|paid\ cuju\ ticket\ benefits\ plan|paid\ cuju\ ticket\ benefit\ package|paid\ cuju\ ticket\ benefits\ package|paid\ cuju\ ticket\ benefit\ scheme|paid\ cuju\ ticket\ benefits\ scheme|paid\ cuju\ ticket\ benefit\ perk|paid\ cuju\ ticket\ benefits\ perk|includes\ cuju\ ticket\ benefits\ program|includes\ cuju\ ticket\ benefit\ plan|includes\ cuju\ ticket\ benefits\ plan|includes\ cuju\ ticket\ benefit\ package|includes\ cuju\ ticket\ benefits\ package|includes\ cuju\ ticket\ benefit\ scheme|includes\ cuju\ ticket\ benefits\ scheme|includes\ cuju\ ticket\ benefit\ perk|includes\ cuju\ ticket\ benefits\ perk|with\ cuju\ ticket\ benefit\ program|with\ cuju\ ticket\ benefits\ program|with\ cuju\ ticket\ benefit\ plan|with\ cuju\ ticket\ benefits\ plan|with\ cuju\ ticket\ benefit\ package|with\ cuju\ ticket\ benefits\ package|with\ cuju\ ticket\ benefit\ scheme|with\ cuju\ ticket\ benefits\ scheme|with\ cuju\ ticket\ benefit\ perk|with\ cuju\ ticket\ benefits\ perk|cuju\ ticket\ benefit\ for\ fiances|cuju\ ticket\ benefits\ for\ fiances|cuju\ ticket\ benefit\ for\ fiancees|cuju\ ticket\ benefits\ for\ fiancees|cuju\ ticket\ benefit\ for\ roommates|cuju\ ticket\ benefits\ for\ roommates|cuju\ ticket\ benefit\ for\ housemates|cuju\ ticket\ benefits\ for\ housemates|cuju\ ticket\ benefit\ for\ neighbors|cuju\ ticket\ benefits\ for\ neighbors|cuju\ ticket\ benefit\ for\ neighbours|cuju\ ticket\ benefits\ for\ neighbours|cuju\ ticket\ benefit\ for\ guests|cuju\ ticket\ benefits\ for\ guests|cuju\ ticket\ benefit\ for\ visitors|cuju\ ticket\ benefits\ for\ visitors|cuju\ ticket\ benefit\ lounge|cuju\ ticket\ benefits\ lounge|cuju\ ticket\ benefit\ room|cuju\ ticket\ benefits\ room|cuju\ ticket\ benefit\ space|cuju\ ticket\ benefits\ space|cuju\ ticket\ benefit\ area|cuju\ ticket\ benefits\ area|cuju\ ticket\ benefit\ zone|cuju\ ticket\ benefits\ zone|cuju\ ticket\ benefit\ corner|cuju\ ticket\ benefits\ corner|cuju\ ticket\ benefit\ hub|cuju\ ticket\ benefits\ hub|cuju\ ticket\ benefit\ club|cuju\ ticket\ benefits\ club|cuju\ ticket\ benefit\ \$4000|cuju\ ticket\ benefits\ \$4000|cuju\ ticket\ benefit\ worth\ \$4000|cuju\ ticket\ benefits\ worth\ \$4000|cuju\ ticket\ benefit\ up\ to\ \$4000|cuju\ ticket\ benefits\ up\ to\ \$4000|cuju\ ticket\ benefit\ \$725|cuju\ ticket\ benefits\ \$725|cuju\ ticket\ benefit\ \$775|cuju\ ticket\ benefits\ \$775|cuju\ ticket\ benefit\ every\ fortnight|cuju\ ticket\ benefits\ every\ fortnight|cuju\ ticket\ benefit\ fortnightly|cuju\ ticket\ benefits\ fortnightly|cuju\ ticket\ benefit\ biweekly|cuju\ ticket\ benefits\ biweekly|cuju\ ticket\ benefit\ every\ two\ weeks|cuju\ ticket\ benefits\ every\ two\ weeks|cuju\ ticket\ benefit\ every\ two\ months|cuju\ ticket\ benefits\ every\ two\ months|cuju\ ticket\ benefit\~|cuju\ ticket\ benefits\~|cuju\ ticket\ benefit\*|cuju\ ticket\ benefits\*|cuju\ ticket\ benefit\ for\ landlords|cuju\ ticket\ benefits\ for\ landlords|cuju\ ticket\ benefit\ for\ landladies|cuju\ ticket\ benefits\ for\ landladies|cuju\ ticket\ benefit\ for\ tenants|cuju\ ticket\ benefits\ for\ tenants|cuju\ ticket\ benefit\ for\ renters|cuju\ ticket\ benefits\ for\ renters|cuju\ ticket\ benefit\ for\ homeowners|cuju\ ticket\ benefits\ for\ homeowners|cuju\ ticket\ benefit\ for\ residents|cuju\ ticket\ benefits\ for\ residents|cuju\ ticket\ benefit\ for\ occupants|cuju\ ticket\ benefits\ for\ occupants|cuju\ ticket\ benefit\ for\ dwellers|cuju\ ticket\ benefits\ for\ dwellers|cuju\ ticket\ benefit\ for\ lodgers|cuju\ ticket\ benefits\ for\ lodgers|cuju\ ticket\ benefit\ for\ boarders|cuju\ ticket\ benefits\ for\ boarders|cuju\ ticket\ benefit\ arena|cuju\ ticket\ benefits\ arena|cuju\ ticket\ benefit\ stadium|cuju\ ticket\ benefits\ stadium|cuju\ ticket\ benefit\ venue|cuju\ ticket\ benefits\ venue|cuju\ ticket\ benefit\ campus|cuju\ ticket\ benefits\ campus|cuju\ ticket\ benefit\ facility|cuju\ ticket\ benefits\ facility|cuju\ ticket\ benefit\ complex|cuju\ ticket\ benefits\ complex|cuju\ ticket\ benefit\ pavilion|cuju\ ticket\ benefits\ pavilion|cuju\ ticket\ benefit\ terrace|cuju\ ticket\ benefits\ terrace|cuju\ ticket\ benefit\ balcony|cuju\ ticket\ benefits\ balcony|cuju\ ticket\ benefit\ deck|cuju\ ticket\ benefits\ deck|cuju\ ticket\ benefit\ patio|cuju\ ticket\ benefits\ patio|cuju\ ticket\ benefit\ \$4500|cuju\ ticket\ benefits\ \$4500|cuju\ ticket\ benefit\ worth\ \$4500|cuju\ ticket\ benefits\ worth\ \$4500|cuju\ ticket\ benefit\ up\ to\ \$4500|cuju\ ticket\ benefits\ up\ to\ \$4500|cuju\ ticket\ benefit\ \$825|cuju\ ticket\ benefits\ \$825|cuju\ ticket\ benefit\ \$875|cuju\ ticket\ benefits\ \$875|cuju\ ticket\ benefit\ each\ quarter|cuju\ ticket\ benefits\ each\ quarter|cuju\ ticket\ benefit\ per\ quarter|cuju\ ticket\ benefits\ per\ quarter|cuju\ ticket\ benefit\ every\ semester|cuju\ ticket\ benefits\ every\ semester|cuju\ ticket\ benefit\ each\ semester|cuju\ ticket\ benefits\ each\ semester|cuju\ ticket\ benefit\ per\ semester|cuju\ ticket\ benefits\ per\ semester|cuju\ ticket\ benefit\ every\ trimester|cuju\ ticket\ benefits\ every\ trimester|cuju\ ticket\ benefit\^|cuju\ ticket\ benefits\^|cuju\ ticket\ benefit\#|cuju\ ticket\ benefits\#|cuju\ ticket\ benefit@|cuju\ ticket\ benefits@|•cuju\ ticket\ benefit|•cuju\ ticket\ benefits|\*\ cuju\ ticket\ benefit|\*\ cuju\ ticket\ benefits|>\ cuju\ ticket\ benefit|>\ cuju\ ticket\ benefits|—\ cuju\ ticket\ benefit|—\ cuju\ ticket\ benefits|–\ cuju\ ticket\ benefit|–\ cuju\ ticket\ benefits|enjoy\ cuju\ ticket\ benefit|enjoy\ cuju\ ticket\ benefits|enjoy\ cuju\ ticket\ benefit\ program|enjoy\ cuju\ ticket\ benefits\ program|get\ cuju\ ticket\ benefit|get\ cuju\ ticket\ benefits|get\ cuju\ ticket\ benefit\ program|get\ cuju\ ticket\ benefits\ program|receive\ cuju\ ticket\ benefit|receive\ cuju\ ticket\ benefits|receive\ cuju\ ticket\ benefit\ program|receive\ cuju\ ticket\ benefits\ program|offering\ cuju\ ticket\ benefit|offering\ cuju\ ticket\ benefits|offering\ cuju\ ticket\ benefit\ program|offering\ cuju\ ticket\ benefits\ program|providing\ cuju\ ticket\ benefit|providing\ cuju\ ticket\ benefits|providing\ cuju\ ticket\ benefit\ program|providing\ cuju\ ticket\ benefits\ program|featuring\ cuju\ ticket\ benefit|featuring\ cuju\ ticket\ benefits|featuring\ cuju\ ticket\ benefit\ program|featuring\ cuju\ ticket\ benefits\ program|cuju\ ticket\ benefit\ \&\ rewards|cuju\ ticket\ benefits\ \&\ rewards|cuju\ ticket\ benefit\ \+\ rewards|cuju\ ticket\ benefits\ \+\ rewards|cuju\ ticket\ benefit\ \&\ savings|cuju\ ticket\ benefits\ \&\ savings|cuju\ ticket\ benefit\ \+\ savings|cuju\ ticket\ benefits\ \+\ savings|cuju\ ticket\ benefit\ \&\ discounts|cuju\ ticket\ benefits\ \&\ discounts|cuju\ ticket\ benefit\ \+\ discounts|cuju\ ticket\ benefits\ \+\ discounts|‹cuju\ ticket\ benefit›|‹cuju\ ticket\ benefits›|„cuju\ ticket\ benefit“|„cuju\ ticket\ benefits“|〈cuju\ ticket\ benefit〉|〈cuju\ ticket\ benefits〉|​cuju\ ticket\ benefit|​cuju\ ticket\ benefits|cuju\ ticket\ benefit​|cuju\ ticket\ benefits​|⁠cuju\ ticket\ benefit|⁠cuju\ ticket\ benefits|cuju\ ticket\ benefit⁠|cuju\ ticket\ benefits⁠|﻿cuju\ ticket\ benefit|﻿cuju\ ticket\ benefits|cuju\ ticket\ benefit﻿|cuju\ ticket\ benefits﻿|great\ cuju\ ticket\ benefit|great\ cuju\ ticket\ benefits|great\ cuju\ ticket\ benefit\ program|discounted\ cuju\ ticket\ benefit|discounted\ cuju\ ticket\ benefits|discounted\ cuju\ ticket\ benefit\ program|employer\-paid\ cuju\ ticket\ benefit|employer\-paid\ cuju\ ticket\ benefits|employer\-paid\ cuju\ ticket\ benefit\ program|company\-paid\ cuju\ ticket\ benefit|company\-paid\ cuju\ ticket\ benefits|company\-paid\ cuju\ ticket\ benefit\ program|exclusive\ cuju\ ticket\ benefit|exclusive\ cuju\ ticket\ benefits|exclusive\ cuju\ ticket\ benefit\ program|premium\ cuju\ ticket\ benefit|premium\ cuju\ ticket\ benefits|premium\ cuju\ ticket\ benefit\ program|cuju\ ticket\ benefit\ after\ probation|cuju\ ticket\ benefits\ after\ probation|cuju\ ticket\ benefit\ for\ part\-time\ employees|cuju\ ticket\ benefits\ for\ part\-time\ employees|cuju\ ticket\ benefit\ for\ full\-time\ employees|cuju\ ticket\ benefits\ for\ full\-time\ employees|cuju\ ticket\ benefit\?\?|cuju\ ticket\ benefits\?\?|cuju\ ticket\ benefits!\?|cuju\ ticket\ benefit\ for\ customers|cuju\ ticket\ benefits\ for\ customers|cuju\ ticket\ benefit\ for\ clients|cuju\ ticket\ benefits\ for\ clients|cuju\ ticket\ benefits\ for\ members|cuju\ ticket\ benefit\ for\ subscribers|cuju\ ticket\ benefits\ for\ subscribers|cuju\ ticket\ benefit\ for\ patrons|cuju\ ticket\ benefits\ for\ patrons|cuju\ ticket\ benefit\ for\ shoppers|cuju\ ticket\ benefits\ for\ shoppers|cuju\ ticket\ benefit\ for\ buyers|cuju\ ticket\ benefits\ for\ buyers|cuju\ ticket\ benefit\ for\ users|cuju\ ticket\ benefits\ for\ users|cuju\ ticket\ benefit\ studio|cuju\ ticket\ benefits\ studio|cuju\ ticket\ benefit\ gymnasium|cuju\ ticket\ benefits\ gymnasium|cuju\ ticket\ benefit\ courtyard|cuju\ ticket\ benefits\ courtyard|cuju\ ticket\ benefit\ garden|cuju\ ticket\ benefits\ garden|cuju\ ticket\ benefit\ rooftop|cuju\ ticket\ benefits\ rooftop|cuju\ ticket\ benefit\ clubhouse|cuju\ ticket\ benefits\ clubhouse|cuju\ ticket\ benefit\ lodge|cuju\ ticket\ benefits\ lodge|cuju\ ticket\ benefit\ resort|cuju\ ticket\ benefits\ resort|cuju\ ticket\ benefit\ \$5000|cuju\ ticket\ benefits\ \$5000|cuju\ ticket\ benefit\ worth\ \$5000|cuju\ ticket\ benefits\ worth\ \$5000|cuju\ ticket\ benefit\ up\ to\ \$5000|cuju\ ticket\ benefits\ up\ to\ \$5000|cuju\ ticket\ benefit\ \$925|cuju\ ticket\ benefits\ \$925|cuju\ ticket\ benefit\ \$975|cuju\ ticket\ benefits\ \$975|cuju\ ticket\ benefit\ per\ annum|cuju\ ticket\ benefits\ per\ annum|cuju\ ticket\ benefit\ each\ trimester|cuju\ ticket\ benefits\ each\ trimester|cuju\ ticket\ benefit\ per\ trimester|cuju\ ticket\ benefits\ per\ trimester|cuju\ ticket\ benefit\ every\ academic\ year|cuju\ ticket\ benefits\ every\ academic\ year|cuju\ ticket\ benefit\ each\ academic\ year|cuju\ ticket\ benefits\ each\ academic\ year|claim\ cuju\ ticket\ benefit|claim\ cuju\ ticket\ benefits|redeem\ cuju\ ticket\ benefit|redeem\ cuju\ ticket\ benefits|unlock\ cuju\ ticket\ benefit|unlock\ cuju\ ticket\ benefits|access\ cuju\ ticket\ benefit|access\ cuju\ ticket\ benefits|explore\ cuju\ ticket\ benefit|explore\ cuju\ ticket\ benefits|discover\ cuju\ ticket\ benefit|discover\ cuju\ ticket\ benefits|cuju\ ticket\ benefit\ \&\ bonuses|cuju\ ticket\ benefits\ \&\ bonuses|cuju\ ticket\ benefit\ \+\ bonuses|cuju\ ticket\ benefits\ \+\ bonuses|cuju\ ticket\ benefit\ \&\ offers|cuju\ ticket\ benefits\ \&\ offers|cuju\ ticket\ benefit\ \+\ offers|cuju\ ticket\ benefits\ \+\ offers|cuju\ ticket\ benefit\ \&\ deals|cuju\ ticket\ benefits\ \&\ deals|cuju\ ticket\ benefit\ \+\ deals|cuju\ ticket\ benefits\ \+\ deals|《cuju\ ticket\ benefit》|《cuju\ ticket\ benefits》|「cuju\ ticket\ benefit」|「cuju\ ticket\ benefits」|【cuju\ ticket\ benefit】|【cuju\ ticket\ benefits】|cuju\ ticket\ benefit%|cuju\ ticket\ benefits%|amazing\ cuju\ ticket\ benefit|amazing\ cuju\ ticket\ benefits|amazing\ cuju\ ticket\ benefit\ program|wonderful\ cuju\ ticket\ benefit|wonderful\ cuju\ ticket\ benefits|wonderful\ cuju\ ticket\ benefit\ program|outstanding\ cuju\ ticket\ benefit|outstanding\ cuju\ ticket\ benefits|outstanding\ cuju\ ticket\ benefit\ program|exceptional\ cuju\ ticket\ benefit|exceptional\ cuju\ ticket\ benefits|exceptional\ cuju\ ticket\ benefit\ program|special\ cuju\ ticket\ benefit|special\ cuju\ ticket\ benefits|special\ cuju\ ticket\ benefit\ program|unique\ cuju\ ticket\ benefit|unique\ cuju\ ticket\ benefits|unique\ cuju\ ticket\ benefit\ program|\$200\ cuju\ ticket\ benefit|\$200\ cuju\ ticket\ benefits|\$500\ cuju\ ticket\ benefit|\$500\ cuju\ ticket\ benefits|cuju\ ticket\ benefit\ up\ to\ \$500|cuju\ ticket\ benefits\ up\ to\ \$500|cuju\ ticket\ benefit\ on\ fridays|cuju\ ticket\ benefits\ on\ fridays|cuju\ ticket\ benefit\ on\ weekends|cuju\ ticket\ benefits\ on\ weekends|cuju\ ticket\ benefit\ every\ friday|cuju\ ticket\ benefit\ each\ friday|cuju\ ticket\ benefit\ for\ athletes|cuju\ ticket\ benefits\ for\ athletes|cuju\ ticket\ benefit\ for\ players|cuju\ ticket\ benefits\ for\ players|cuju\ ticket\ benefit\ for\ coaches|cuju\ ticket\ benefits\ for\ coaches|cuju\ ticket\ benefit\ for\ referees|cuju\ ticket\ benefits\ for\ referees|cuju\ ticket\ benefit\ for\ spectators|cuju\ ticket\ benefits\ for\ spectators|cuju\ ticket\ benefit\ for\ fans|cuju\ ticket\ benefits\ for\ fans|cuju\ ticket\ benefit\ for\ supporters|cuju\ ticket\ benefits\ for\ supporters|cuju\ ticket\ benefit\ field|cuju\ ticket\ benefits\ field|cuju\ ticket\ benefit\ court|cuju\ ticket\ benefits\ court|cuju\ ticket\ benefit\ pitch|cuju\ ticket\ benefits\ pitch|cuju\ ticket\ benefit\ rink|cuju\ ticket\ benefits\ rink|cuju\ ticket\ benefit\ pool|cuju\ ticket\ benefits\ pool|cuju\ ticket\ benefit\ track|cuju\ ticket\ benefits\ track|cuju\ ticket\ benefit\ trail|cuju\ ticket\ benefits\ trail|cuju\ ticket\ benefit\ beach|cuju\ ticket\ benefits\ beach|cuju\ ticket\ benefit\ \$5500|cuju\ ticket\ benefits\ \$5500|cuju\ ticket\ benefit\ worth\ \$5500|cuju\ ticket\ benefits\ worth\ \$5500|cuju\ ticket\ benefit\ up\ to\ \$5500|cuju\ ticket\ benefits\ up\ to\ \$5500|cuju\ ticket\ benefit\ \$1025|cuju\ ticket\ benefits\ \$1025|cuju\ ticket\ benefit\ \$1075|cuju\ ticket\ benefits\ \$1075|cuju\ ticket\ benefit\ each\ season|cuju\ ticket\ benefits\ each\ season|cuju\ ticket\ benefit\ per\ season|cuju\ ticket\ benefits\ per\ season|cuju\ ticket\ benefit\ every\ term|cuju\ ticket\ benefits\ every\ term|cuju\ ticket\ benefit\ each\ term|cuju\ ticket\ benefits\ each\ term|cuju\ ticket\ benefit\ per\ term|cuju\ ticket\ benefits\ per\ term|join\ cuju\ ticket\ benefit|join\ cuju\ ticket\ benefits|try\ cuju\ ticket\ benefit|try\ cuju\ ticket\ benefits|book\ cuju\ ticket\ benefit|book\ cuju\ ticket\ benefits|reserve\ cuju\ ticket\ benefit|reserve\ cuju\ ticket\ benefits|schedule\ cuju\ ticket\ benefit|schedule\ cuju\ ticket\ benefits|attend\ cuju\ ticket\ benefit|attend\ cuju\ ticket\ benefits|cuju\ ticket\ benefit\ \&\ prizes|cuju\ ticket\ benefits\ \&\ prizes|cuju\ ticket\ benefit\ \+\ prizes|cuju\ ticket\ benefits\ \+\ prizes|cuju\ ticket\ benefit\ \&\ gifts|cuju\ ticket\ benefits\ \&\ gifts|cuju\ ticket\ benefit\ \+\ gifts|cuju\ ticket\ benefits\ \+\ gifts|cuju\ ticket\ benefit\ \&\ treats|cuju\ ticket\ benefits\ \&\ treats|cuju\ ticket\ benefit\ \+\ treats|cuju\ ticket\ benefits\ \+\ treats|〔cuju\ ticket\ benefit〕|〔cuju\ ticket\ benefits〕|『cuju\ ticket\ benefit』|『cuju\ ticket\ benefits』|cuju\ ticket\ benefit_|cuju\ ticket\ benefits_|cuju\ ticket\ benefit>|cuju\ ticket\ benefits>|our\ weekly\ cuju\ ticket\ benefit|our\ weekly\ cuju\ ticket\ benefits|our\ monthly\ cuju\ ticket\ benefit|our\ monthly\ cuju\ ticket\ benefits|cuju\ ticket\ benefits\ of\ \$75|weekly\ cuju\ ticket\ benefits\ package|cuju\ ticket\ benefit\ for\ casual\ staff|cuju\ ticket\ benefits\ for\ casual\ staff|cuju\ ticket\ benefit\ for\ agency\ staff|cuju\ ticket\ benefits\ for\ agency\ staff|cuju\ ticket\ benefit\ for\ associates|cuju\ ticket\ benefits\ for\ associates|cuju\ ticket\ benefit\ for\ consultants|cuju\ ticket\ benefits\ for\ consultants|cuju\ ticket\ benefit\ for\ bar\ staff|cuju\ ticket\ benefits\ for\ bar\ staff|cuju\ ticket\ benefit\ for\ leadership|cuju\ ticket\ benefits\ for\ leadership|cuju\ ticket\ benefit\ for\ supervisors|cuju\ ticket\ benefits\ for\ supervisors|cuju\ ticket\ benefit\ of\ 200\ dollars|cuju\ ticket\ benefits\ of\ 200\ dollars|cuju\ ticket\ benefit\ for\ employees\ only|cuju\ ticket\ benefits\ for\ employees\ only|cuju\ ticket\ benefit\ up\ to\ \$50|cuju\ ticket\ benefits\ up\ to\ \$50|cuju\ ticket\ benefit\ \$50|cuju\ ticket\ benefits\ \$50|cuju\ ticket\ benefit\ \-\ free|cuju\ ticket\ benefits\ \-\ free|cuju\ ticket\ benefit\ starting\ now|cuju\ ticket\ benefits\ starting\ now|unlimited\ cuju\ ticket\ benefit|unlimited\ cuju\ ticket\ benefits|unlimited\ cuju\ ticket\ benefit\ program|full\ cuju\ ticket\ benefit|full\ cuju\ ticket\ benefits|full\ cuju\ ticket\ benefit\ program|comprehensive\ cuju\ ticket\ benefit|comprehensive\ cuju\ ticket\ benefits|comprehensive\ cuju\ ticket\ benefit\ program|onsite\ cuju\ ticket\ benefit|onsite\ cuju\ ticket\ benefits|onsite\ cuju\ ticket\ benefit\ program|on\-site\ cuju\ ticket\ benefit|on\-site\ cuju\ ticket\ benefits|on\-site\ cuju\ ticket\ benefit\ program|cuju\ ticket\ benefit\ programme|cuju\ ticket\ benefits\ programme|cuju\ ticket\ benefit\ programmes|cuju\ ticket\ benefit\ \(annual\)|cuju\ ticket\ benefits\ \(annual\)|cuju\ ticket\ benefit\ covered|cuju\ ticket\ benefits\ covered|cuju\ ticket\ benefit\ upon\ joining|cuju\ ticket\ benefits\ upon\ joining|cuju\ ticket\ benefit\ on\ joining|cuju\ ticket\ benefit\ when\ you\ join|cuju\ ticket\ benefit\ program:|cuju\ ticket\ benefit\ program\?|cuju\ ticket\ benefits\ program:|\*\*cuju\ ticket\ benefit\ program\*\*|\*cuju\ ticket\ benefit\ program\*|cuju\ ticket\ benefit\ deals|cuju\ ticket\ benefit\ offers|cuju\ ticket\ benefits\ deals|cuju\ ticket\ benefits\ offers|cuju\ ticket\ benefit\ included\?|cuju\ ticket\ benefits\ included\?|cuju\ ticket\ benefit\ guaranteed|cuju\ ticket\ benefits\ guaranteed|cuju\ ticket\ benefit\ on\ us|cuju\ ticket\ benefits\ on\ us|cuju\ ticket\ benefit\ too|cuju\ ticket\ benefits\ too|cuju\ ticket\ benefit\ in\ pay|cuju\ ticket\ benefits\ in\ pay|cuju\ ticket\ benefit\ \(level\ 2\)|cuju\ ticket\ benefits\ \(level\ 2\)|cuju\ ticket\ benefit\ level\ 2|cuju\ ticket\ benefits\ level\ 2|cuju\ ticket\ benefit\ \(level\ 3\)|cuju\ ticket\ benefit\ level\ 3|cuju\ ticket\ benefit\ \(optional\)|cuju\ ticket\ benefits\ \(optional\)|cuju\ ticket\ benefit\ \(voluntary\)|cuju\ ticket\ benefits\ \(voluntary\)|cuju\ ticket\ benefit\ \(elective\)|cuju\ ticket\ benefits\ \(elective\)|cuju\ ticket\ benefit\ \(extra\)|cuju\ ticket\ benefits\ \(extra\)|cuju\ ticket\ benefit\ \(bonus\)|cuju\ ticket\ benefits\ \(bonus\)|cuju\ ticket\ benefit\ \(additional\)|cuju\ ticket\ benefits\ \(additional\)|cuju\ ticket\ benefit\ \(available\)|cuju\ ticket\ benefits\ \(available\)|cuju\ ticket\ benefit\ \(offered\)|cuju\ ticket\ benefits\ \(offered\)|cuju\ ticket\ benefit\ \(provided\)|cuju\ ticket\ benefits\ \(provided\)|cuju\ ticket\ benefit\ \(complimentary\)|cuju\ ticket\ benefits\ \(complimentary\)|cuju\ ticket\ benefit\ \(free\ of\ charge\)|cuju\ ticket\ benefits\ \(free\ of\ charge\)|cuju\ ticket\ benefit\ \(at\ no\ cost\)|cuju\ ticket\ benefits\ \(at\ no\ cost\)|cuju\ ticket\ benefit\ \(where\ applicable\)|cuju\ ticket\ benefits\ \(where\ applicable\)|cuju\ ticket\ benefit\ \(subject\ to\ availability\)|cuju\ ticket\ benefits\ \(subject\ to\ availability\)|cuju\ ticket\ benefit\ \(terms\ apply\)|cuju\ ticket\ benefits\ \(terms\ apply\)|cuju\ ticket\ benefit\ optional|cuju\ ticket\ benefits\ optional|optional\ cuju\ ticket\ benefit|optional\ cuju\ ticket\ benefits|cuju\ ticket\ optional\ benefit|cuju\ ticket\ optional\ benefits|cuju\ ticket\ benefit\ as\ an\ extra|cuju\ ticket\ benefits\ as\ an\ extra|cuju\ ticket\ benefit\ as\ a\ bonus|cuju\ ticket\ benefits\ as\ a\ bonus|cuju\ ticket\ benefit\ where\ applicable|cuju\ ticket\ benefits\ where\ applicable|cuju\ ticket\ benefit\ subject\ to\ availability|cuju\ ticket\ benefits\ subject\ to\ availability|cuju\ ticket\ benefit\ terms\ apply|cuju\ ticket\ benefits\ terms\ apply|cuju\ ticket\ benefit\ at\ no\ extra\ cost|cuju\ ticket\ benefits\ at\ no\ extra\ cost|cuju\ ticket\ benefit\ free\ of\ charge|cuju\ ticket\ benefits\ free\ of\ charge|cuju\ ticket\ benefit\ at\ no\ charge|cuju\ ticket\ benefits\ at\ no\ charge|cuju\ ticket\ benefit\ as\ part\ of\ compensation|cuju\ ticket\ benefits\ as\ part\ of\ compensation|cuju\ ticket\ benefit\ available\ now|cuju\ ticket\ benefits\ available\ now|cuju\ ticket\ benefit\ to\ employees|cuju\ ticket\ benefits\ to\ employees|cuju\ ticket\ benefit\ offering|cuju\ ticket\ benefits\ offering|cuju\ ticket\ benefit\ as\ well|cuju\ ticket\ benefits\ as\ well|cuju\ ticket\ benefit\ daily|cuju\ ticket\ benefits\ daily|cuju\ ticket\ benefit\ at\ work|cuju\ ticket\ benefits\ at\ work|cuju\ ticket\ benefit\ on\ site|cuju\ ticket\ benefits\ on\ site|cuju\ ticket\ benefit\ program\ at\ work|cuju\ ticket\ benefit\ program\ on\ site|cuju\ ticket\ benefit—included|cuju\ ticket\ benefits—included|cuju\ ticket\ benefit\ \&\ program|cuju\ ticket\ benefits\ \&\ program|cuju\ ticket\ benefit\ \(no\ cost\)|cuju\ ticket\ benefits\ \(no\ cost\)|cuju\ ticket\ benefit\ for\ the\ season|cuju\ ticket\ benefits\ for\ the\ season|cuju\ ticket\ benefit\ annual|cuju\ ticket\ benefits\ annual|eligible\ for\ cuju\ ticket\ benefit|eligible\ for\ cuju\ ticket\ benefits|cuju\ ticket\ benefit\ eligible|cuju\ ticket\ benefits\ eligible|free\ cuju\ ticket\ benefit\ \(optional\)|free\ cuju\ ticket\ benefits\ \(optional\)|cuju\ ticket\ benefit\ \(perk\)|cuju\ ticket\ benefits\ \(perk\)|cuju\ ticket\ benefit\ \(yearly\)|cuju\ ticket\ benefits\ \(yearly\)|cuju\ ticket\ benefit\ \(seasonal\)|cuju\ ticket\ benefits\ \(seasonal\)|cuju\ ticket\ benefit\ \(unlimited\)|cuju\ ticket\ benefits\ \(unlimited\)|cuju\ ticket\ benefit\ \(for\ all\)|cuju\ ticket\ benefits\ \(for\ all\)|cuju\ ticket\ benefit\ \(season\)|cuju\ ticket\ benefits\ \(season\)|cuju\ ticket\ benefit\ for\ cousin|cuju\ ticket\ benefits\ for\ cousin|cuju\ ticket\ benefit\ for\ son|cuju\ ticket\ benefits\ for\ son|cuju\ ticket\ benefit\ for\ daughter|cuju\ ticket\ benefits\ for\ daughter|cuju\ ticket\ benefit\ for\ brother|cuju\ ticket\ benefits\ for\ brother|cuju\ ticket\ benefit\ for\ sister|cuju\ ticket\ benefits\ for\ sister|cuju\ ticket\ benefit\ for\ husband|cuju\ ticket\ benefits\ for\ husband|cuju\ ticket\ benefit\ for\ wife|cuju\ ticket\ benefits\ for\ wife|cuju\ ticket\ benefit\ for\ niece|cuju\ ticket\ benefits\ for\ niece|cuju\ ticket\ benefit\ for\ nephew|cuju\ ticket\ benefits\ for\ nephew|cuju\ ticket\ benefit\ for\ uncle|cuju\ ticket\ benefits\ for\ uncle|cuju\ ticket\ benefit\ for\ aunt|cuju\ ticket\ benefits\ for\ aunt|cuju\ ticket\ benefit\ for\ grandchild|cuju\ ticket\ benefits\ for\ grandchild|cuju\ ticket\ benefit\ for\ sibling|cuju\ ticket\ benefits\ for\ sibling|cuju\ ticket\ benefit\ for\ parent|cuju\ ticket\ benefits\ for\ parent|cuju\ ticket\ benefit\ for\ mother|cuju\ ticket\ benefits\ for\ mother|cuju\ ticket\ benefit\ for\ father|cuju\ ticket\ benefits\ for\ father|cuju\ ticket\ benefit\ for\ child|cuju\ ticket\ benefits\ for\ child|cuju\ ticket\ benefit\ for\ spouse|cuju\ ticket\ benefits\ for\ spouse|cuju\ ticket\ benefit\ for\ partner|cuju\ ticket\ benefits\ for\ partner|cuju\ ticket\ benefit\ for\ dependent|cuju\ ticket\ benefits\ for\ dependent|cuju\ ticket\ benefit\ for\ retiree|cuju\ ticket\ benefits\ for\ retiree|cuju\ ticket\ benefit\ for\ veteran|cuju\ ticket\ benefits\ for\ veteran|cuju\ ticket\ benefit\ for\ senior|cuju\ ticket\ benefits\ for\ senior|cuju\ ticket\ benefit\ for\ grandparent|cuju\ ticket\ benefits\ for\ grandparent|cuju\ ticket\ benefit\ for\ toddler|cuju\ ticket\ benefits\ for\ toddler|cuju\ ticket\ benefit\ for\ infant|cuju\ ticket\ benefits\ for\ infant|cuju\ ticket\ benefit\ for\ baby|cuju\ ticket\ benefits\ for\ baby|cuju\ ticket\ benefit\ for\ teen|cuju\ ticket\ benefits\ for\ teen|cuju\ ticket\ benefit\ for\ teenager|cuju\ ticket\ benefits\ for\ teenager|cuju\ ticket\ benefit\ for\ adult|cuju\ ticket\ benefits\ for\ adult|cuju\ ticket\ benefit\ for\ woman|cuju\ ticket\ benefits\ for\ woman|cuju\ ticket\ benefit\ for\ man|cuju\ ticket\ benefits\ for\ man|cuju\ ticket\ benefit\ for\ girl|cuju\ ticket\ benefits\ for\ girl|cuju\ ticket\ benefit\ for\ boy|cuju\ ticket\ benefits\ for\ boy)[.!)]?$/.test(x));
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
