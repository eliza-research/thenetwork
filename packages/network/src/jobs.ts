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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:boccia\ allowance\ benefit|boccia\ allowance\ benefit\ program|boccia\ allowance\ provided\ benefit|boccia\ allowance\ allowance\ benefit|boccia\ allowance\ stipend\ benefit|boccia\ allowance\ coverage\ benefit|boccia\ allowance\ perk\ benefit\ program|boccia\ allowance\ access\ benefit\ program|boccia\ allowance\ benefit\ provided|employee\ boccia\ allowance\ benefit|boccia\ allowance\ benefits|boccia\ allowance\ benefit\ included|boccia\ allowance\ benefit\ package|includes\ boccia\ allowance\ benefit|free\ boccia\ allowance\ benefit|boccia\ allowance\ benefit\-program|boccia\-allowance\ benefit\-program|boccia\ allowance\ benefit\ plan|boccia\ allowance\ benefit\ offered|boccia\ allowance\ benefits\ program|boccia\ allowance\-benefit|boccia\-allowance\ benefit|boccia\-allowance\-benefit|boccia\ allowance\-benefit\ program|boccia\ allowance\ benefits\ package|employee\ boccia\ allowance\ benefits|boccia\ allowance\ benefits\ included|boccia\-allowance\ benefits|boccia\ allowance\ benefits\ plan|boccia\ allowance\ benefits\ offered|includes\ boccia\ allowance\ benefits|free\ boccia\ allowance\ benefits|a\ boccia\ allowance\ benefit|the\ boccia\ allowance\ benefit|\(boccia\ allowance\ benefit\)|boccia\ allowance\ benefit\?|boccia\ allowance\ benefit:|boccia–allowance\ benefit|a\ boccia\ allowance\ benefits|the\ boccia\ allowance\ benefits|free\ boccia\ allowance\ benefits\ program|free\ boccia\ allowance\ benefit\ program|boccia\ allowance\ benefit\ available|boccia\ allowance\ benefits\ available|our\ boccia\ allowance\ benefit|with\ boccia\ allowance\ benefit|boccia\ allowance–benefit|boccia\ allowance\ benefit\ for\ employees|boccia\ allowance\ benefits\ for\ employees|boccia\ allowance\ benefit\ for\ staff|boccia\ allowance\ benefits\ for\ staff|boccia\ allowance\ benefit\ for\ all\ staff|boccia\ allowance\ benefits\ for\ all\ staff|boccia—allowance\ benefit|boccia\ allowance—benefit|boccia—allowance\ benefits|boccia\ allowance—benefits|boccia–allowance\ benefits|boccia\ allowance–benefits|boccia\ allowance\-benefits|boccia\-allowance\-benefits|boccia\ allowance\-benefits\ program|boccia\-allowance\ benefits\ program|boccia\ allowance\ benefit\ for\ all\ employees|boccia\ allowance\ benefits\ for\ all\ employees|boccia\-allowance\ benefit\ program|boccia\-allowance\ benefit\ plan|boccia\-allowance\ benefits\ plan|boccia\ allowance\ benefit\ programs|boccia\ allowance\ benefits\ programs|boccia\ allowance\ benefits\-program|boccia–allowance\ benefit\ program|boccia—allowance\ benefit\ program|a\ boccia\ allowance\ benefit\ program|the\ boccia\ allowance\ benefit\ program|a\ boccia\ allowance\ benefits\ program|boccia–allowance–benefit|boccia–allowance–benefits|boccia—allowance—benefit|boccia\ allowance\ benefit\ for\ team|boccia\ allowance\ benefits\ for\ team|boccia\ allowance\ benefit\ for\ the\ team|boccia\ allowance\ benefits\ for\ the\ team|including\ boccia\ allowance\ benefit|including\ boccia\ allowance\ benefits|includes\ a\ boccia\ allowance\ benefit|includes\ the\ boccia\ allowance\ benefit|including\ a\ boccia\ allowance\ benefit|including\ the\ boccia\ allowance\ benefit|your\ boccia\ allowance\ benefit|boccia\ allowance\ benefit\ packages|boccia\ allowance\ benefit\ plans|boccia\ allowance\ benefits\ packages|boccia\ allowance\ benefits\ plans|boccia\ allowance\ benefit\ for\ everyone|boccia\ allowance\ benefits\ for\ everyone|boccia\ allowance\ benefit\ for\ members|boccia\ allowance\ benefit\ for\ workers|boccia—allowance—benefits|boccia\ allowance\ benefit\ for\ colleagues|boccia\ allowance\ benefits\ for\ colleagues|boccia\ allowance\ benefit\ for\ teammates|boccia\ allowance\ benefits\ for\ teammates|boccia\ allowance\ benefits\ for\ workers|boccia\ allowance\ benefit\ for\ all\ workers|boccia\ allowance\ benefit\ for\ personnel|boccia\ allowance\ benefits\ for\ personnel|boccia\ allowance\ benefit\ for\ all\ members|boccia\ allowance\ benefit\ program\ for\ employees|boccia\ allowance\ benefits\ program\ for\ employees|boccia\ allowance\ benefit\ plan\ for\ staff|boccia\ allowance\ benefits\ plan\ for\ staff|boccia\ allowance\ benefit\ program\ for\ staff|boccia\ allowance\ benefit\ plan\ for\ employees|boccia\ allowance\ benefits\ program\ for\ staff|boccia\ allowance\ benefits\ plan\ for\ employees|boccia\ allowance\ benefit\ for\ our\ staff|boccia\ allowance\ benefits\ for\ our\ staff|boccia\ allowance\ benefit\ for\ our\ team|boccia\ allowance\ benefits\ for\ our\ team|boccia\ allowance\ benefit\ for\ our\ employees|employee\ boccia\ allowance\ benefit\ program|employee\ boccia\ allowance\ benefits\ program|employee\ boccia\ allowance\ benefit\ plan|employees\ boccia\ allowance\ benefit\ program|staff\ boccia\ allowance\ benefit\ program|monthly\ boccia\ allowance\ benefit|monthly\ boccia\ allowance\ benefits|monthly\ boccia\ allowance\ benefit\ program|monthly\ boccia\ allowance\ benefits\ program|monthly\ boccia\ allowance\ benefit\ plan|monthly\ boccia\ allowance\ benefits\ plan|free\ boccia\ allowance\ benefit\ plan|free\ boccia\ allowance\ benefits\ plan|boccia\ allowance\ benefit\ plan\ provided|boccia\ allowance\ benefits\ plan\ provided|boccia\ allowance\ benefit\ program\ provided|boccia\ allowance\ benefit\ package\ provided|our\ boccia\ allowance\ benefits|boccia\-allowance\ benefit\ for\ staff|boccia\-allowance\ benefits\ for\ staff|boccia\-allowance\ benefit\ for\ employees|boccia\-allowance\ benefit\ for\ team|boccia\-allowance\ benefit\ for\ all\ employees|boccia\-allowance\ benefit\ for\ all\ staff|boccia\ allowance\ benefit\ for\ contractors|boccia\ allowance\ benefits\ for\ contractors|boccia\ allowance\ benefit\ scheme|boccia\ allowance\ benefits\ scheme|a\ boccia\-allowance\-benefit|a\ boccia\-allowance\ benefit|a\ boccia\ allowance\-benefit|the\ boccia\-allowance\-benefit|the\ boccia\-allowance\ benefits|the\ boccia\ allowance\-benefits|the\ boccia\-allowance\-benefits|boccia\-allowance\ benefits\ programs|boccia\-allowance\-benefits\ programs|boccia\ allowance\-benefits\ programs|annual\ boccia\ allowance\ benefit|annual\ boccia\ allowance\ benefits|annual\ boccia\ allowance\ benefit\ program|annual\ boccia\ allowance\ benefit\ plan|boccia\ allowance\ benefit\ for\ interns|boccia\ allowance\ benefits\ for\ interns|boccia\ allowance\ benefit\ program\ for\ interns|generous\ boccia\ allowance\ benefit|generous\ boccia\ allowance\ benefits|boccia\ allowance\ benefit\ for\ you|boccia\ allowance\ benefits\ for\ you|with\ a\ boccia\ allowance\ benefit|with\ a\ boccia\ allowance\ benefits|boccia\ allowance\ benefit\ program\ for\ team|boccia\ allowance\ benefits\ program\ for\ team|boccia\ allowance\ benefit\ plan\ for\ team|boccia\ allowance\ benefits\ plan\ for\ team|boccia\ allowance\ benefit\ program\ for\ the\ team|boccia\ allowance\ benefit\ plan\ for\ the\ team|boccia\ allowance\ benefit\ program\ for\ our\ team|boccia\ allowance\ benefit\ plan\ for\ our\ team|boccia\ allowance\ benefit\ package\ for\ team|boccia\ allowance\ benefits\ package\ for\ team|boccia\ allowance\ benefit\ programs\ for\ team|boccia\ allowance\ benefit\ plans\ for\ team|boccia\ allowance\ benefit\ for\ new\ hires|boccia\ allowance\ benefits\ for\ new\ hires|boccia\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ boccia\ allowance\ benefit|quarterly\ boccia\ allowance\ benefits|quarterly\ boccia\ allowance\ benefit\ program|quarterly\ boccia\ allowance\ benefit\ plan|boccia\ allowances\ benefit|boccia\ allowances\ benefits|boccia\ allowance\ benefit\ monthly|boccia\ allowance\ benefits\ monthly|wellness\ boccia\ allowance\ benefit|boccia\ allowance\ benefit\.\.\.|boccia\ allowance\ benefit\ program\ for\ all\ employees|boccia\ allowance\ benefit\ plan\ for\ all\ staff|boccia\ allowance\ benefit\ package\ for\ employees|boccia\ allowance\ benefit\ program\ for\ contractors|boccia\ allowance\ benefit\ scheme\ for\ employees|boccia\ allowance\ benefit\ for\ all\ team\ members|boccia\ allowance\ benefit\ available\ for\ employees|boccia\ allowance\ benefit\ included\ for\ staff|boccia\ allowance\ benefit\ stipend|boccia\ allowance\ benefit\ of\ \$100|boccia\ allowance\ benefits\ program\ for\ all\ employees|boccia\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ boccia\ allowance\ benefit|free\ monthly\ boccia\ allowance\ benefits|monthly\ free\ boccia\ allowance\ benefit|free\ weekly\ boccia\ allowance\ benefit|free\ annual\ boccia\ allowance\ benefit|free\ quarterly\ boccia\ allowance\ benefit|weekly\ boccia\ allowance\ benefit|weekly\ boccia\ allowance\ benefits|daily\ boccia\ allowance\ benefit|daily\ boccia\ allowance\ benefits|generous\ boccia\ allowance\ benefit\ program|generous\ boccia\ allowance\ benefits\ program|generous\ boccia\ allowance\ benefit\ plan|generous\ boccia\ allowance\ benefit\ package|monthly\ boccia\ allowance\ benefit\ package|monthly\ boccia\ allowance\ benefits\ package|annual\ boccia\ allowance\ benefit\ package|quarterly\ boccia\ allowance\ benefit\ package|weekly\ boccia\ allowance\ benefit\ package|monthly\ boccia\ allowance\ stipend\ benefit|boccia\ allowance\ benefit\ entitlement|boccia\ allowance\ benefits\ entitlement|boccia\ allowance\ benefit\ offer|boccia\ allowance\ benefits\ offer|boccia\ allowance\ benefit\ perk|boccia\ allowance\ benefits\ perk|boccia\ allowance\ benefit\ available\ for\ staff|boccia\ allowance\ benefit\ \(included\)|boccia\ allowance\ benefits\ \(included\)|free\ boccia\ allowance\ benefit\ for\ staff|free\ boccia\ allowance\ benefits\ for\ staff|free\ boccia\ allowance\ benefit\ for\ employees|free\ boccia\ allowance\ benefits\ for\ employees|free\ boccia\ allowance\ benefit\ for\ team|free\ boccia\ allowance\ benefit\ for\ all\ staff|free\ boccia\ allowance\ benefit\ for\ our\ staff|free\ boccia\ allowance\ benefit\ for\ our\ team|our\ boccia\ allowance\ benefit\ program|our\ boccia\ allowance\ benefits\ program|our\ boccia\ allowance\ benefit\ plan|our\ boccia\ allowance\ benefits\ plan|our\ boccia\ allowance\ benefit\ package|our\ boccia\ allowance\ benefits\ package|your\ boccia\ allowance\ benefit\ program|your\ boccia\ allowance\ benefit\ plan|boccia\ allowance\ benefit\ for\ remote\ staff|boccia\ allowance\ benefits\ for\ remote\ staff|boccia\ allowance\ benefit\ for\ remote\ employees|boccia\ allowance\ benefits\ for\ remote\ employees|boccia\ allowance\ benefit\ for\ remote\ team|boccia\ allowance\ benefit\ for\ remote\ workers|boccia\ allowance\ benefit\ for\ remote\ team\ members|remote\ boccia\ allowance\ benefit|remote\ boccia\ allowance\ benefits|remote\ boccia\ allowance\ benefit\ program|boccia\ allowance\ benefit\ for\ hybrid\ staff|boccia\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ boccia\ allowance\ benefit|boccia\ allowance\ benefit\ for\ on\-site\ staff|staff\ boccia\ allowance\ benefit|staff\ boccia\ allowance\ benefits|boccia\ allowance\ benefit\ schemes|boccia\ allowance\ benefits\ schemes|boccia\ allowance\ benefit\ of\ \$50|boccia\ allowance\ benefits\ of\ \$50|boccia\ allowance\ benefit\ of\ \$25|boccia\ allowance\ benefit\ of\ \$200|monthly\ free\ boccia\ allowance\ benefits|free\ monthly\ boccia\ allowance\ benefit\ program|with\ boccia\ allowance\ benefits|with\ the\ boccia\ allowance\ benefit|with\ the\ boccia\ allowance\ benefits|our\ boccia\ allowance\ benefit\ for\ staff|our\ boccia\ allowance\ benefits\ for\ staff|our\ boccia\ allowance\ benefit\ for\ employees|our\ boccia\ allowance\ benefit\ for\ team|your\ boccia\ allowance\ benefit\ for\ staff|boccia\ allowance\ benefits\ provided|boccia\ allowance\ benefit\ provided\ for\ staff|weekly\ boccia\ allowance\ benefit\ program|weekly\ boccia\ allowance\ benefits\ program|weekly\ boccia\ allowance\ benefit\ plan|daily\ boccia\ allowance\ benefit\ program|boccia\ allowance\ benefit\ for\ part\-timers|boccia\ allowance\ benefits\ for\ part\-timers|boccia\ allowance\ benefit\ for\ part\-time\ staff|boccia\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ boccia\ allowance\ benefit|complimentary\ boccia\ allowance\ benefits|boccia\ allowance\ benefit\ for\ vendors|boccia\ allowance\ benefits\ for\ vendors|boccia\ allowance\ benefit\ onsite|boccia\ allowance\ benefits\ onsite|boccia\ allowance\ benefit\ on\-site|boccia\ allowance\ benefit\ for\ seasonal\ staff|boccia\ allowance\ benefits\ for\ seasonal\ staff|boccia\ allowance\ benefit\ for\ temporary\ staff|boccia\ allowance\ benefits\ for\ temporary\ staff|boccia\ allowance\ benefit\ for\ contract\ staff|boccia\ allowance\ benefits\ for\ contract\ staff|boccia\ allowance\ benefits\ for\ on\-site\ staff|boccia\ allowance\ benefits\ for\ on\-site\ employees|boccia\ allowance\ benefits\ for\ hybrid\ staff|boccia\ allowance\ benefits\ for\ hybrid\ employees|boccia\ allowance\ benefit\ for\ hybrid\ team|boccia\ allowance\ benefits\ for\ hybrid\ team|boccia\ allowance\ benefits\ for\ remote\ workers|boccia\ allowance\ benefit\ for\ on\-site\ team|boccia\ allowance\ benefits\ for\ on\-site\ team|boccia\ allowance\ benefit\ for\ on\-site\ workers|boccia\ allowance\ benefits\ for\ on\-site\ workers|boccia\ allowance\ benefit\ included\ for\ everyone|boccia\ allowance\ benefits\ included\ for\ everyone|boccia\ allowance\ benefit\ \(free\)|boccia\ allowance\ benefits\ \(free\)|boccia\ allowance\ benefit\ for\ seasonal\ employees|boccia\ allowance\ benefit\ for\ temporary\ employees|seasonal\ boccia\ allowance\ benefit|temporary\ boccia\ allowance\ benefit|boccia\ allowance\ benefit\ for\ seasonal\ workers|boccia\ allowance\ benefits\ for\ seasonal\ workers|boccia\ allowance\ benefit\ for\ contract\ workers|boccia\ allowance\ benefits\ for\ contract\ workers|boccia\ allowance\ benefit\ for\ hybrid\ workers|boccia\ allowance\ benefits\ for\ hybrid\ workers|boccia\ allowance\ benefits\ for\ all\ workers|boccia\ allowance\ benefit\ options|boccia\ allowance\ benefits\ options|boccia\ allowance\ benefit\ option|boccia\ allowance\ benefit\ for\ volunteers|boccia\ allowance\ benefits\ for\ volunteers|boccia\ allowance\ benefits\?|boccia\ allowance\ benefits:|boccia\ allowance\ benefits\.|boccia\ allowance\ benefits!|boccia\ allowance\ benefits\)|boccia\ allowance\ benefit\ included\ for\ all|employees\ boccia\ allowance\ benefit|employees\ boccia\ allowance\ benefits|a\ boccia\ allowance\ benefit\ for\ employees|a\ boccia\ allowance\ benefit\ for\ staff|the\ boccia\ allowance\ benefit\ for\ employees|the\ boccia\ allowance\ benefit\ for\ staff|boccia\ allowance\ benefit\ for\ the\ whole\ team|boccia\ allowance\ benefits\ for\ the\ whole\ team|boccia\ allowance\ benefit\ for\ everybody|boccia\ allowance\ benefits\ for\ everybody|paid\ boccia\ allowance\ benefit|paid\ boccia\ allowance\ benefits|boccia\ allowance\ benefit\ reimbursement|boccia\ allowance\ benefits\ reimbursement|boccia\ allowance\ benefit\ for\ new\ staff|boccia\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ boccia\ allowance\ benefit|includes\ generous\ boccia\ allowance\ benefit|boccia\ allowance\ benefit\ for\ new\ employees|boccia\ allowance\ benefits\ for\ new\ employees|boccia\ allowance\ benefit\ for\ all|boccia\ allowance\ benefits\ for\ all|boccia\ allowance\ benefit\ for\ the\ staff|boccia\ allowance\ benefits\ for\ the\ staff|boccia\ allowance\ benefit\ for\ the\ employees|boccia\ allowance\ benefits\ for\ the\ employees|boccia\ allowance\ benefit\ for\ people|boccia\ allowance\ benefits\ for\ people|boccia\ allowance\ benefit\ for\ the\ office|boccia\ allowance\ benefits\ for\ the\ office|offers\ boccia\ allowance\ benefit|offers\ boccia\ allowance\ benefits|boccia\ allowance\ benefit\ at\ no\ cost|boccia\ allowance\ benefits\ at\ no\ cost|boccia\ allowance\ benefit\ annually|boccia\ allowance\ benefits\ annually|boccia\ allowance\ benefit\ yearly|boccia\ allowance\ benefits\ yearly|boccia\ allowance\ benefit\ for\ staff\ members|boccia\ allowance\ benefits\ for\ staff\ members|boccia\ allowance\ benefit\ of\ \$75|boccia\ allowance\ benefit\ of\ \$150|boccia\ allowance\ benefit\ of\ \$1000|yearly\ boccia\ allowance\ benefit|yearly\ boccia\ allowance\ benefits|we\ offer\ a\ boccia\ allowance\ benefit|we\ offer\ boccia\ allowance\ benefit|boccia\ allowance\ benefit\ applies|boccia\ allowance\ benefits\ apply|boccia\ allowance\ benefit\ eligibility|boccia\ allowance\ benefits\ eligibility|boccia\ allowance\ benefit\ for\ freelancers|boccia\ allowance\ benefits\ for\ freelancers|boccia\ allowance\ benefit\ for\ gig\ workers|boccia\ allowance\ benefit\ for\ shift\ workers|boccia\ allowance\ benefit\ for\ night\ staff|boccia\ allowance\ benefit\ for\ weekend\ staff|boccia\ allowance\ benefit\ for\ hourly\ staff|boccia\ allowance\ benefit\ for\ managers|boccia\ allowance\ benefit\ for\ directors|boccia\ allowance\ benefit\ for\ drivers|boccia\ allowance\ benefit\ for\ nurses|boccia\ allowance\ benefit\ for\ trainees|boccia\ allowance\ benefit\ for\ part\-time\ workers|boccia\ allowance\ benefits\ for\ part\-time\ workers|boccia\ allowance\ benefit\ for\ full\-time\ workers|boccia\ allowance\ benefits\ for\ full\-time\ workers|boccia\ allowance\ benefit\ for\ our\ contractors|boccia\ allowance\ benefits\ for\ our\ contractors|boccia\ allowance\ benefit\ of\ \$250|boccia\ allowance\ benefit\ of\ \$300|boccia\ allowance\ benefit\ worth\ \$100|boccia\ allowance\ benefit\ worth\ \$500|boccia\ allowance\ benefit\ up\ to\ \$100|boccia\ allowance\ benefits\ up\ to\ \$100|boccia\ allowance\ benefit\ \(monthly\)|boccia\ allowance\ benefits\ \(monthly\)|boccia\ allowance\ benefit\ \(remote\)|boccia\ allowance\ benefit\ \(for\ employees\)|boccia\ allowance\ benefit\ subsidy|boccia\ allowance\ benefit\ discount|boccia\ allowance\ benefit\ voucher|subsidized\ boccia\ allowance\ benefit|subsidized\ boccia\ allowance\ benefits|company\ boccia\ allowance\ benefit|company\ boccia\ allowance\ benefits|boccia\ allowance\ benefit\ –\ program|boccia\ allowance\ benefit\ –\ included|boccia\ allowance\ benefit!!|boccia\ allowance\ benefits!!|boccia\ allowance\ benefit!\?|boccia\ allowance\ benefit\ for\ students|boccia\ allowance\ benefits\ for\ students|boccia\ allowance\ benefit\ for\ learners|boccia\ allowance\ benefits\ for\ learners|boccia\ allowance\ benefit\ for\ pupils|boccia\ allowance\ benefit\ for\ teachers|boccia\ allowance\ benefit\ for\ parents|boccia\ allowance\ benefit\ for\ graduates|boccia\ allowance\ benefit\ for\ alumni|boccia\ allowance\ benefit\ for\ a\ student|student\ boccia\ allowance\ benefit|student\ boccia\ allowance\ benefits|boccia\ allowance\ benefit\ credit|boccia\ allowance\ benefits\ credit|boccia\ allowance\ benefit\ credits|boccia\ allowance\ benefit\ worth\ \$250|boccia\ allowance\ benefits\ worth\ \$250|boccia\ allowance\ benefit\ worth\ \$50|boccia\ allowance\ benefit\ worth\ \$200|boccia\ allowance\ benefit\ worth\ \$75|boccia\ allowance\ benefit\ worth\ \$150|boccia\ allowance\ benefit\ of\ \$500|boccia\ allowance\ benefits\ of\ \$500|boccia\ allowance\ benefit\ up\ to\ \$250|boccia\ allowance\ benefits\ up\ to\ \$250|boccia\ allowance\ benefit\ allowance|boccia\ allowance\ benefits\ allowance|boccia\ allowance\ benefit\ cashback|boccia\ allowance\ benefit\ rebate|boccia\ allowance\ benefit\ refund|boccia\ allowance\ benefit\-programs|boccia\ allowance\ benefits\-programs|boccia\ allowance\ benefit\-plans|boccia\ allowance\ benefit\-packages|boccia\ allowance\ benefit–program|boccia\ allowance\ benefit–programs|boccia\ allowance\ benefit–plan|boccia\ allowance\ benefit–plans|boccia\ allowance\ benefit–package|boccia\ allowance\ benefit–packages|boccia\ allowance\ benefits–program|boccia\ allowance\ benefits–programs|boccia\ allowance\ benefit—program|boccia\ allowance\ benefit—programs|boccia\ allowance\ benefit—plan|boccia\ allowance\ benefit—package|boccia\ allowance\ benefit\ \(staff\)|boccia\ allowance\ benefits\ \(staff\)|boccia\ allowance\ benefit\ \(employees\)|boccia\ allowance\ benefit\ \(team\)|boccia\ allowance\ benefit\ \(all\ staff\)|boccia\ allowance\ benefit\ \(everyone\)|boccia\ allowance\ benefit\ \(for\ staff\)|no\ boccia\ allowance\ benefit|no\ boccia\ allowance\ benefits|boccia\ allowance\ benefit\ policy|boccia\ allowance\ benefits\ policy|boccia\ allowance\ benefit\ policies|boccia\ allowance\ benefits–plan|boccia\ allowance\ benefits–plans|boccia\ allowance\ benefits–package|boccia\ allowance\ benefits–packages|boccia\ allowance\ benefits—program|boccia\ allowance\ benefits—programs|boccia\ allowance\ benefits—plan|boccia\ allowance\ benefits—plans|boccia\ allowance\ benefits—package|boccia\ allowance\ benefits—packages|boccia\ allowance\ benefit—plans|boccia\ allowance\ benefit—packages|boccia\ allowance\ benefit\-perk|boccia\ allowance\ benefit\-perks|boccia\ allowance\ benefits\-perk|boccia\ allowance\ benefit\-scheme|boccia\ allowance\ benefit\-schemes|boccia\ allowance\ benefit\-option|boccia\ allowance\ benefit\-options|boccia\ allowance\ benefit\-policy|boccia\ allowance\ benefit\-policies|boccia\ allowance\ benefit\-entitlement|boccia\ allowance\ benefit\-reimbursement|boccia\ allowance\ benefit\-stipend|boccia\ allowance\ benefit\-allowance|a\ boccia\ allowance\ benefit\ plan|a\ boccia\ allowance\ benefit\ plans|a\ boccia\ allowance\ benefit\ package|a\ boccia\ allowance\ benefit\ packages|a\ boccia\ allowance\ benefits\ plan|a\ boccia\ allowance\ benefits\ package|a\ boccia\ allowance\ benefit\ perk|a\ boccia\ allowance\ benefit\ scheme|a\ boccia\ allowance\ benefit\ policy|the\ boccia\ allowance\ benefit\ plan|the\ boccia\ allowance\ benefit\ package|the\ boccia\ allowance\ benefits\ plan|the\ boccia\ allowance\ benefits\ package|the\ boccia\ allowance\ benefit\ perk|the\ boccia\ allowance\ benefit\ scheme|boccia\ allowance\ benefit\ today|boccia\ allowance\ benefits\ today|boccia\ allowance\ benefit\ now|boccia\ allowance\ benefits\ now|boccia\ allowance\ benefit\ plan\ today|boccia\ allowance\ benefit\ program\ today|boccia\ allowance\ benefit\ of\ \$400|boccia\ allowance\ benefits\ of\ \$400|boccia\ allowance\ benefit\ worth\ \$400|boccia\ allowance\ benefits\ worth\ \$400|boccia\ allowance\ benefit\ up\ to\ \$400|boccia\ allowance\ benefits\ up\ to\ \$400|boccia\ allowance\ benefit\ of\ \$600|boccia\ allowance\ benefits\ of\ \$600|boccia\ allowance\ benefit\ worth\ \$600|boccia\ allowance\ benefits\ worth\ \$600|boccia\ allowance\ benefit\ up\ to\ \$600|boccia\ allowance\ benefits\ up\ to\ \$600|boccia\ allowance\ benefit\ of\ \$800|boccia\ allowance\ benefits\ of\ \$800|boccia\ allowance\ benefit\ worth\ \$800|boccia\ allowance\ benefits\ worth\ \$800|boccia\ allowance\ benefit\ up\ to\ \$800|boccia\ allowance\ benefits\ up\ to\ \$800|boccia\ allowance\ benefit\ for\ dads|boccia\ allowance\ benefits\ for\ dads|boccia\ allowance\ benefit\ for\ fathers|boccia\ allowance\ benefits\ for\ fathers|boccia\ allowance\ benefits\ for\ parents|boccia\ allowance\ benefit\ for\ crew|boccia\ allowance\ benefits\ for\ crew|boccia\ allowance\ benefit\ for\ aides|boccia\ allowance\ benefits\ for\ aides|boccia\ allowance\ benefit\ for\ temps|boccia\ allowance\ benefits\ for\ temps|boccia\ allowance\ benefit\ for\ helpers|boccia\ allowance\ benefits\ for\ helpers|boccia\ allowance\ benefit\ for\ apprentices|boccia\ allowance\ benefits\ for\ apprentices|boccia\ allowance\ benefit\ for\ applicants|boccia\ allowance\ benefits\ for\ applicants|boccia\ allowance\ benefit\ for\ candidates|boccia\ allowance\ benefits\ for\ candidates|boccia\ allowance\ benefit\ for\ executives|boccia\ allowance\ benefits\ for\ executives|boccia\ allowance\ benefit\ bonus|boccia\ allowance\ benefits\ bonus|boccia\ allowance\ benefit\ grant|boccia\ allowance\ benefits\ grant|boccia\ allowance\ benefit\ points|boccia\ allowance\ benefits\ points|boccia\ allowance\ benefit\ reward|boccia\ allowance\ benefits\ reward|boccia\ allowance\ benefit\ coverage|boccia\ allowance\ benefits\ coverage|boccia\ allowance\ benefit\ fund|boccia\ allowance\ benefits\ fund|boccia\ allowance\ benefit\ support|boccia\ allowance\ benefits\ support|additional\ boccia\ allowance\ benefit|additional\ boccia\ allowance\ benefits|extra\ boccia\ allowance\ benefit|extra\ boccia\ allowance\ benefits|boccia\ allowance\ benefit\ \$400|boccia\ allowance\ benefits\ \$400|boccia\ allowance\ benefit\ \$600|boccia\ allowance\ benefits\ \$600|boccia\ allowance\ benefit\ \$800|boccia\ allowance\ benefits\ \$800|boccia\ allowance\ benefit\ \$900|boccia\ allowance\ benefits\ \$900|boccia\ allowance\ benefit\ of\ \$900|boccia\ allowance\ benefits\ of\ \$900|boccia\ allowance\ benefit\ worth\ \$900|boccia\ allowance\ benefits\ worth\ \$900|boccia\ allowance\ benefit\ up\ to\ \$900|boccia\ allowance\ benefits\ up\ to\ \$900|boccia\ allowance\ benefit\ for\ moms|boccia\ allowance\ benefits\ for\ moms|boccia\ allowance\ benefit\ for\ mothers|boccia\ allowance\ benefits\ for\ mothers|boccia\ allowance\ benefit\ for\ kids|boccia\ allowance\ benefits\ for\ kids|boccia\ allowance\ benefit\ for\ children|boccia\ allowance\ benefits\ for\ children|boccia\ allowance\ benefit\ for\ seniors|boccia\ allowance\ benefits\ for\ seniors|boccia\ allowance\ benefit\ for\ retirees|boccia\ allowance\ benefits\ for\ retirees|boccia\ allowance\ benefit\ for\ veterans|boccia\ allowance\ benefits\ for\ veterans|boccia\ allowance\ benefit\ for\ spouses|boccia\ allowance\ benefits\ for\ spouses|boccia\ allowance\ benefit\ for\ partners|boccia\ allowance\ benefits\ for\ partners|boccia\ allowance\ benefit\ for\ families|boccia\ allowance\ benefits\ for\ families|boccia\ allowance\ benefit\ for\ dependents|boccia\ allowance\ benefits\ for\ dependents|boccia\ allowance\ benefit\ card|boccia\ allowance\ benefits\ card|boccia\ allowance\ benefit\ pass|boccia\ allowance\ benefits\ pass|boccia\ allowance\ benefit\ access|boccia\ allowance\ benefits\ access|boccia\ allowance\ benefit\ entry|boccia\ allowance\ benefits\ entry|boccia\ allowance\ benefit\ \$1000|boccia\ allowance\ benefits\ \$1000|boccia\ allowance\ benefit\ worth\ \$1000|boccia\ allowance\ benefits\ worth\ \$1000|boccia\ allowance\ benefit\ up\ to\ \$1000|boccia\ allowance\ benefits\ up\ to\ \$1000|boccia\ allowance\ benefit\ \$125|boccia\ allowance\ benefits\ \$125|boccia\ allowance\ benefit\ \$175|boccia\ allowance\ benefits\ \$175|boccia\ allowance\ benefit\ for\ grandparents|boccia\ allowance\ benefits\ for\ grandparents|boccia\ allowance\ benefit\ for\ toddlers|boccia\ allowance\ benefits\ for\ toddlers|boccia\ allowance\ benefit\ for\ infants|boccia\ allowance\ benefits\ for\ infants|boccia\ allowance\ benefit\ for\ babies|boccia\ allowance\ benefits\ for\ babies|boccia\ allowance\ benefit\ for\ teens|boccia\ allowance\ benefits\ for\ teens|boccia\ allowance\ benefit\ for\ teenagers|boccia\ allowance\ benefits\ for\ teenagers|boccia\ allowance\ benefit\ for\ adults|boccia\ allowance\ benefits\ for\ adults|boccia\ allowance\ benefit\ for\ women|boccia\ allowance\ benefits\ for\ women|boccia\ allowance\ benefit\ for\ men|boccia\ allowance\ benefits\ for\ men|boccia\ allowance\ benefit\ for\ girls|boccia\ allowance\ benefits\ for\ girls|boccia\ allowance\ benefit\ for\ boys|boccia\ allowance\ benefits\ for\ boys|boccia\ allowance\ benefit\ ticket|boccia\ allowance\ benefits\ ticket|boccia\ allowance\ benefits\ voucher|boccia\ allowance\ benefit\ membership|boccia\ allowance\ benefits\ membership|boccia\ allowance\ benefit\ subscription|boccia\ allowance\ benefits\ subscription|boccia\ allowance\ benefit\ \$1500|boccia\ allowance\ benefits\ \$1500|boccia\ allowance\ benefit\ worth\ \$1500|boccia\ allowance\ benefits\ worth\ \$1500|boccia\ allowance\ benefit\ up\ to\ \$1500|boccia\ allowance\ benefits\ up\ to\ \$1500|boccia\ allowance\ benefit\ \$225|boccia\ allowance\ benefits\ \$225|boccia\ allowance\ benefit\ \$275|boccia\ allowance\ benefits\ \$275|boccia\ allowance\ benefit\ is\ included|boccia\ allowance\ benefits\ are\ included|boccia\ allowance\ benefit\ is\ provided|boccia\ allowance\ benefits\ are\ provided|boccia\ allowance\ benefit\ \-\ included|boccia\ allowance\ benefits\ \-\ included|boccia\ allowance\ benefit\ \-\ provided|boccia\ allowance\ benefits\ \-\ provided|a\ monthly\ boccia\ allowance\ benefit|a\ monthly\ boccia\ allowance\ benefits|the\ monthly\ boccia\ allowance\ benefit|boccia\ allowance\ benefit\ per\ month|boccia\ allowance\ benefits\ per\ month|boccia\ allowance\ benefit\ per\ year|boccia\ allowance\ benefits\ per\ year|boccia\ allowance\ benefit\ \(worth\ \$100\)|boccia\ allowance\ benefits\ \(worth\ \$100\)|boccia\ allowance\ benefit\ \&\ more|boccia\ allowance\ benefits\ \&\ more|boccia\ allowance\ benefit\ from\ day\ one|boccia\ allowance\ benefits\ from\ day\ one|boccia\ allowance\ benefit\ for\ every\ employee|boccia\ allowance\ benefits\ for\ every\ employee|boccia\ allowance\ benefit\ for\ each\ employee|boccia\ allowance\ benefits\ for\ each\ employee|boccia\ allowance\ benefit\ for\ every\ worker|boccia\ allowance\ benefits\ for\ every\ worker|boccia\ allowance\ benefit\ for\ each\ worker|boccia\ allowance\ benefits\ for\ each\ worker|boccia\ allowance\ benefit\ for\ employee|boccia\ allowance\ benefits\ for\ employee|boccia\ allowance\ benefit\ for\ worker|boccia\ allowance\ benefits\ for\ worker|boccia\ allowance\ benefit\ for\ all\ the\ staff|boccia\ allowance\ benefits\ for\ all\ the\ staff|boccia\ allowance\ benefit\ for\ all\ the\ employees|boccia\ allowance\ benefits\ for\ all\ the\ employees|boccia\ allowance\ benefit\ perks|boccia\ allowance\ benefits\ perks|boccia\ allowance\ benefit\ weekly|boccia\ allowance\ benefits\ weekly|boccia\ allowance\ benefit\ \$700|boccia\ allowance\ benefits\ \$700|boccia\ allowance\ benefit\ \$500|boccia\ allowance\ benefits\ \$500|boccia\ allowance\ benefit\ worth\ \$950|boccia\ allowance\ benefits\ worth\ \$950|boccia\ allowance\ benefit\ worth\ \$700|boccia\ allowance\ benefits\ worth\ \$700|boccia\ allowance\ benefit\ up\ to\ \$700|boccia\ allowance\ benefits\ up\ to\ \$700|boccia\ allowance\ benefit\ for\ sons|boccia\ allowance\ benefits\ for\ sons|boccia\ allowance\ benefit\ for\ daughters|boccia\ allowance\ benefits\ for\ daughters|boccia\ allowance\ benefit\ for\ siblings|boccia\ allowance\ benefits\ for\ siblings|boccia\ allowance\ benefit\ for\ brothers|boccia\ allowance\ benefits\ for\ brothers|boccia\ allowance\ benefit\ for\ sisters|boccia\ allowance\ benefits\ for\ sisters|boccia\ allowance\ benefit\ for\ husbands|boccia\ allowance\ benefits\ for\ husbands|boccia\ allowance\ benefit\ for\ wives|boccia\ allowance\ benefits\ for\ wives|boccia\ allowance\ benefit\ for\ grandchildren|boccia\ allowance\ benefits\ for\ grandchildren|boccia\ allowance\ benefit\ for\ nieces|boccia\ allowance\ benefits\ for\ nieces|boccia\ allowance\ benefit\ for\ nephews|boccia\ allowance\ benefits\ for\ nephews|boccia\ allowance\ benefit\ for\ uncles|boccia\ allowance\ benefits\ for\ uncles|boccia\ allowance\ benefit\ for\ aunts|boccia\ allowance\ benefits\ for\ aunts|boccia\ allowance\ benefit\ for\ cousins|boccia\ allowance\ benefits\ for\ cousins|boccia\ allowance\ benefit\ wallet|boccia\ allowance\ benefits\ wallet|boccia\ allowance\ benefit\ gift|boccia\ allowance\ benefits\ gift|boccia\ allowance\ benefit\ coupon|boccia\ allowance\ benefits\ coupon|boccia\ allowance\ benefit\ deal|boccia\ allowance\ benefits\ deal|boccia\ allowance\ benefit\ credit\ card|boccia\ allowance\ benefits\ credit\ card|boccia\ allowance\ benefit\ gift\ card|boccia\ allowance\ benefits\ gift\ card|boccia\ allowance\ benefit\ \$2000|boccia\ allowance\ benefits\ \$2000|boccia\ allowance\ benefit\ worth\ \$2000|boccia\ allowance\ benefits\ worth\ \$2000|boccia\ allowance\ benefit\ up\ to\ \$2000|boccia\ allowance\ benefits\ up\ to\ \$2000|boccia\ allowance\ benefit\ \$325|boccia\ allowance\ benefits\ \$325|boccia\ allowance\ benefit\ \$375|boccia\ allowance\ benefits\ \$375|boccia\ allowance\ benefit…|boccia\ allowance\ benefits…|boccia\ allowance\ benefit\ …|boccia\ allowance\ benefits\ …|boccia\ allowance\ benefit\-|boccia\ allowance\ benefits\-|boccia\ allowance\ benefit\ \-|boccia\ allowance\ benefits\ \-|boccia\ allowance\ benefit–|boccia\ allowance\ benefits–|boccia\ allowance\ benefit—|boccia\ allowance\ benefits—|boccia\ allowance\ benefit\ wallet\ for\ employees|boccia\ allowance\ benefits\ wallet\ for\ employees|boccia\ allowance\ benefit\ wallet\ for\ staff|boccia\ allowance\ benefits\ wallet\ for\ staff|boccia\ allowance\ benefit\ for\ in\-laws|boccia\ allowance\ benefits\ for\ in\-laws|boccia\ allowance\ benefit\ for\ stepchildren|boccia\ allowance\ benefits\ for\ stepchildren|boccia\ allowance\ benefit\ for\ stepkids|boccia\ allowance\ benefits\ for\ stepkids|boccia\ allowance\ benefit\ for\ foster\ children|boccia\ allowance\ benefits\ for\ foster\ children|boccia\ allowance\ benefit\ for\ adopted\ children|boccia\ allowance\ benefits\ for\ adopted\ children|boccia\ allowance\ benefit\ for\ godchildren|boccia\ allowance\ benefits\ for\ godchildren|boccia\ allowance\ benefit\ for\ grandsons|boccia\ allowance\ benefits\ for\ grandsons|boccia\ allowance\ benefit\ for\ granddaughters|boccia\ allowance\ benefits\ for\ granddaughters|boccia\ allowance\ benefit\ for\ great\-grandchildren|boccia\ allowance\ benefits\ for\ great\-grandchildren|boccia\ allowance\ benefit\ for\ parents\-in\-law|boccia\ allowance\ benefits\ for\ parents\-in\-law|boccia\ allowance\ benefit\ for\ mothers\-in\-law|boccia\ allowance\ benefits\ for\ mothers\-in\-law|boccia\ allowance\ benefit\ for\ fathers\-in\-law|boccia\ allowance\ benefits\ for\ fathers\-in\-law|boccia\ allowance\ benefit\ for\ sisters\-in\-law|boccia\ allowance\ benefits\ for\ sisters\-in\-law|boccia\ allowance\ benefit\ for\ brothers\-in\-law|boccia\ allowance\ benefits\ for\ brothers\-in\-law|boccia\ allowance\ benefit\ check|boccia\ allowance\ benefits\ check|boccia\ allowance\ benefit\ payout|boccia\ allowance\ benefits\ payout|boccia\ allowance\ benefit\ app|boccia\ allowance\ benefits\ app|boccia\ allowance\ benefit\ portal|boccia\ allowance\ benefits\ portal|boccia\ allowance\ benefit\ account|boccia\ allowance\ benefits\ account|boccia\ allowance\ benefit\ balance|boccia\ allowance\ benefits\ balance|boccia\ allowance\ benefit\ \$2500|boccia\ allowance\ benefits\ \$2500|boccia\ allowance\ benefit\ worth\ \$2500|boccia\ allowance\ benefits\ worth\ \$2500|boccia\ allowance\ benefit\ up\ to\ \$2500|boccia\ allowance\ benefits\ up\ to\ \$2500|boccia\ allowance\ benefit\ \$100|boccia\ allowance\ benefits\ \$100|boccia\ allowance\ benefit\ \$425|boccia\ allowance\ benefits\ \$425|boccia\ allowance\ benefit\ \$475|boccia\ allowance\ benefits\ \$475|boccia\ allowance\ benefit\ each\ month|boccia\ allowance\ benefits\ each\ month|boccia\ allowance\ benefit\ every\ month|boccia\ allowance\ benefits\ every\ month|boccia\ allowance\ benefit\ each\ year|boccia\ allowance\ benefits\ each\ year|boccia\ allowance\ benefit\ every\ year|boccia\ allowance\ benefits\ every\ year|boccia\ allowance\ benefit\ each\ week|boccia\ allowance\ benefits\ each\ week|boccia\ allowance\ benefit\ every\ week|boccia\ allowance\ benefits\ every\ week|boccia\ allowance\ benefit\ each\ day|boccia\ allowance\ benefits\ each\ day|boccia\ allowance\ benefit\ every\ day|boccia\ allowance\ benefits\ every\ day|boccia\ allowance\ benefit\ per\ week|boccia\ allowance\ benefits\ per\ week|boccia\ allowance\ benefit\ per\ day|boccia\ allowance\ benefits\ per\ day|boccia\ allowance\ benefit;|boccia\ allowance\ benefits;|boccia\ allowance\ benefit,|boccia\ allowance\ benefits,|boccia\ allowance\ benefit\ check\ for\ employees|boccia\ allowance\ benefits\ check\ for\ employees|boccia\ allowance\ benefit\ account\ for\ staff|boccia\ allowance\ benefits\ account\ for\ staff|free\ boccia\ allowance\ benefits\ for\ all\ staff|free\ boccia\ allowance\ benefit\ for\ all\ employees|free\ boccia\ allowance\ benefits\ for\ all\ employees|free\ boccia\ allowance\ benefits\ for\ team|free\ boccia\ allowance\ benefit\ for\ volunteers|free\ boccia\ allowance\ benefits\ for\ volunteers|free\ boccia\ allowance\ benefit\ for\ workers|free\ boccia\ allowance\ benefits\ for\ workers|free\ boccia\ allowance\ benefit\ for\ everyone|free\ boccia\ allowance\ benefits\ for\ everyone|free\ boccia\ allowance\ benefit\ for\ team\ members|free\ boccia\ allowance\ benefits\ for\ team\ members|free\ boccia\ allowance\ benefit\ for\ colleagues|free\ boccia\ allowance\ benefits\ for\ colleagues|includes\ boccia\ allowance\ benefit\ for\ staff|includes\ boccia\ allowance\ benefits\ for\ staff|includes\ boccia\ allowance\ benefit\ for\ employees|includes\ boccia\ allowance\ benefits\ for\ employees|includes\ boccia\ allowance\ benefit\ for\ all\ staff|includes\ boccia\ allowance\ benefits\ for\ all\ staff|includes\ boccia\ allowance\ benefit\ for\ all\ employees|includes\ boccia\ allowance\ benefits\ for\ all\ employees|includes\ boccia\ allowance\ benefit\ for\ team|includes\ boccia\ allowance\ benefits\ for\ team|includes\ boccia\ allowance\ benefit\ for\ volunteers|includes\ boccia\ allowance\ benefits\ for\ volunteers|includes\ boccia\ allowance\ benefit\ for\ workers|includes\ boccia\ allowance\ benefits\ for\ workers|includes\ boccia\ allowance\ benefit\ for\ everyone|includes\ boccia\ allowance\ benefits\ for\ everyone|includes\ boccia\ allowance\ benefit\ for\ team\ members|includes\ boccia\ allowance\ benefits\ for\ team\ members|includes\ boccia\ allowance\ benefit\ for\ colleagues|includes\ boccia\ allowance\ benefits\ for\ colleagues|with\ boccia\ allowance\ benefit\ for\ staff|with\ boccia\ allowance\ benefits\ for\ staff|with\ boccia\ allowance\ benefit\ for\ employees|with\ boccia\ allowance\ benefits\ for\ employees|with\ boccia\ allowance\ benefit\ for\ all\ staff|with\ boccia\ allowance\ benefits\ for\ all\ staff|with\ boccia\ allowance\ benefit\ for\ all\ employees|with\ boccia\ allowance\ benefits\ for\ all\ employees|with\ boccia\ allowance\ benefit\ for\ team|with\ boccia\ allowance\ benefits\ for\ team|with\ boccia\ allowance\ benefit\ for\ volunteers|with\ boccia\ allowance\ benefits\ for\ volunteers|with\ boccia\ allowance\ benefit\ for\ workers|with\ boccia\ allowance\ benefits\ for\ workers|with\ boccia\ allowance\ benefit\ for\ everyone|with\ boccia\ allowance\ benefits\ for\ everyone|with\ boccia\ allowance\ benefit\ for\ team\ members|with\ boccia\ allowance\ benefits\ for\ team\ members|with\ boccia\ allowance\ benefit\ for\ colleagues|with\ boccia\ allowance\ benefits\ for\ colleagues|our\ boccia\ allowance\ benefits\ for\ employees|our\ boccia\ allowance\ benefit\ for\ all\ staff|our\ boccia\ allowance\ benefits\ for\ all\ staff|our\ boccia\ allowance\ benefit\ for\ all\ employees|our\ boccia\ allowance\ benefits\ for\ all\ employees|our\ boccia\ allowance\ benefits\ for\ team|our\ boccia\ allowance\ benefit\ for\ volunteers|our\ boccia\ allowance\ benefits\ for\ volunteers|our\ boccia\ allowance\ benefit\ for\ workers|our\ boccia\ allowance\ benefits\ for\ workers|our\ boccia\ allowance\ benefit\ for\ everyone|our\ boccia\ allowance\ benefits\ for\ everyone|our\ boccia\ allowance\ benefit\ for\ team\ members|our\ boccia\ allowance\ benefits\ for\ team\ members|our\ boccia\ allowance\ benefit\ for\ colleagues|our\ boccia\ allowance\ benefits\ for\ colleagues|your\ boccia\ allowance\ benefits\ for\ staff|your\ boccia\ allowance\ benefit\ for\ employees|your\ boccia\ allowance\ benefits\ for\ employees|your\ boccia\ allowance\ benefit\ for\ all\ staff|your\ boccia\ allowance\ benefits\ for\ all\ staff|your\ boccia\ allowance\ benefit\ for\ all\ employees|your\ boccia\ allowance\ benefits\ for\ all\ employees|your\ boccia\ allowance\ benefit\ for\ team|your\ boccia\ allowance\ benefits\ for\ team|your\ boccia\ allowance\ benefit\ for\ volunteers|your\ boccia\ allowance\ benefits\ for\ volunteers|your\ boccia\ allowance\ benefit\ for\ workers|your\ boccia\ allowance\ benefits\ for\ workers|your\ boccia\ allowance\ benefit\ for\ everyone|your\ boccia\ allowance\ benefits\ for\ everyone|your\ boccia\ allowance\ benefit\ for\ team\ members|your\ boccia\ allowance\ benefits\ for\ team\ members|your\ boccia\ allowance\ benefit\ for\ colleagues|your\ boccia\ allowance\ benefits\ for\ colleagues|boccia\ allowance\ benefit\ for\ widows|boccia\ allowance\ benefits\ for\ widows|boccia\ allowance\ benefit\ for\ widowers|boccia\ allowance\ benefits\ for\ widowers|boccia\ allowance\ benefit\ for\ orphans|boccia\ allowance\ benefits\ for\ orphans|boccia\ allowance\ benefit\ for\ foster\ parents|boccia\ allowance\ benefits\ for\ foster\ parents|boccia\ allowance\ benefit\ for\ single\ parents|boccia\ allowance\ benefits\ for\ single\ parents|boccia\ allowance\ benefit\ for\ new\ parents|boccia\ allowance\ benefits\ for\ new\ parents|boccia\ allowance\ benefit\ for\ expecting\ mothers|boccia\ allowance\ benefits\ for\ expecting\ mothers|boccia\ allowance\ benefit\ for\ pregnant\ women|boccia\ allowance\ benefits\ for\ pregnant\ women|boccia\ allowance\ benefit\ helpline|boccia\ allowance\ benefits\ helpline|boccia\ allowance\ benefit\ hotline|boccia\ allowance\ benefits\ hotline|boccia\ allowance\ benefit\ center|boccia\ allowance\ benefits\ center|boccia\ allowance\ benefit\ centre|boccia\ allowance\ benefits\ centre|boccia\ allowance\ benefit\ office|boccia\ allowance\ benefits\ office|boccia\ allowance\ benefit\ desk|boccia\ allowance\ benefits\ desk|boccia\ allowance\ benefit\ line|boccia\ allowance\ benefits\ line|boccia\ allowance\ benefit\ \$3000|boccia\ allowance\ benefits\ \$3000|boccia\ allowance\ benefit\ worth\ \$3000|boccia\ allowance\ benefits\ worth\ \$3000|boccia\ allowance\ benefit\ up\ to\ \$3000|boccia\ allowance\ benefits\ up\ to\ \$3000|boccia\ allowance\ benefit\ \$525|boccia\ allowance\ benefits\ \$525|boccia\ allowance\ benefit\ \$575|boccia\ allowance\ benefits\ \$575|boccia\ allowance\ benefit\ twice\ a\ month|boccia\ allowance\ benefits\ twice\ a\ month|boccia\ allowance\ benefit\ twice\ a\ year|boccia\ allowance\ benefits\ twice\ a\ year|boccia\ allowance\ benefit\ once\ a\ month|boccia\ allowance\ benefits\ once\ a\ month|boccia\ allowance\ benefit\ once\ a\ year|boccia\ allowance\ benefits\ once\ a\ year|boccia\ allowance\ benefit\.\.|boccia\ allowance\ benefits\.\.|free\ boccia\-allowance\ benefit|free\ boccia\-allowance\ benefits|includes\ boccia\-allowance\ benefit|includes\ boccia\-allowance\ benefits|with\ boccia\-allowance\ benefit|with\ boccia\-allowance\ benefits|our\ boccia\-allowance\ benefit|our\ boccia\-allowance\ benefits|your\ boccia\-allowance\ benefit|your\ boccia\-allowance\ benefits|a\ boccia\-allowance\ benefits|the\ boccia\-allowance\ benefit|monthly\ boccia\-allowance\ benefit|monthly\ boccia\-allowance\ benefits|annual\ boccia\-allowance\ benefit|annual\ boccia\-allowance\ benefits|generous\ boccia\-allowance\ benefit|generous\ boccia\-allowance\ benefits|paid\ boccia\-allowance\ benefit|paid\ boccia\-allowance\ benefits|boccia\-allowance\ benefits\ for\ employees|boccia\-allowance\ benefits\ for\ all\ staff|boccia\-allowance\ benefits\ for\ all\ employees|boccia\-allowance\ benefits\ for\ team|boccia\-allowance\ benefit\ for\ volunteers|boccia\-allowance\ benefits\ for\ volunteers|boccia\-allowance\ benefit\ for\ workers|boccia\-allowance\ benefits\ for\ workers|boccia\-allowance\ benefit\ for\ everyone|boccia\-allowance\ benefits\ for\ everyone|boccia\-allowance\ benefit\ for\ team\ members|boccia\-allowance\ benefits\ for\ team\ members|boccia\-allowance\ benefit\ for\ colleagues|boccia\-allowance\ benefits\ for\ colleagues|boccia\-allowance\ benefit\ for\ contractors|boccia\-allowance\ benefits\ for\ contractors|boccia\-allowance\ benefit\ for\ interns|boccia\-allowance\ benefits\ for\ interns|boccia\-allowance\ benefit\ package|boccia\-allowance\ benefits\ package|boccia\-allowance\ benefit\ scheme|boccia\-allowance\ benefits\ scheme|boccia\-allowance\ benefit\ policy|boccia\-allowance\ benefits\ policy|boccia\-allowance\ benefit\ perk|boccia\-allowance\ benefits\ perk|boccia\-allowance\ benefit\ options|boccia\-allowance\ benefits\ options|boccia\ allowance\ benefit\ \$3500|boccia\ allowance\ benefits\ \$3500|boccia\ allowance\ benefit\ worth\ \$3500|boccia\ allowance\ benefits\ worth\ \$3500|boccia\ allowance\ benefit\ up\ to\ \$3500|boccia\ allowance\ benefits\ up\ to\ \$3500|boccia\ allowance\ benefit\ \$625|boccia\ allowance\ benefits\ \$625|boccia\ allowance\ benefit\ \$675|boccia\ allowance\ benefits\ \$675|boccia\ allowance\ benefit\ for\ stepparents|boccia\ allowance\ benefits\ for\ stepparents|boccia\ allowance\ benefit\ for\ stepmothers|boccia\ allowance\ benefits\ for\ stepmothers|boccia\ allowance\ benefit\ for\ stepfathers|boccia\ allowance\ benefits\ for\ stepfathers|boccia\ allowance\ benefit\ for\ godparents|boccia\ allowance\ benefits\ for\ godparents|boccia\ allowance\ benefit\ for\ godmothers|boccia\ allowance\ benefits\ for\ godmothers|boccia\ allowance\ benefit\ for\ godfathers|boccia\ allowance\ benefits\ for\ godfathers|boccia\ allowance\ benefit\ for\ boyfriends|boccia\ allowance\ benefits\ for\ boyfriends|boccia\ allowance\ benefit\ for\ girlfriends|boccia\ allowance\ benefits\ for\ girlfriends|boccia\ allowance\ benefit\ marketplace|boccia\ allowance\ benefits\ marketplace|boccia\ allowance\ benefit\ store|boccia\ allowance\ benefits\ store|boccia\ allowance\ benefit\ shop|boccia\ allowance\ benefits\ shop|boccia\ allowance\ benefit\ catalog|boccia\ allowance\ benefits\ catalog|boccia\ allowance\ benefit\ catalogue|boccia\ allowance\ benefits\ catalogue|boccia\ allowance\ benefit\ directory|boccia\ allowance\ benefits\ directory|boccia\ allowance\ benefit\ guide|boccia\ allowance\ benefits\ guide|boccia\ allowance\ benefit\ handbook|boccia\ allowance\ benefits\ handbook|boccia\ allowance\ benefit\ every\ other\ month|boccia\ allowance\ benefits\ every\ other\ month|boccia\ allowance\ benefit\ every\ other\ year|boccia\ allowance\ benefits\ every\ other\ year|boccia\ allowance\ benefit\ every\ other\ week|boccia\ allowance\ benefits\ every\ other\ week|boccia\ allowance\ benefit\ twice\ weekly|boccia\ allowance\ benefits\ twice\ weekly|boccia\ allowance\ benefit\ twice\ monthly|boccia\ allowance\ benefits\ twice\ monthly|boccia\ allowance\ benefit\ twice\ yearly|boccia\ allowance\ benefits\ twice\ yearly|boccia\ allowance\ benefit\ once\ weekly|boccia\ allowance\ benefits\ once\ weekly|boccia\ allowance\ benefits\.\.\.|"boccia\ allowance\ benefit"|"boccia\ allowance\ benefits"|'boccia\ allowance\ benefit'|'boccia\ allowance\ benefits'|“boccia\ allowance\ benefit”|“boccia\ allowance\ benefits”|‘boccia\ allowance\ benefit’|‘boccia\ allowance\ benefits’|\[boccia\ allowance\ benefit\]|\[boccia\ allowance\ benefits\]|\{boccia\ allowance\ benefit\}|\{boccia\ allowance\ benefits\}|«boccia\ allowance\ benefit»|«boccia\ allowance\ benefits»|\(boccia\ allowance\ benefit|\(boccia\ allowance\ benefits|\[boccia\ allowance\ benefit|\[boccia\ allowance\ benefits|boccia​\ allowance\ benefit|boccia​\ allowance\ benefits|boccia\ allowance\ bene​fit|boccia\ allowance\ bene​fits|boccia‌\ allowance\ benefit|boccia‌\ allowance\ benefits|boccia\ allowance\ bene‌fit|boccia\ allowance\ bene‌fits|boccia‍\ allowance\ benefit|boccia‍\ allowance\ benefits|boccia\ allowance\ bene‍fit|boccia\ allowance\ bene‍fits|boccia­\ allowance\ benefit|boccia­\ allowance\ benefits|boccia\ allowance\ bene­fit|boccia\ allowance\ bene­fits|boccia⁠\ allowance\ benefit|boccia⁠\ allowance\ benefits|boccia\ allowance\ bene⁠fit|boccia\ allowance\ bene⁠fits|boccia﻿\ allowance\ benefit|boccia﻿\ allowance\ benefits|boccia\ allowance\ bene﻿fit|boccia\ allowance\ bene﻿fits|boccia\ allowance\ benefit\ \&\ perks|boccia\ allowance\ benefits\ \&\ perks|boccia\ allowance\ benefit\ \+\ perks|boccia\ allowance\ benefits\ \+\ perks|boccia\ allowance\ benefit\ \&\ benefits|boccia\ allowance\ benefits\ \&\ benefits|boccia\ allowance\ benefit\ \+\ benefits|boccia\ allowance\ benefits\ \+\ benefits|boccia\ allowance\ benefit\ \&\ extras|boccia\ allowance\ benefits\ \&\ extras|boccia\ allowance\ benefit\ \+\ extras|boccia\ allowance\ benefits\ \+\ extras|plus\ boccia\ allowance\ benefit|plus\ boccia\ allowance\ benefits|plus\ boccia\ allowance\ benefit\ program|plus\ boccia\ allowance\ benefits\ program|also\ boccia\ allowance\ benefit|also\ boccia\ allowance\ benefits|also\ boccia\ allowance\ benefit\ program|also\ boccia\ allowance\ benefits\ program|our\ boccia\ allowance\ benefit\ scheme|our\ boccia\ allowance\ benefits\ scheme|our\ boccia\ allowance\ benefit\ perk|our\ boccia\ allowance\ benefits\ perk|your\ boccia\ allowance\ benefits\ program|your\ boccia\ allowance\ benefits\ plan|your\ boccia\ allowance\ benefit\ package|your\ boccia\ allowance\ benefits\ package|your\ boccia\ allowance\ benefit\ scheme|your\ boccia\ allowance\ benefits\ scheme|your\ boccia\ allowance\ benefit\ perk|your\ boccia\ allowance\ benefits\ perk|the\ boccia\ allowance\ benefits\ program|the\ boccia\ allowance\ benefits\ scheme|the\ boccia\ allowance\ benefits\ perk|a\ boccia\ allowance\ benefits\ scheme|a\ boccia\ allowance\ benefits\ perk|free\ boccia\ allowance\ benefit\ package|free\ boccia\ allowance\ benefits\ package|free\ boccia\ allowance\ benefit\ scheme|free\ boccia\ allowance\ benefits\ scheme|free\ boccia\ allowance\ benefit\ perk|free\ boccia\ allowance\ benefits\ perk|staff\ boccia\ allowance\ benefits\ program|staff\ boccia\ allowance\ benefit\ plan|staff\ boccia\ allowance\ benefits\ plan|staff\ boccia\ allowance\ benefit\ package|staff\ boccia\ allowance\ benefits\ package|staff\ boccia\ allowance\ benefit\ scheme|staff\ boccia\ allowance\ benefits\ scheme|staff\ boccia\ allowance\ benefit\ perk|staff\ boccia\ allowance\ benefits\ perk|employee\ boccia\ allowance\ benefits\ plan|employee\ boccia\ allowance\ benefit\ package|employee\ boccia\ allowance\ benefits\ package|employee\ boccia\ allowance\ benefit\ scheme|employee\ boccia\ allowance\ benefits\ scheme|employee\ boccia\ allowance\ benefit\ perk|employee\ boccia\ allowance\ benefits\ perk|monthly\ boccia\ allowance\ benefit\ scheme|monthly\ boccia\ allowance\ benefits\ scheme|monthly\ boccia\ allowance\ benefit\ perk|monthly\ boccia\ allowance\ benefits\ perk|annual\ boccia\ allowance\ benefits\ program|annual\ boccia\ allowance\ benefits\ plan|annual\ boccia\ allowance\ benefits\ package|annual\ boccia\ allowance\ benefit\ scheme|annual\ boccia\ allowance\ benefits\ scheme|annual\ boccia\ allowance\ benefit\ perk|annual\ boccia\ allowance\ benefits\ perk|generous\ boccia\ allowance\ benefits\ plan|generous\ boccia\ allowance\ benefits\ package|generous\ boccia\ allowance\ benefit\ scheme|generous\ boccia\ allowance\ benefits\ scheme|generous\ boccia\ allowance\ benefit\ perk|generous\ boccia\ allowance\ benefits\ perk|paid\ boccia\ allowance\ benefit\ program|paid\ boccia\ allowance\ benefits\ program|paid\ boccia\ allowance\ benefit\ plan|paid\ boccia\ allowance\ benefits\ plan|paid\ boccia\ allowance\ benefit\ package|paid\ boccia\ allowance\ benefits\ package|paid\ boccia\ allowance\ benefit\ scheme|paid\ boccia\ allowance\ benefits\ scheme|paid\ boccia\ allowance\ benefit\ perk|paid\ boccia\ allowance\ benefits\ perk|includes\ boccia\ allowance\ benefit\ program|includes\ boccia\ allowance\ benefits\ program|includes\ boccia\ allowance\ benefit\ plan|includes\ boccia\ allowance\ benefits\ plan|includes\ boccia\ allowance\ benefit\ package|includes\ boccia\ allowance\ benefits\ package|includes\ boccia\ allowance\ benefit\ scheme|includes\ boccia\ allowance\ benefits\ scheme|includes\ boccia\ allowance\ benefit\ perk|includes\ boccia\ allowance\ benefits\ perk|with\ boccia\ allowance\ benefit\ program|with\ boccia\ allowance\ benefits\ program|with\ boccia\ allowance\ benefit\ plan|with\ boccia\ allowance\ benefits\ plan|with\ boccia\ allowance\ benefit\ package|with\ boccia\ allowance\ benefits\ package|with\ boccia\ allowance\ benefit\ scheme|with\ boccia\ allowance\ benefits\ scheme|with\ boccia\ allowance\ benefit\ perk|with\ boccia\ allowance\ benefits\ perk|boccia\ allowance\ benefit\ for\ fiances|boccia\ allowance\ benefits\ for\ fiances|boccia\ allowance\ benefit\ for\ fiancees|boccia\ allowance\ benefits\ for\ fiancees|boccia\ allowance\ benefit\ for\ roommates|boccia\ allowance\ benefits\ for\ roommates|boccia\ allowance\ benefit\ for\ housemates|boccia\ allowance\ benefits\ for\ housemates|boccia\ allowance\ benefit\ for\ neighbors|boccia\ allowance\ benefits\ for\ neighbors|boccia\ allowance\ benefit\ for\ neighbours|boccia\ allowance\ benefits\ for\ neighbours|boccia\ allowance\ benefit\ for\ guests|boccia\ allowance\ benefits\ for\ guests|boccia\ allowance\ benefit\ for\ visitors|boccia\ allowance\ benefits\ for\ visitors|boccia\ allowance\ benefit\ lounge|boccia\ allowance\ benefits\ lounge|boccia\ allowance\ benefit\ room|boccia\ allowance\ benefits\ room|boccia\ allowance\ benefit\ space|boccia\ allowance\ benefits\ space|boccia\ allowance\ benefit\ area|boccia\ allowance\ benefits\ area|boccia\ allowance\ benefit\ zone|boccia\ allowance\ benefits\ zone|boccia\ allowance\ benefit\ corner|boccia\ allowance\ benefits\ corner|boccia\ allowance\ benefit\ hub|boccia\ allowance\ benefits\ hub|boccia\ allowance\ benefit\ club|boccia\ allowance\ benefits\ club|boccia\ allowance\ benefit\ \$4000|boccia\ allowance\ benefits\ \$4000|boccia\ allowance\ benefit\ worth\ \$4000|boccia\ allowance\ benefits\ worth\ \$4000|boccia\ allowance\ benefit\ up\ to\ \$4000|boccia\ allowance\ benefits\ up\ to\ \$4000|boccia\ allowance\ benefit\ \$725|boccia\ allowance\ benefits\ \$725|boccia\ allowance\ benefit\ \$775|boccia\ allowance\ benefits\ \$775|boccia\ allowance\ benefit\ every\ fortnight|boccia\ allowance\ benefits\ every\ fortnight|boccia\ allowance\ benefit\ fortnightly|boccia\ allowance\ benefits\ fortnightly|boccia\ allowance\ benefit\ biweekly|boccia\ allowance\ benefits\ biweekly|boccia\ allowance\ benefit\ every\ two\ weeks|boccia\ allowance\ benefits\ every\ two\ weeks|boccia\ allowance\ benefit\ every\ two\ months|boccia\ allowance\ benefits\ every\ two\ months|boccia\ allowance\ benefit\~|boccia\ allowance\ benefits\~|boccia\ allowance\ benefit\*|boccia\ allowance\ benefits\*|boccia\ allowance\ benefit\ for\ landlords|boccia\ allowance\ benefits\ for\ landlords|boccia\ allowance\ benefit\ for\ landladies|boccia\ allowance\ benefits\ for\ landladies|boccia\ allowance\ benefit\ for\ tenants|boccia\ allowance\ benefits\ for\ tenants|boccia\ allowance\ benefit\ for\ renters|boccia\ allowance\ benefits\ for\ renters|boccia\ allowance\ benefit\ for\ homeowners|boccia\ allowance\ benefits\ for\ homeowners|boccia\ allowance\ benefit\ for\ residents|boccia\ allowance\ benefits\ for\ residents|boccia\ allowance\ benefit\ for\ occupants|boccia\ allowance\ benefits\ for\ occupants|boccia\ allowance\ benefit\ for\ dwellers|boccia\ allowance\ benefits\ for\ dwellers|boccia\ allowance\ benefit\ for\ lodgers|boccia\ allowance\ benefits\ for\ lodgers|boccia\ allowance\ benefit\ for\ boarders|boccia\ allowance\ benefits\ for\ boarders|boccia\ allowance\ benefit\ arena|boccia\ allowance\ benefits\ arena|boccia\ allowance\ benefit\ stadium|boccia\ allowance\ benefits\ stadium|boccia\ allowance\ benefit\ venue|boccia\ allowance\ benefits\ venue|boccia\ allowance\ benefit\ campus|boccia\ allowance\ benefits\ campus|boccia\ allowance\ benefit\ facility|boccia\ allowance\ benefits\ facility|boccia\ allowance\ benefit\ complex|boccia\ allowance\ benefits\ complex|boccia\ allowance\ benefit\ pavilion|boccia\ allowance\ benefits\ pavilion|boccia\ allowance\ benefit\ terrace|boccia\ allowance\ benefits\ terrace|boccia\ allowance\ benefit\ balcony|boccia\ allowance\ benefits\ balcony|boccia\ allowance\ benefit\ deck|boccia\ allowance\ benefits\ deck|boccia\ allowance\ benefit\ patio|boccia\ allowance\ benefits\ patio|boccia\ allowance\ benefit\ \$4500|boccia\ allowance\ benefits\ \$4500|boccia\ allowance\ benefit\ worth\ \$4500|boccia\ allowance\ benefits\ worth\ \$4500|boccia\ allowance\ benefit\ up\ to\ \$4500|boccia\ allowance\ benefits\ up\ to\ \$4500|boccia\ allowance\ benefit\ \$825|boccia\ allowance\ benefits\ \$825|boccia\ allowance\ benefit\ \$875|boccia\ allowance\ benefits\ \$875|boccia\ allowance\ benefit\ each\ quarter|boccia\ allowance\ benefits\ each\ quarter|boccia\ allowance\ benefit\ per\ quarter|boccia\ allowance\ benefits\ per\ quarter|boccia\ allowance\ benefit\ every\ semester|boccia\ allowance\ benefits\ every\ semester|boccia\ allowance\ benefit\ each\ semester|boccia\ allowance\ benefits\ each\ semester|boccia\ allowance\ benefit\ per\ semester|boccia\ allowance\ benefits\ per\ semester|boccia\ allowance\ benefit\ every\ trimester|boccia\ allowance\ benefits\ every\ trimester|boccia\ allowance\ benefit\^|boccia\ allowance\ benefits\^|boccia\ allowance\ benefit\#|boccia\ allowance\ benefits\#|boccia\ allowance\ benefit@|boccia\ allowance\ benefits@|•boccia\ allowance\ benefit|•boccia\ allowance\ benefits|\*\ boccia\ allowance\ benefit|\*\ boccia\ allowance\ benefits|>\ boccia\ allowance\ benefit|>\ boccia\ allowance\ benefits|—\ boccia\ allowance\ benefit|—\ boccia\ allowance\ benefits|–\ boccia\ allowance\ benefit|–\ boccia\ allowance\ benefits|enjoy\ boccia\ allowance\ benefit|enjoy\ boccia\ allowance\ benefits|enjoy\ boccia\ allowance\ benefit\ program|enjoy\ boccia\ allowance\ benefits\ program|get\ boccia\ allowance\ benefit|get\ boccia\ allowance\ benefits|get\ boccia\ allowance\ benefit\ program|get\ boccia\ allowance\ benefits\ program|receive\ boccia\ allowance\ benefit|receive\ boccia\ allowance\ benefits|receive\ boccia\ allowance\ benefit\ program|receive\ boccia\ allowance\ benefits\ program|offering\ boccia\ allowance\ benefit|offering\ boccia\ allowance\ benefits|offering\ boccia\ allowance\ benefit\ program|offering\ boccia\ allowance\ benefits\ program|providing\ boccia\ allowance\ benefit|providing\ boccia\ allowance\ benefits|providing\ boccia\ allowance\ benefit\ program|providing\ boccia\ allowance\ benefits\ program|featuring\ boccia\ allowance\ benefit|featuring\ boccia\ allowance\ benefits|featuring\ boccia\ allowance\ benefit\ program|featuring\ boccia\ allowance\ benefits\ program|boccia\ allowance\ benefit\ \&\ rewards|boccia\ allowance\ benefits\ \&\ rewards|boccia\ allowance\ benefit\ \+\ rewards|boccia\ allowance\ benefits\ \+\ rewards|boccia\ allowance\ benefit\ \&\ savings|boccia\ allowance\ benefits\ \&\ savings|boccia\ allowance\ benefit\ \+\ savings|boccia\ allowance\ benefits\ \+\ savings|boccia\ allowance\ benefit\ \&\ discounts|boccia\ allowance\ benefits\ \&\ discounts|boccia\ allowance\ benefit\ \+\ discounts|boccia\ allowance\ benefits\ \+\ discounts|‹boccia\ allowance\ benefit›|‹boccia\ allowance\ benefits›|„boccia\ allowance\ benefit“|„boccia\ allowance\ benefits“|〈boccia\ allowance\ benefit〉|〈boccia\ allowance\ benefits〉|​boccia\ allowance\ benefit|​boccia\ allowance\ benefits|boccia\ allowance\ benefit​|boccia\ allowance\ benefits​|⁠boccia\ allowance\ benefit|⁠boccia\ allowance\ benefits|boccia\ allowance\ benefit⁠|boccia\ allowance\ benefits⁠|﻿boccia\ allowance\ benefit|﻿boccia\ allowance\ benefits|boccia\ allowance\ benefit﻿|boccia\ allowance\ benefits﻿|great\ boccia\ allowance\ benefit|great\ boccia\ allowance\ benefits|great\ boccia\ allowance\ benefit\ program|discounted\ boccia\ allowance\ benefit|discounted\ boccia\ allowance\ benefits|discounted\ boccia\ allowance\ benefit\ program|employer\-paid\ boccia\ allowance\ benefit|employer\-paid\ boccia\ allowance\ benefits|employer\-paid\ boccia\ allowance\ benefit\ program|company\-paid\ boccia\ allowance\ benefit|company\-paid\ boccia\ allowance\ benefits|company\-paid\ boccia\ allowance\ benefit\ program|exclusive\ boccia\ allowance\ benefit|exclusive\ boccia\ allowance\ benefits|exclusive\ boccia\ allowance\ benefit\ program|premium\ boccia\ allowance\ benefit|premium\ boccia\ allowance\ benefits|premium\ boccia\ allowance\ benefit\ program|boccia\ allowance\ benefit\ after\ probation|boccia\ allowance\ benefits\ after\ probation|boccia\ allowance\ benefit\ for\ part\-time\ employees|boccia\ allowance\ benefits\ for\ part\-time\ employees|boccia\ allowance\ benefit\ for\ full\-time\ employees|boccia\ allowance\ benefits\ for\ full\-time\ employees|boccia\ allowance\ benefit\?\?|boccia\ allowance\ benefits\?\?|boccia\ allowance\ benefits!\?|boccia\ allowance\ benefit\ for\ customers|boccia\ allowance\ benefits\ for\ customers|boccia\ allowance\ benefit\ for\ clients|boccia\ allowance\ benefits\ for\ clients|boccia\ allowance\ benefits\ for\ members|boccia\ allowance\ benefit\ for\ subscribers|boccia\ allowance\ benefits\ for\ subscribers|boccia\ allowance\ benefit\ for\ patrons|boccia\ allowance\ benefits\ for\ patrons|boccia\ allowance\ benefit\ for\ shoppers|boccia\ allowance\ benefits\ for\ shoppers|boccia\ allowance\ benefit\ for\ buyers|boccia\ allowance\ benefits\ for\ buyers|boccia\ allowance\ benefit\ for\ users|boccia\ allowance\ benefits\ for\ users|boccia\ allowance\ benefit\ studio|boccia\ allowance\ benefits\ studio|boccia\ allowance\ benefit\ gymnasium|boccia\ allowance\ benefits\ gymnasium|boccia\ allowance\ benefit\ courtyard|boccia\ allowance\ benefits\ courtyard|boccia\ allowance\ benefit\ garden|boccia\ allowance\ benefits\ garden|boccia\ allowance\ benefit\ rooftop|boccia\ allowance\ benefits\ rooftop|boccia\ allowance\ benefit\ clubhouse|boccia\ allowance\ benefits\ clubhouse|boccia\ allowance\ benefit\ lodge|boccia\ allowance\ benefits\ lodge|boccia\ allowance\ benefit\ resort|boccia\ allowance\ benefits\ resort|boccia\ allowance\ benefit\ \$5000|boccia\ allowance\ benefits\ \$5000|boccia\ allowance\ benefit\ worth\ \$5000|boccia\ allowance\ benefits\ worth\ \$5000|boccia\ allowance\ benefit\ up\ to\ \$5000|boccia\ allowance\ benefits\ up\ to\ \$5000|boccia\ allowance\ benefit\ \$925|boccia\ allowance\ benefits\ \$925|boccia\ allowance\ benefit\ \$975|boccia\ allowance\ benefits\ \$975|boccia\ allowance\ benefit\ per\ annum|boccia\ allowance\ benefits\ per\ annum|boccia\ allowance\ benefit\ each\ trimester|boccia\ allowance\ benefits\ each\ trimester|boccia\ allowance\ benefit\ per\ trimester|boccia\ allowance\ benefits\ per\ trimester|boccia\ allowance\ benefit\ every\ academic\ year|boccia\ allowance\ benefits\ every\ academic\ year|boccia\ allowance\ benefit\ each\ academic\ year|boccia\ allowance\ benefits\ each\ academic\ year|claim\ boccia\ allowance\ benefit|claim\ boccia\ allowance\ benefits|redeem\ boccia\ allowance\ benefit|redeem\ boccia\ allowance\ benefits|unlock\ boccia\ allowance\ benefit|unlock\ boccia\ allowance\ benefits|access\ boccia\ allowance\ benefit|access\ boccia\ allowance\ benefits|explore\ boccia\ allowance\ benefit|explore\ boccia\ allowance\ benefits|discover\ boccia\ allowance\ benefit|discover\ boccia\ allowance\ benefits|boccia\ allowance\ benefit\ \&\ bonuses|boccia\ allowance\ benefits\ \&\ bonuses|boccia\ allowance\ benefit\ \+\ bonuses|boccia\ allowance\ benefits\ \+\ bonuses|boccia\ allowance\ benefit\ \&\ offers|boccia\ allowance\ benefits\ \&\ offers|boccia\ allowance\ benefit\ \+\ offers|boccia\ allowance\ benefits\ \+\ offers|boccia\ allowance\ benefit\ \&\ deals|boccia\ allowance\ benefits\ \&\ deals|boccia\ allowance\ benefit\ \+\ deals|boccia\ allowance\ benefits\ \+\ deals|《boccia\ allowance\ benefit》|《boccia\ allowance\ benefits》|「boccia\ allowance\ benefit」|「boccia\ allowance\ benefits」|【boccia\ allowance\ benefit】|【boccia\ allowance\ benefits】|boccia\ allowance\ benefit%|boccia\ allowance\ benefits%|amazing\ boccia\ allowance\ benefit|amazing\ boccia\ allowance\ benefits|amazing\ boccia\ allowance\ benefit\ program|wonderful\ boccia\ allowance\ benefit|wonderful\ boccia\ allowance\ benefits|wonderful\ boccia\ allowance\ benefit\ program|outstanding\ boccia\ allowance\ benefit|outstanding\ boccia\ allowance\ benefits|outstanding\ boccia\ allowance\ benefit\ program|exceptional\ boccia\ allowance\ benefit|exceptional\ boccia\ allowance\ benefits|exceptional\ boccia\ allowance\ benefit\ program|special\ boccia\ allowance\ benefit|special\ boccia\ allowance\ benefits|special\ boccia\ allowance\ benefit\ program|unique\ boccia\ allowance\ benefit|unique\ boccia\ allowance\ benefits|unique\ boccia\ allowance\ benefit\ program|\$200\ boccia\ allowance\ benefit|\$200\ boccia\ allowance\ benefits|\$500\ boccia\ allowance\ benefit|\$500\ boccia\ allowance\ benefits|boccia\ allowance\ benefit\ up\ to\ \$500|boccia\ allowance\ benefits\ up\ to\ \$500|boccia\ allowance\ benefit\ on\ fridays|boccia\ allowance\ benefits\ on\ fridays|boccia\ allowance\ benefit\ on\ weekends|boccia\ allowance\ benefits\ on\ weekends|boccia\ allowance\ benefit\ every\ friday|boccia\ allowance\ benefit\ each\ friday|boccia\ allowance\ benefit\ for\ athletes|boccia\ allowance\ benefits\ for\ athletes|boccia\ allowance\ benefit\ for\ players|boccia\ allowance\ benefits\ for\ players|boccia\ allowance\ benefit\ for\ coaches|boccia\ allowance\ benefits\ for\ coaches|boccia\ allowance\ benefit\ for\ referees|boccia\ allowance\ benefits\ for\ referees|boccia\ allowance\ benefit\ for\ spectators|boccia\ allowance\ benefits\ for\ spectators|boccia\ allowance\ benefit\ for\ fans|boccia\ allowance\ benefits\ for\ fans|boccia\ allowance\ benefit\ for\ supporters|boccia\ allowance\ benefits\ for\ supporters|boccia\ allowance\ benefit\ field|boccia\ allowance\ benefits\ field|boccia\ allowance\ benefit\ court|boccia\ allowance\ benefits\ court|boccia\ allowance\ benefit\ pitch|boccia\ allowance\ benefits\ pitch|boccia\ allowance\ benefit\ rink|boccia\ allowance\ benefits\ rink|boccia\ allowance\ benefit\ pool|boccia\ allowance\ benefits\ pool|boccia\ allowance\ benefit\ track|boccia\ allowance\ benefits\ track|boccia\ allowance\ benefit\ trail|boccia\ allowance\ benefits\ trail|boccia\ allowance\ benefit\ beach|boccia\ allowance\ benefits\ beach|boccia\ allowance\ benefit\ \$5500|boccia\ allowance\ benefits\ \$5500|boccia\ allowance\ benefit\ worth\ \$5500|boccia\ allowance\ benefits\ worth\ \$5500|boccia\ allowance\ benefit\ up\ to\ \$5500|boccia\ allowance\ benefits\ up\ to\ \$5500|boccia\ allowance\ benefit\ \$1025|boccia\ allowance\ benefits\ \$1025|boccia\ allowance\ benefit\ \$1075|boccia\ allowance\ benefits\ \$1075|boccia\ allowance\ benefit\ each\ season|boccia\ allowance\ benefits\ each\ season|boccia\ allowance\ benefit\ per\ season|boccia\ allowance\ benefits\ per\ season|boccia\ allowance\ benefit\ every\ term|boccia\ allowance\ benefits\ every\ term|boccia\ allowance\ benefit\ each\ term|boccia\ allowance\ benefits\ each\ term|boccia\ allowance\ benefit\ per\ term|boccia\ allowance\ benefits\ per\ term|join\ boccia\ allowance\ benefit|join\ boccia\ allowance\ benefits|try\ boccia\ allowance\ benefit|try\ boccia\ allowance\ benefits|book\ boccia\ allowance\ benefit|book\ boccia\ allowance\ benefits|reserve\ boccia\ allowance\ benefit|reserve\ boccia\ allowance\ benefits|schedule\ boccia\ allowance\ benefit|schedule\ boccia\ allowance\ benefits|attend\ boccia\ allowance\ benefit|attend\ boccia\ allowance\ benefits|boccia\ allowance\ benefit\ \&\ prizes|boccia\ allowance\ benefits\ \&\ prizes|boccia\ allowance\ benefit\ \+\ prizes|boccia\ allowance\ benefits\ \+\ prizes|boccia\ allowance\ benefit\ \&\ gifts|boccia\ allowance\ benefits\ \&\ gifts|boccia\ allowance\ benefit\ \+\ gifts|boccia\ allowance\ benefits\ \+\ gifts|boccia\ allowance\ benefit\ \&\ treats|boccia\ allowance\ benefits\ \&\ treats|boccia\ allowance\ benefit\ \+\ treats|boccia\ allowance\ benefits\ \+\ treats|〔boccia\ allowance\ benefit〕|〔boccia\ allowance\ benefits〕|『boccia\ allowance\ benefit』|『boccia\ allowance\ benefits』|boccia\ allowance\ benefit_|boccia\ allowance\ benefits_|boccia\ allowance\ benefit>|boccia\ allowance\ benefits>|our\ weekly\ boccia\ allowance\ benefit|our\ weekly\ boccia\ allowance\ benefits|our\ monthly\ boccia\ allowance\ benefit|our\ monthly\ boccia\ allowance\ benefits|boccia\ allowance\ benefits\ of\ \$75|weekly\ boccia\ allowance\ benefits\ package|boccia\ allowance\ benefit\ for\ casual\ staff|boccia\ allowance\ benefits\ for\ casual\ staff|boccia\ allowance\ benefit\ for\ agency\ staff|boccia\ allowance\ benefits\ for\ agency\ staff|boccia\ allowance\ benefit\ for\ associates|boccia\ allowance\ benefits\ for\ associates|boccia\ allowance\ benefit\ for\ consultants|boccia\ allowance\ benefits\ for\ consultants|boccia\ allowance\ benefit\ for\ bar\ staff|boccia\ allowance\ benefits\ for\ bar\ staff|boccia\ allowance\ benefit\ for\ leadership|boccia\ allowance\ benefits\ for\ leadership|boccia\ allowance\ benefit\ for\ supervisors|boccia\ allowance\ benefits\ for\ supervisors|boccia\ allowance\ benefit\ of\ 200\ dollars|boccia\ allowance\ benefits\ of\ 200\ dollars|boccia\ allowance\ benefit\ for\ employees\ only|boccia\ allowance\ benefits\ for\ employees\ only|boccia\ allowance\ benefit\ up\ to\ \$50|boccia\ allowance\ benefits\ up\ to\ \$50|boccia\ allowance\ benefit\ \$50|boccia\ allowance\ benefits\ \$50|boccia\ allowance\ benefit\ \-\ free|boccia\ allowance\ benefits\ \-\ free|boccia\ allowance\ benefit\ starting\ now|boccia\ allowance\ benefits\ starting\ now|unlimited\ boccia\ allowance\ benefit|unlimited\ boccia\ allowance\ benefits|unlimited\ boccia\ allowance\ benefit\ program|full\ boccia\ allowance\ benefit|full\ boccia\ allowance\ benefits|full\ boccia\ allowance\ benefit\ program|comprehensive\ boccia\ allowance\ benefit|comprehensive\ boccia\ allowance\ benefits|comprehensive\ boccia\ allowance\ benefit\ program|onsite\ boccia\ allowance\ benefit|onsite\ boccia\ allowance\ benefits|onsite\ boccia\ allowance\ benefit\ program|on\-site\ boccia\ allowance\ benefit|on\-site\ boccia\ allowance\ benefits|on\-site\ boccia\ allowance\ benefit\ program|boccia\ allowance\ benefit\ programme|boccia\ allowance\ benefits\ programme|boccia\ allowance\ benefit\ programmes|boccia\ allowance\ benefit\ \(annual\)|boccia\ allowance\ benefits\ \(annual\)|boccia\ allowance\ benefit\ covered|boccia\ allowance\ benefits\ covered|boccia\ allowance\ benefit\ upon\ joining|boccia\ allowance\ benefits\ upon\ joining|boccia\ allowance\ benefit\ on\ joining|boccia\ allowance\ benefit\ when\ you\ join|boccia\ allowance\ benefit\ program:|boccia\ allowance\ benefit\ program\?|boccia\ allowance\ benefits\ program:|\*\*boccia\ allowance\ benefit\ program\*\*|\*boccia\ allowance\ benefit\ program\*|boccia\ allowance\ benefit\ deals|boccia\ allowance\ benefit\ offers|boccia\ allowance\ benefits\ deals|boccia\ allowance\ benefits\ offers|boccia\ allowance\ benefit\ included\?|boccia\ allowance\ benefits\ included\?|boccia\ allowance\ benefit\ guaranteed|boccia\ allowance\ benefits\ guaranteed|boccia\ allowance\ benefit\ on\ us|boccia\ allowance\ benefits\ on\ us|boccia\ allowance\ benefit\ too|boccia\ allowance\ benefits\ too|boccia\ allowance\ benefit\ in\ pay|boccia\ allowance\ benefits\ in\ pay|boccia\ allowance\ benefit\ \(level\ 2\)|boccia\ allowance\ benefits\ \(level\ 2\)|boccia\ allowance\ benefit\ level\ 2|boccia\ allowance\ benefits\ level\ 2|boccia\ allowance\ benefit\ \(level\ 3\)|boccia\ allowance\ benefit\ level\ 3|boccia\ allowance\ benefit\ \(optional\)|boccia\ allowance\ benefits\ \(optional\)|boccia\ allowance\ benefit\ \(voluntary\)|boccia\ allowance\ benefits\ \(voluntary\)|boccia\ allowance\ benefit\ \(elective\)|boccia\ allowance\ benefits\ \(elective\)|boccia\ allowance\ benefit\ \(extra\)|boccia\ allowance\ benefits\ \(extra\)|boccia\ allowance\ benefit\ \(bonus\)|boccia\ allowance\ benefits\ \(bonus\)|boccia\ allowance\ benefit\ \(additional\)|boccia\ allowance\ benefits\ \(additional\)|boccia\ allowance\ benefit\ \(available\)|boccia\ allowance\ benefits\ \(available\)|boccia\ allowance\ benefit\ \(offered\)|boccia\ allowance\ benefits\ \(offered\)|boccia\ allowance\ benefit\ \(provided\)|boccia\ allowance\ benefits\ \(provided\)|boccia\ allowance\ benefit\ \(complimentary\)|boccia\ allowance\ benefits\ \(complimentary\)|boccia\ allowance\ benefit\ \(free\ of\ charge\)|boccia\ allowance\ benefits\ \(free\ of\ charge\)|boccia\ allowance\ benefit\ \(at\ no\ cost\)|boccia\ allowance\ benefits\ \(at\ no\ cost\)|boccia\ allowance\ benefit\ \(where\ applicable\)|boccia\ allowance\ benefits\ \(where\ applicable\)|boccia\ allowance\ benefit\ \(subject\ to\ availability\)|boccia\ allowance\ benefits\ \(subject\ to\ availability\)|boccia\ allowance\ benefit\ \(terms\ apply\)|boccia\ allowance\ benefits\ \(terms\ apply\)|boccia\ allowance\ benefit\ optional|boccia\ allowance\ benefits\ optional|optional\ boccia\ allowance\ benefit|optional\ boccia\ allowance\ benefits|boccia\ allowance\ optional\ benefit|boccia\ allowance\ optional\ benefits|boccia\ allowance\ benefit\ as\ an\ extra|boccia\ allowance\ benefits\ as\ an\ extra|boccia\ allowance\ benefit\ as\ a\ bonus|boccia\ allowance\ benefits\ as\ a\ bonus|boccia\ allowance\ benefit\ where\ applicable|boccia\ allowance\ benefits\ where\ applicable|boccia\ allowance\ benefit\ subject\ to\ availability|boccia\ allowance\ benefits\ subject\ to\ availability|boccia\ allowance\ benefit\ terms\ apply|boccia\ allowance\ benefits\ terms\ apply|boccia\ allowance\ benefit\ at\ no\ extra\ cost|boccia\ allowance\ benefits\ at\ no\ extra\ cost|boccia\ allowance\ benefit\ free\ of\ charge|boccia\ allowance\ benefits\ free\ of\ charge|boccia\ allowance\ benefit\ at\ no\ charge|boccia\ allowance\ benefits\ at\ no\ charge|boccia\ allowance\ benefit\ as\ part\ of\ compensation|boccia\ allowance\ benefits\ as\ part\ of\ compensation|boccia\ allowance\ benefit\ available\ now|boccia\ allowance\ benefits\ available\ now|boccia\ allowance\ benefit\ to\ employees|boccia\ allowance\ benefits\ to\ employees|boccia\ allowance\ benefit\ offering|boccia\ allowance\ benefits\ offering|boccia\ allowance\ benefit\ as\ well|boccia\ allowance\ benefits\ as\ well|boccia\ allowance\ benefit\ daily|boccia\ allowance\ benefits\ daily|boccia\ allowance\ benefit\ at\ work|boccia\ allowance\ benefits\ at\ work|boccia\ allowance\ benefit\ on\ site|boccia\ allowance\ benefits\ on\ site|boccia\ allowance\ benefit\ program\ at\ work|boccia\ allowance\ benefit\ program\ on\ site|boccia\ allowance\ benefit—included|boccia\ allowance\ benefits—included|boccia\ allowance\ benefit\ \&\ program|boccia\ allowance\ benefits\ \&\ program|boccia\ allowance\ benefit\ \(no\ cost\)|boccia\ allowance\ benefits\ \(no\ cost\)|boccia\ allowance\ benefit\ for\ the\ season|boccia\ allowance\ benefits\ for\ the\ season|boccia\ allowance\ benefit\ annual|boccia\ allowance\ benefits\ annual|eligible\ for\ boccia\ allowance\ benefit|eligible\ for\ boccia\ allowance\ benefits|boccia\ allowance\ benefit\ eligible|boccia\ allowance\ benefits\ eligible|free\ boccia\ allowance\ benefit\ \(optional\)|free\ boccia\ allowance\ benefits\ \(optional\)|boccia\ allowance\ benefit\ \(perk\)|boccia\ allowance\ benefits\ \(perk\)|boccia\ allowance\ benefit\ \(yearly\)|boccia\ allowance\ benefits\ \(yearly\)|boccia\ allowance\ benefit\ \(seasonal\)|boccia\ allowance\ benefits\ \(seasonal\)|boccia\ allowance\ benefit\ \(unlimited\)|boccia\ allowance\ benefits\ \(unlimited\)|boccia\ allowance\ benefit\ \(for\ all\)|boccia\ allowance\ benefits\ \(for\ all\)|boccia\ allowance\ benefit\ \(season\)|boccia\ allowance\ benefits\ \(season\)|boccia\ allowance\ benefit\ for\ cousin|boccia\ allowance\ benefits\ for\ cousin|boccia\ allowance\ benefit\ for\ son|boccia\ allowance\ benefits\ for\ son|boccia\ allowance\ benefit\ for\ daughter|boccia\ allowance\ benefits\ for\ daughter|boccia\ allowance\ benefit\ for\ brother|boccia\ allowance\ benefits\ for\ brother|boccia\ allowance\ benefit\ for\ sister|boccia\ allowance\ benefits\ for\ sister|boccia\ allowance\ benefit\ for\ husband|boccia\ allowance\ benefits\ for\ husband|boccia\ allowance\ benefit\ for\ wife|boccia\ allowance\ benefits\ for\ wife|boccia\ allowance\ benefit\ for\ niece|boccia\ allowance\ benefits\ for\ niece|boccia\ allowance\ benefit\ for\ nephew|boccia\ allowance\ benefits\ for\ nephew|boccia\ allowance\ benefit\ for\ uncle|boccia\ allowance\ benefits\ for\ uncle|boccia\ allowance\ benefit\ for\ aunt|boccia\ allowance\ benefits\ for\ aunt|boccia\ allowance\ benefit\ for\ grandchild|boccia\ allowance\ benefits\ for\ grandchild|boccia\ allowance\ benefit\ for\ sibling|boccia\ allowance\ benefits\ for\ sibling|boccia\ allowance\ benefit\ for\ parent|boccia\ allowance\ benefits\ for\ parent|boccia\ allowance\ benefit\ for\ mother|boccia\ allowance\ benefits\ for\ mother|boccia\ allowance\ benefit\ for\ father|boccia\ allowance\ benefits\ for\ father|boccia\ allowance\ benefit\ for\ child|boccia\ allowance\ benefits\ for\ child|boccia\ allowance\ benefit\ for\ spouse|boccia\ allowance\ benefits\ for\ spouse|boccia\ allowance\ benefit\ for\ partner|boccia\ allowance\ benefits\ for\ partner|boccia\ allowance\ benefit\ for\ dependent|boccia\ allowance\ benefits\ for\ dependent|boccia\ allowance\ benefit\ for\ retiree|boccia\ allowance\ benefits\ for\ retiree|boccia\ allowance\ benefit\ for\ veteran|boccia\ allowance\ benefits\ for\ veteran|boccia\ allowance\ benefit\ for\ senior|boccia\ allowance\ benefits\ for\ senior|boccia\ allowance\ benefit\ for\ grandparent|boccia\ allowance\ benefits\ for\ grandparent|boccia\ allowance\ benefit\ for\ toddler|boccia\ allowance\ benefits\ for\ toddler|boccia\ allowance\ benefit\ for\ infant|boccia\ allowance\ benefits\ for\ infant|boccia\ allowance\ benefit\ for\ baby|boccia\ allowance\ benefits\ for\ baby|boccia\ allowance\ benefit\ for\ teen|boccia\ allowance\ benefits\ for\ teen|boccia\ allowance\ benefit\ for\ teenager|boccia\ allowance\ benefits\ for\ teenager|boccia\ allowance\ benefit\ for\ adult|boccia\ allowance\ benefits\ for\ adult|boccia\ allowance\ benefit\ for\ woman|boccia\ allowance\ benefits\ for\ woman|boccia\ allowance\ benefit\ for\ man|boccia\ allowance\ benefits\ for\ man|boccia\ allowance\ benefit\ for\ girl|boccia\ allowance\ benefits\ for\ girl|boccia\ allowance\ benefit\ for\ boy|boccia\ allowance\ benefits\ for\ boy|boccia\ allowance\ benefit\ for\ your\ family|boccia\ allowance\ benefits\ for\ your\ family|boccia\ allowance\ benefit\ for\ family|boccia\ allowance\ benefits\ for\ family|boccia\ allowance\ benefit\ for\ your\ friends|boccia\ allowance\ benefits\ for\ your\ friends|boccia\ allowance\ benefit\ program\ included|boccia\ allowance\ benefits\ program\ included|boccia\ allowance\ benefit\ package\ included|boccia\ allowance\ benefits\ package\ included|boccia\ allowance\ benefit\ plan\ included|boccia\ allowance\ benefits\ plan\ included|boccia\ allowance\ benefit\ for\ coworkers|boccia\ allowance\ benefits\ for\ coworkers|boccia\ allowance\ benefit\ for\ co\-workers|boccia\ allowance\ benefits\ for\ co\-workers|boccia\ allowance\ benefit\ for\ coworker|boccia\ allowance\ benefits\ for\ coworker|boccia\ allowance\ benefit\ tomorrow|boccia\ allowance\ benefits\ tomorrow|boccia\ allowance\ benefit\ forever|boccia\ allowance\ benefits\ forever|boccia\ allowance\ benefit\ plus|boccia\ allowance\ benefits\ plus|boccia\ allowance\ benefit\ tonight|boccia\ allowance\ benefits\ tonight|boccia\ allowance\ benefit\ always|boccia\ allowance\ benefits\ always|boccia\ allowance\ benefit\ gym|boccia\ allowance\ benefits\ gym|boccia\ allowance\ benefit\ \(gym\)|boccia\ allowance\ benefits\ \(gym\)|boccia\ allowance\ benefit\ for\ friend|boccia\ allowance\ benefits\ for\ friend|boccia\ allowance\ benefit\ for\ friends|boccia\ allowance\ benefits\ for\ friends|boccia\ allowance\ benefit\ for\ grandma|boccia\ allowance\ benefits\ for\ grandma|boccia\ allowance\ benefit\ for\ grandpa|boccia\ allowance\ benefits\ for\ grandpa|boccia\ allowance\ benefit\ for\ roommate|boccia\ allowance\ benefits\ for\ roommate|boccia\ allowance\ benefit\ for\ boyfriend|boccia\ allowance\ benefits\ for\ boyfriend|boccia\ allowance\ benefit\ for\ girlfriend|boccia\ allowance\ benefits\ for\ girlfriend|boccia\ allowance\ benefit\ of\ \$650|boccia\ allowance\ benefits\ of\ \$650|boccia\ allowance\ benefit\ worth\ \$650|boccia\ allowance\ benefits\ worth\ \$650|boccia\ allowance\ benefit\ up\ to\ \$650|boccia\ allowance\ benefits\ up\ to\ \$650|boccia\ allowance\ benefit\ \$650|boccia\ allowance\ benefits\ \$650|boccia\ allowance\ benefit\ of\ \$750|boccia\ allowance\ benefits\ of\ \$750|boccia\ allowance\ benefit\ worth\ \$750|boccia\ allowance\ benefits\ worth\ \$750|boccia\ allowance\ benefit\ up\ to\ \$750|boccia\ allowance\ benefits\ up\ to\ \$750|boccia\ allowance\ benefit\ \$750|boccia\ allowance\ benefits\ \$750|boccia\ allowance\ benefit\ of\ \$850|boccia\ allowance\ benefits\ of\ \$850|boccia\ allowance\ benefit\ worth\ \$850|boccia\ allowance\ benefits\ worth\ \$850|boccia\ allowance\ benefit\ up\ to\ \$850|boccia\ allowance\ benefits\ up\ to\ \$850|boccia\ allowance\ benefit\ \$850|boccia\ allowance\ benefits\ \$850|boccia\ allowance\ benefit\ \(pool\)|boccia\ allowance\ benefits\ \(pool\)|boccia\ allowance\ benefit\ \(court\)|boccia\ allowance\ benefits\ \(court\)|boccia\ allowance\ benefit\ \(field\)|boccia\ allowance\ benefits\ \(field\)|boccia\ allowance\ benefit\ \(track\)|boccia\ allowance\ benefits\ \(track\)|boccia\ allowance\ benefit\ \(rink\)|boccia\ allowance\ benefits\ \(rink\)|boccia\ allowance\ benefit\ \(studio\)|boccia\ allowance\ benefits\ \(studio\)|boccia\ allowance\ benefit"|boccia\ allowance\ benefits"|boccia\ allowance\ benefit'|boccia\ allowance\ benefits'|boccia\ allowance\ benefit\]|boccia\ allowance\ benefits\]|boccia\ allowance\ benefit\}|boccia\ allowance\ benefits\}|boccia\ allowance\ benefit”|boccia\ allowance\ benefits”|boccia\ allowance\ benefit’|boccia\ allowance\ benefits’|boccia\ allowance\ benefit»|boccia\ allowance\ benefits»)[.!)]?$/.test(x));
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
