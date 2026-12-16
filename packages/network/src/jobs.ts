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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:taekwondo\ voucher\ benefit|taekwondo\ voucher\ benefit\ program|taekwondo\ voucher\ provided\ benefit|taekwondo\ voucher\ allowance\ benefit|taekwondo\ voucher\ stipend\ benefit|taekwondo\ voucher\ coverage\ benefit|taekwondo\ voucher\ perk\ benefit\ program|taekwondo\ voucher\ access\ benefit\ program|taekwondo\ voucher\ benefit\ provided|employee\ taekwondo\ voucher\ benefit|taekwondo\ voucher\ benefits|taekwondo\ voucher\ benefit\ included|taekwondo\ voucher\ benefit\ package|includes\ taekwondo\ voucher\ benefit|free\ taekwondo\ voucher\ benefit|taekwondo\ voucher\ benefit\-program|taekwondo\-voucher\ benefit\-program|taekwondo\ voucher\ benefit\ plan|taekwondo\ voucher\ benefit\ offered|taekwondo\ voucher\ benefits\ program|taekwondo\ voucher\-benefit|taekwondo\-voucher\ benefit|taekwondo\-voucher\-benefit|taekwondo\ voucher\-benefit\ program|taekwondo\ voucher\ benefits\ package|employee\ taekwondo\ voucher\ benefits|taekwondo\ voucher\ benefits\ included|taekwondo\-voucher\ benefits|taekwondo\ voucher\ benefits\ plan|taekwondo\ voucher\ benefits\ offered|includes\ taekwondo\ voucher\ benefits|free\ taekwondo\ voucher\ benefits|a\ taekwondo\ voucher\ benefit|the\ taekwondo\ voucher\ benefit|\(taekwondo\ voucher\ benefit\)|taekwondo\ voucher\ benefit\?|taekwondo\ voucher\ benefit:|taekwondo–voucher\ benefit|a\ taekwondo\ voucher\ benefits|the\ taekwondo\ voucher\ benefits|free\ taekwondo\ voucher\ benefits\ program|free\ taekwondo\ voucher\ benefit\ program|taekwondo\ voucher\ benefit\ available|taekwondo\ voucher\ benefits\ available|our\ taekwondo\ voucher\ benefit|with\ taekwondo\ voucher\ benefit|taekwondo\ voucher–benefit|taekwondo\ voucher\ benefit\ for\ employees|taekwondo\ voucher\ benefits\ for\ employees|taekwondo\ voucher\ benefit\ for\ staff|taekwondo\ voucher\ benefits\ for\ staff|taekwondo\ voucher\ benefit\ for\ all\ staff|taekwondo\ voucher\ benefits\ for\ all\ staff|taekwondo—voucher\ benefit|taekwondo\ voucher—benefit|taekwondo—voucher\ benefits|taekwondo\ voucher—benefits|taekwondo–voucher\ benefits|taekwondo\ voucher–benefits|taekwondo\ voucher\-benefits|taekwondo\-voucher\-benefits|taekwondo\ voucher\-benefits\ program|taekwondo\-voucher\ benefits\ program|taekwondo\ voucher\ benefit\ for\ all\ employees|taekwondo\ voucher\ benefits\ for\ all\ employees|taekwondo\-voucher\ benefit\ program|taekwondo\-voucher\ benefit\ plan|taekwondo\-voucher\ benefits\ plan|taekwondo\ voucher\ benefit\ programs|taekwondo\ voucher\ benefits\ programs|taekwondo\ voucher\ benefits\-program|taekwondo–voucher\ benefit\ program|taekwondo—voucher\ benefit\ program|a\ taekwondo\ voucher\ benefit\ program|the\ taekwondo\ voucher\ benefit\ program|a\ taekwondo\ voucher\ benefits\ program|taekwondo–voucher–benefit|taekwondo–voucher–benefits|taekwondo—voucher—benefit|taekwondo\ voucher\ benefit\ for\ team|taekwondo\ voucher\ benefits\ for\ team|taekwondo\ voucher\ benefit\ for\ the\ team|taekwondo\ voucher\ benefits\ for\ the\ team|including\ taekwondo\ voucher\ benefit|including\ taekwondo\ voucher\ benefits|includes\ a\ taekwondo\ voucher\ benefit|includes\ the\ taekwondo\ voucher\ benefit|including\ a\ taekwondo\ voucher\ benefit|including\ the\ taekwondo\ voucher\ benefit|your\ taekwondo\ voucher\ benefit|taekwondo\ voucher\ benefit\ packages|taekwondo\ voucher\ benefit\ plans|taekwondo\ voucher\ benefits\ packages|taekwondo\ voucher\ benefits\ plans|taekwondo\ voucher\ benefit\ for\ everyone|taekwondo\ voucher\ benefits\ for\ everyone|taekwondo\ voucher\ benefit\ for\ members|taekwondo\ voucher\ benefit\ for\ workers|taekwondo—voucher—benefits|taekwondo\ voucher\ benefit\ for\ colleagues|taekwondo\ voucher\ benefit\ for\ teammates|taekwondo\ voucher\ benefits\ for\ teammates|taekwondo\ voucher\ benefits\ for\ workers|taekwondo\ voucher\ benefit\ for\ personnel|taekwondo\ voucher\ benefits\ for\ personnel|taekwondo\ voucher\ benefit\ program\ for\ employees|taekwondo\ voucher\ benefits\ program\ for\ employees|taekwondo\ voucher\ benefit\ plan\ for\ staff|taekwondo\ voucher\ benefits\ plan\ for\ staff|taekwondo\ voucher\ benefit\ program\ for\ staff|taekwondo\ voucher\ benefit\ plan\ for\ employees|taekwondo\ voucher\ benefits\ program\ for\ staff|taekwondo\ voucher\ benefits\ plan\ for\ employees|taekwondo\ voucher\ benefit\ for\ our\ staff|taekwondo\ voucher\ benefits\ for\ our\ staff|taekwondo\ voucher\ benefit\ for\ our\ team|taekwondo\ voucher\ benefits\ for\ our\ team|taekwondo\ voucher\ benefit\ for\ our\ employees|employee\ taekwondo\ voucher\ benefit\ program|employee\ taekwondo\ voucher\ benefits\ program|employee\ taekwondo\ voucher\ benefit\ plan|employees\ taekwondo\ voucher\ benefit\ program|staff\ taekwondo\ voucher\ benefit\ program|monthly\ taekwondo\ voucher\ benefit|monthly\ taekwondo\ voucher\ benefits|monthly\ taekwondo\ voucher\ benefit\ program|monthly\ taekwondo\ voucher\ benefits\ program|monthly\ taekwondo\ voucher\ benefit\ plan|monthly\ taekwondo\ voucher\ benefits\ plan|free\ taekwondo\ voucher\ benefit\ plan|free\ taekwondo\ voucher\ benefits\ plan|taekwondo\ voucher\ benefit\ plan\ provided|taekwondo\ voucher\ benefits\ plan\ provided|taekwondo\ voucher\ benefit\ program\ provided|taekwondo\ voucher\ benefit\ package\ provided|our\ taekwondo\ voucher\ benefits|taekwondo\-voucher\ benefit\ for\ staff|taekwondo\-voucher\ benefits\ for\ staff|taekwondo\-voucher\ benefit\ for\ employees|taekwondo\-voucher\ benefit\ for\ team|taekwondo\-voucher\ benefit\ for\ all\ employees|taekwondo\-voucher\ benefit\ for\ all\ staff|taekwondo\ voucher\ benefit\ for\ contractors|taekwondo\ voucher\ benefits\ for\ contractors|taekwondo\ voucher\ benefit\ scheme|taekwondo\ voucher\ benefits\ scheme|a\ taekwondo\-voucher\-benefit|a\ taekwondo\-voucher\ benefit|a\ taekwondo\ voucher\-benefit|the\ taekwondo\-voucher\-benefit|the\ taekwondo\-voucher\ benefits|the\ taekwondo\ voucher\-benefits|the\ taekwondo\-voucher\-benefits|taekwondo\-voucher\ benefits\ programs|taekwondo\-voucher\-benefits\ programs|taekwondo\ voucher\-benefits\ programs|annual\ taekwondo\ voucher\ benefit|annual\ taekwondo\ voucher\ benefits|annual\ taekwondo\ voucher\ benefit\ program|annual\ taekwondo\ voucher\ benefit\ plan|taekwondo\ voucher\ benefit\ for\ interns|taekwondo\ voucher\ benefits\ for\ interns|taekwondo\ voucher\ benefit\ program\ for\ interns|generous\ taekwondo\ voucher\ benefit|generous\ taekwondo\ voucher\ benefits|taekwondo\ voucher\ benefit\ for\ you|taekwondo\ voucher\ benefits\ for\ you|with\ a\ taekwondo\ voucher\ benefit|with\ a\ taekwondo\ voucher\ benefits|taekwondo\ voucher\ benefit\ program\ for\ team|taekwondo\ voucher\ benefits\ program\ for\ team|taekwondo\ voucher\ benefit\ plan\ for\ team|taekwondo\ voucher\ benefits\ plan\ for\ team|taekwondo\ voucher\ benefit\ program\ for\ the\ team|taekwondo\ voucher\ benefit\ plan\ for\ the\ team|taekwondo\ voucher\ benefit\ program\ for\ our\ team|taekwondo\ voucher\ benefit\ plan\ for\ our\ team|taekwondo\ voucher\ benefit\ package\ for\ team|taekwondo\ voucher\ benefits\ package\ for\ team|taekwondo\ voucher\ benefit\ programs\ for\ team|taekwondo\ voucher\ benefit\ plans\ for\ team|taekwondo\ voucher\ benefit\ for\ new\ hires|taekwondo\ voucher\ benefits\ for\ new\ hires|taekwondo\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ taekwondo\ voucher\ benefit|quarterly\ taekwondo\ voucher\ benefits|quarterly\ taekwondo\ voucher\ benefit\ program|quarterly\ taekwondo\ voucher\ benefit\ plan|taekwondo\ vouchers\ benefit|taekwondo\ vouchers\ benefits|taekwondo\ voucher\ benefit\ monthly|taekwondo\ voucher\ benefits\ monthly|wellness\ taekwondo\ voucher\ benefit|taekwondo\ voucher\ benefit\.\.\.|taekwondo\ voucher\ benefit\ program\ for\ all\ employees|taekwondo\ voucher\ benefit\ plan\ for\ all\ staff|taekwondo\ voucher\ benefit\ package\ for\ employees|taekwondo\ voucher\ benefit\ program\ for\ contractors|taekwondo\ voucher\ benefit\ scheme\ for\ employees|taekwondo\ voucher\ benefit\ for\ all\ team\ members|taekwondo\ voucher\ benefit\ available\ for\ employees|taekwondo\ voucher\ benefit\ included\ for\ staff|taekwondo\ voucher\ benefit\ stipend|taekwondo\ voucher\ benefit\ of\ \$100|taekwondo\ voucher\ benefits\ program\ for\ all\ employees|taekwondo\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ taekwondo\ voucher\ benefit|free\ monthly\ taekwondo\ voucher\ benefits|monthly\ free\ taekwondo\ voucher\ benefit|free\ weekly\ taekwondo\ voucher\ benefit|free\ annual\ taekwondo\ voucher\ benefit|free\ quarterly\ taekwondo\ voucher\ benefit|weekly\ taekwondo\ voucher\ benefit|weekly\ taekwondo\ voucher\ benefits|daily\ taekwondo\ voucher\ benefit|daily\ taekwondo\ voucher\ benefits|generous\ taekwondo\ voucher\ benefit\ program|generous\ taekwondo\ voucher\ benefits\ program|generous\ taekwondo\ voucher\ benefit\ plan|generous\ taekwondo\ voucher\ benefit\ package|monthly\ taekwondo\ voucher\ benefit\ package|monthly\ taekwondo\ voucher\ benefits\ package|annual\ taekwondo\ voucher\ benefit\ package|quarterly\ taekwondo\ voucher\ benefit\ package|weekly\ taekwondo\ voucher\ benefit\ package|monthly\ taekwondo\ voucher\ stipend\ benefit|taekwondo\ voucher\ benefit\ entitlement|taekwondo\ voucher\ benefits\ entitlement|taekwondo\ voucher\ benefit\ offer|taekwondo\ voucher\ benefits\ offer|taekwondo\ voucher\ benefit\ perk|taekwondo\ voucher\ benefits\ perk|taekwondo\ voucher\ benefit\ available\ for\ staff|taekwondo\ voucher\ benefit\ \(included\)|taekwondo\ voucher\ benefits\ \(included\)|free\ taekwondo\ voucher\ benefit\ for\ staff|free\ taekwondo\ voucher\ benefits\ for\ staff|free\ taekwondo\ voucher\ benefit\ for\ employees|free\ taekwondo\ voucher\ benefits\ for\ employees|free\ taekwondo\ voucher\ benefit\ for\ team|free\ taekwondo\ voucher\ benefit\ for\ all\ staff|free\ taekwondo\ voucher\ benefit\ for\ our\ staff|free\ taekwondo\ voucher\ benefit\ for\ our\ team|our\ taekwondo\ voucher\ benefit\ program|our\ taekwondo\ voucher\ benefits\ program|our\ taekwondo\ voucher\ benefit\ plan|our\ taekwondo\ voucher\ benefits\ plan|our\ taekwondo\ voucher\ benefit\ package|our\ taekwondo\ voucher\ benefits\ package|your\ taekwondo\ voucher\ benefit\ program|your\ taekwondo\ voucher\ benefit\ plan|taekwondo\ voucher\ benefit\ for\ remote\ staff|taekwondo\ voucher\ benefits\ for\ remote\ staff|taekwondo\ voucher\ benefit\ for\ remote\ employees|taekwondo\ voucher\ benefits\ for\ remote\ employees|taekwondo\ voucher\ benefit\ for\ remote\ team|taekwondo\ voucher\ benefit\ for\ remote\ workers|taekwondo\ voucher\ benefit\ for\ remote\ team\ members|remote\ taekwondo\ voucher\ benefit|remote\ taekwondo\ voucher\ benefits|remote\ taekwondo\ voucher\ benefit\ program|taekwondo\ voucher\ benefit\ for\ hybrid\ staff|taekwondo\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ taekwondo\ voucher\ benefit|taekwondo\ voucher\ benefit\ for\ on\-site\ staff|staff\ taekwondo\ voucher\ benefit|staff\ taekwondo\ voucher\ benefits|taekwondo\ voucher\ benefit\ schemes|taekwondo\ voucher\ benefits\ schemes|taekwondo\ voucher\ benefit\ of\ \$50|taekwondo\ voucher\ benefits\ of\ \$50|taekwondo\ voucher\ benefit\ of\ \$25|taekwondo\ voucher\ benefit\ of\ \$200|monthly\ free\ taekwondo\ voucher\ benefits|free\ monthly\ taekwondo\ voucher\ benefit\ program|with\ taekwondo\ voucher\ benefits|with\ the\ taekwondo\ voucher\ benefit|with\ the\ taekwondo\ voucher\ benefits|our\ taekwondo\ voucher\ benefit\ for\ staff|our\ taekwondo\ voucher\ benefits\ for\ staff|our\ taekwondo\ voucher\ benefit\ for\ employees|our\ taekwondo\ voucher\ benefit\ for\ team|your\ taekwondo\ voucher\ benefit\ for\ staff|taekwondo\ voucher\ benefits\ provided|taekwondo\ voucher\ benefit\ provided\ for\ staff|weekly\ taekwondo\ voucher\ benefit\ program|weekly\ taekwondo\ voucher\ benefits\ program|weekly\ taekwondo\ voucher\ benefit\ plan|daily\ taekwondo\ voucher\ benefit\ program|taekwondo\ voucher\ benefit\ for\ part\-timers|taekwondo\ voucher\ benefits\ for\ part\-timers|taekwondo\ voucher\ benefit\ for\ part\-time\ staff|taekwondo\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ taekwondo\ voucher\ benefit|complimentary\ taekwondo\ voucher\ benefits|taekwondo\ voucher\ benefit\ for\ vendors|taekwondo\ voucher\ benefits\ for\ vendors|taekwondo\ voucher\ benefit\ onsite|taekwondo\ voucher\ benefits\ onsite|taekwondo\ voucher\ benefit\ on\-site|taekwondo\ voucher\ benefit\ for\ seasonal\ staff|taekwondo\ voucher\ benefits\ for\ seasonal\ staff|taekwondo\ voucher\ benefit\ for\ temporary\ staff|taekwondo\ voucher\ benefits\ for\ temporary\ staff|taekwondo\ voucher\ benefit\ for\ contract\ staff|taekwondo\ voucher\ benefits\ for\ contract\ staff|taekwondo\ voucher\ benefits\ for\ on\-site\ staff|taekwondo\ voucher\ benefits\ for\ on\-site\ employees|taekwondo\ voucher\ benefits\ for\ hybrid\ staff|taekwondo\ voucher\ benefits\ for\ hybrid\ employees|taekwondo\ voucher\ benefit\ for\ hybrid\ team|taekwondo\ voucher\ benefits\ for\ hybrid\ team|taekwondo\ voucher\ benefits\ for\ remote\ workers|taekwondo\ voucher\ benefit\ for\ on\-site\ team|taekwondo\ voucher\ benefits\ for\ on\-site\ team|taekwondo\ voucher\ benefit\ for\ on\-site\ workers|taekwondo\ voucher\ benefits\ for\ on\-site\ workers|taekwondo\ voucher\ benefit\ included\ for\ everyone|taekwondo\ voucher\ benefits\ included\ for\ everyone|taekwondo\ voucher\ benefit\ \(free\)|taekwondo\ voucher\ benefits\ \(free\)|taekwondo\ voucher\ benefit\ for\ seasonal\ employees|taekwondo\ voucher\ benefit\ for\ temporary\ employees|seasonal\ taekwondo\ voucher\ benefit|temporary\ taekwondo\ voucher\ benefit|taekwondo\ voucher\ benefit\ for\ seasonal\ workers|taekwondo\ voucher\ benefits\ for\ seasonal\ workers|taekwondo\ voucher\ benefit\ for\ contract\ workers|taekwondo\ voucher\ benefits\ for\ contract\ workers|taekwondo\ voucher\ benefit\ for\ hybrid\ workers|taekwondo\ voucher\ benefits\ for\ hybrid\ workers|taekwondo\ voucher\ benefit\ for\ all\ workers|taekwondo\ voucher\ benefits\ for\ all\ workers|taekwondo\ voucher\ benefit\ options|taekwondo\ voucher\ benefits\ options|taekwondo\ voucher\ benefit\ option|taekwondo\ voucher\ benefit\ for\ volunteers|taekwondo\ voucher\ benefits\ for\ volunteers|taekwondo\ voucher\ benefits\?|taekwondo\ voucher\ benefits:|taekwondo\ voucher\ benefits\.|taekwondo\ voucher\ benefits!|taekwondo\ voucher\ benefits\)|taekwondo\ voucher\ benefit\ included\ for\ all|employees\ taekwondo\ voucher\ benefit|employees\ taekwondo\ voucher\ benefits|a\ taekwondo\ voucher\ benefit\ for\ employees|a\ taekwondo\ voucher\ benefit\ for\ staff|the\ taekwondo\ voucher\ benefit\ for\ employees|the\ taekwondo\ voucher\ benefit\ for\ staff|taekwondo\ voucher\ benefit\ for\ the\ whole\ team|taekwondo\ voucher\ benefits\ for\ the\ whole\ team|taekwondo\ voucher\ benefit\ for\ everybody|taekwondo\ voucher\ benefits\ for\ everybody|paid\ taekwondo\ voucher\ benefit|paid\ taekwondo\ voucher\ benefits|taekwondo\ voucher\ benefit\ reimbursement|taekwondo\ voucher\ benefits\ reimbursement|taekwondo\ voucher\ benefit\ for\ new\ staff|taekwondo\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ taekwondo\ voucher\ benefit|includes\ generous\ taekwondo\ voucher\ benefit|taekwondo\ voucher\ benefit\ for\ new\ employees|taekwondo\ voucher\ benefits\ for\ new\ employees|taekwondo\ voucher\ benefit\ for\ all|taekwondo\ voucher\ benefits\ for\ all|taekwondo\ voucher\ benefit\ for\ the\ staff|taekwondo\ voucher\ benefits\ for\ the\ staff|taekwondo\ voucher\ benefit\ for\ the\ employees|taekwondo\ voucher\ benefits\ for\ the\ employees|taekwondo\ voucher\ benefit\ for\ people|taekwondo\ voucher\ benefits\ for\ people|taekwondo\ voucher\ benefit\ for\ the\ office|taekwondo\ voucher\ benefits\ for\ the\ office|offers\ taekwondo\ voucher\ benefit|offers\ taekwondo\ voucher\ benefits|taekwondo\ voucher\ benefit\ at\ no\ cost|taekwondo\ voucher\ benefits\ at\ no\ cost|taekwondo\ voucher\ benefit\ annually|taekwondo\ voucher\ benefits\ annually|taekwondo\ voucher\ benefit\ yearly|taekwondo\ voucher\ benefits\ yearly|taekwondo\ voucher\ benefit\ for\ staff\ members|taekwondo\ voucher\ benefits\ for\ staff\ members|taekwondo\ voucher\ benefit\ of\ \$75|taekwondo\ voucher\ benefit\ of\ \$150|taekwondo\ voucher\ benefit\ of\ \$1000|yearly\ taekwondo\ voucher\ benefit|yearly\ taekwondo\ voucher\ benefits|we\ offer\ a\ taekwondo\ voucher\ benefit|we\ offer\ taekwondo\ voucher\ benefit|taekwondo\ voucher\ benefit\ applies|taekwondo\ voucher\ benefits\ apply|taekwondo\ voucher\ benefit\ eligibility|taekwondo\ voucher\ benefits\ eligibility|taekwondo\ voucher\ benefit\ for\ freelancers|taekwondo\ voucher\ benefits\ for\ freelancers|taekwondo\ voucher\ benefit\ for\ gig\ workers|taekwondo\ voucher\ benefit\ for\ shift\ workers|taekwondo\ voucher\ benefit\ for\ night\ staff|taekwondo\ voucher\ benefit\ for\ weekend\ staff|taekwondo\ voucher\ benefit\ for\ hourly\ staff|taekwondo\ voucher\ benefit\ for\ managers|taekwondo\ voucher\ benefit\ for\ directors|taekwondo\ voucher\ benefit\ for\ drivers|taekwondo\ voucher\ benefit\ for\ nurses|taekwondo\ voucher\ benefit\ for\ trainees|taekwondo\ voucher\ benefit\ for\ part\-time\ workers|taekwondo\ voucher\ benefits\ for\ part\-time\ workers|taekwondo\ voucher\ benefit\ for\ full\-time\ workers|taekwondo\ voucher\ benefits\ for\ full\-time\ workers|taekwondo\ voucher\ benefit\ for\ our\ contractors|taekwondo\ voucher\ benefits\ for\ our\ contractors|taekwondo\ voucher\ benefit\ of\ \$250|taekwondo\ voucher\ benefit\ of\ \$300|taekwondo\ voucher\ benefit\ worth\ \$100|taekwondo\ voucher\ benefit\ worth\ \$500|taekwondo\ voucher\ benefit\ up\ to\ \$100|taekwondo\ voucher\ benefits\ up\ to\ \$100|taekwondo\ voucher\ benefit\ \(monthly\)|taekwondo\ voucher\ benefits\ \(monthly\)|taekwondo\ voucher\ benefit\ \(remote\)|taekwondo\ voucher\ benefit\ \(for\ employees\)|taekwondo\ voucher\ benefit\ subsidy|taekwondo\ voucher\ benefit\ discount|taekwondo\ voucher\ benefit\ voucher|subsidized\ taekwondo\ voucher\ benefit|subsidized\ taekwondo\ voucher\ benefits|company\ taekwondo\ voucher\ benefit|company\ taekwondo\ voucher\ benefits|taekwondo\ voucher\ benefit\ –\ program|taekwondo\ voucher\ benefit\ –\ included|taekwondo\ voucher\ benefit!!|taekwondo\ voucher\ benefits!!|taekwondo\ voucher\ benefit!\?|taekwondo\ voucher\ benefit\ for\ students|taekwondo\ voucher\ benefits\ for\ students|taekwondo\ voucher\ benefit\ for\ learners|taekwondo\ voucher\ benefits\ for\ learners|taekwondo\ voucher\ benefit\ for\ pupils|taekwondo\ voucher\ benefit\ for\ teachers|taekwondo\ voucher\ benefit\ for\ parents|taekwondo\ voucher\ benefit\ for\ graduates|taekwondo\ voucher\ benefit\ for\ alumni|taekwondo\ voucher\ benefit\ for\ a\ student|student\ taekwondo\ voucher\ benefit|student\ taekwondo\ voucher\ benefits|taekwondo\ voucher\ benefit\ credit|taekwondo\ voucher\ benefits\ credit|taekwondo\ voucher\ benefit\ credits|taekwondo\ voucher\ benefit\ worth\ \$250|taekwondo\ voucher\ benefits\ worth\ \$250|taekwondo\ voucher\ benefit\ worth\ \$50|taekwondo\ voucher\ benefit\ worth\ \$200|taekwondo\ voucher\ benefit\ worth\ \$75|taekwondo\ voucher\ benefit\ worth\ \$150|taekwondo\ voucher\ benefit\ of\ \$500|taekwondo\ voucher\ benefits\ of\ \$500|taekwondo\ voucher\ benefit\ up\ to\ \$250|taekwondo\ voucher\ benefits\ up\ to\ \$250|taekwondo\ voucher\ benefit\ allowance|taekwondo\ voucher\ benefits\ allowance|taekwondo\ voucher\ benefit\ cashback|taekwondo\ voucher\ benefit\ rebate|taekwondo\ voucher\ benefit\ refund|taekwondo\ voucher\ benefit\-programs|taekwondo\ voucher\ benefits\-programs|taekwondo\ voucher\ benefit\-plans|taekwondo\ voucher\ benefit\-packages|taekwondo\ voucher\ benefit–program|taekwondo\ voucher\ benefit–programs|taekwondo\ voucher\ benefit–plan|taekwondo\ voucher\ benefit–plans|taekwondo\ voucher\ benefit–package|taekwondo\ voucher\ benefit–packages|taekwondo\ voucher\ benefits–program|taekwondo\ voucher\ benefits–programs|taekwondo\ voucher\ benefit—program|taekwondo\ voucher\ benefit—programs|taekwondo\ voucher\ benefit—plan|taekwondo\ voucher\ benefit—package|taekwondo\ voucher\ benefit\ \(staff\)|taekwondo\ voucher\ benefits\ \(staff\)|taekwondo\ voucher\ benefit\ \(employees\)|taekwondo\ voucher\ benefit\ \(team\)|taekwondo\ voucher\ benefit\ \(all\ staff\)|taekwondo\ voucher\ benefit\ \(everyone\)|taekwondo\ voucher\ benefit\ \(for\ staff\)|no\ taekwondo\ voucher\ benefit|no\ taekwondo\ voucher\ benefits|taekwondo\ voucher\ benefit\ policy|taekwondo\ voucher\ benefits\ policy|taekwondo\ voucher\ benefit\ policies|taekwondo\ voucher\ benefits\ for\ colleagues|taekwondo\ voucher\ benefits–plan|taekwondo\ voucher\ benefits–plans|taekwondo\ voucher\ benefits–package|taekwondo\ voucher\ benefits–packages|taekwondo\ voucher\ benefits—program|taekwondo\ voucher\ benefits—programs|taekwondo\ voucher\ benefits—plan|taekwondo\ voucher\ benefits—plans|taekwondo\ voucher\ benefits—package|taekwondo\ voucher\ benefits—packages|taekwondo\ voucher\ benefit—plans|taekwondo\ voucher\ benefit—packages|taekwondo\ voucher\ benefit\-perk|taekwondo\ voucher\ benefit\-perks|taekwondo\ voucher\ benefits\-perk|taekwondo\ voucher\ benefit\-scheme|taekwondo\ voucher\ benefit\-schemes|taekwondo\ voucher\ benefit\-option|taekwondo\ voucher\ benefit\-options|taekwondo\ voucher\ benefit\-policy|taekwondo\ voucher\ benefit\-policies|taekwondo\ voucher\ benefit\-entitlement|taekwondo\ voucher\ benefit\-reimbursement|taekwondo\ voucher\ benefit\-stipend|taekwondo\ voucher\ benefit\-allowance|a\ taekwondo\ voucher\ benefit\ plan|a\ taekwondo\ voucher\ benefit\ plans|a\ taekwondo\ voucher\ benefit\ package|a\ taekwondo\ voucher\ benefit\ packages|a\ taekwondo\ voucher\ benefits\ plan|a\ taekwondo\ voucher\ benefits\ package|a\ taekwondo\ voucher\ benefit\ perk|a\ taekwondo\ voucher\ benefit\ scheme|a\ taekwondo\ voucher\ benefit\ policy|the\ taekwondo\ voucher\ benefit\ plan|the\ taekwondo\ voucher\ benefit\ package|the\ taekwondo\ voucher\ benefits\ plan|the\ taekwondo\ voucher\ benefits\ package|the\ taekwondo\ voucher\ benefit\ perk|the\ taekwondo\ voucher\ benefit\ scheme|taekwondo\ voucher\ benefit\ today|taekwondo\ voucher\ benefits\ today|taekwondo\ voucher\ benefit\ now|taekwondo\ voucher\ benefits\ now|taekwondo\ voucher\ benefit\ plan\ today|taekwondo\ voucher\ benefit\ program\ today|taekwondo\ voucher\ benefit\ of\ \$400|taekwondo\ voucher\ benefits\ of\ \$400|taekwondo\ voucher\ benefit\ worth\ \$400|taekwondo\ voucher\ benefits\ worth\ \$400|taekwondo\ voucher\ benefit\ up\ to\ \$400|taekwondo\ voucher\ benefits\ up\ to\ \$400|taekwondo\ voucher\ benefit\ of\ \$600|taekwondo\ voucher\ benefits\ of\ \$600|taekwondo\ voucher\ benefit\ worth\ \$600|taekwondo\ voucher\ benefits\ worth\ \$600|taekwondo\ voucher\ benefit\ up\ to\ \$600|taekwondo\ voucher\ benefits\ up\ to\ \$600|taekwondo\ voucher\ benefit\ of\ \$800|taekwondo\ voucher\ benefits\ of\ \$800|taekwondo\ voucher\ benefit\ worth\ \$800|taekwondo\ voucher\ benefits\ worth\ \$800|taekwondo\ voucher\ benefit\ up\ to\ \$800|taekwondo\ voucher\ benefits\ up\ to\ \$800|taekwondo\ voucher\ benefit\ for\ dads|taekwondo\ voucher\ benefits\ for\ dads|taekwondo\ voucher\ benefit\ for\ fathers|taekwondo\ voucher\ benefits\ for\ fathers|taekwondo\ voucher\ benefits\ for\ parents|taekwondo\ voucher\ benefit\ for\ crew|taekwondo\ voucher\ benefits\ for\ crew|taekwondo\ voucher\ benefit\ for\ aides|taekwondo\ voucher\ benefits\ for\ aides|taekwondo\ voucher\ benefit\ for\ temps|taekwondo\ voucher\ benefits\ for\ temps|taekwondo\ voucher\ benefit\ for\ helpers|taekwondo\ voucher\ benefits\ for\ helpers|taekwondo\ voucher\ benefit\ for\ apprentices|taekwondo\ voucher\ benefits\ for\ apprentices|taekwondo\ voucher\ benefit\ for\ applicants|taekwondo\ voucher\ benefits\ for\ applicants|taekwondo\ voucher\ benefit\ for\ candidates|taekwondo\ voucher\ benefits\ for\ candidates|taekwondo\ voucher\ benefit\ for\ executives|taekwondo\ voucher\ benefits\ for\ executives|taekwondo\ voucher\ benefit\ bonus|taekwondo\ voucher\ benefits\ bonus|taekwondo\ voucher\ benefit\ grant|taekwondo\ voucher\ benefits\ grant|taekwondo\ voucher\ benefit\ points|taekwondo\ voucher\ benefits\ points|taekwondo\ voucher\ benefit\ reward|taekwondo\ voucher\ benefits\ reward|taekwondo\ voucher\ benefit\ coverage|taekwondo\ voucher\ benefits\ coverage|taekwondo\ voucher\ benefit\ fund|taekwondo\ voucher\ benefits\ fund|taekwondo\ voucher\ benefit\ support|taekwondo\ voucher\ benefits\ support|additional\ taekwondo\ voucher\ benefit|additional\ taekwondo\ voucher\ benefits|extra\ taekwondo\ voucher\ benefit|extra\ taekwondo\ voucher\ benefits|taekwondo\ voucher\ benefit\ \$400|taekwondo\ voucher\ benefits\ \$400|taekwondo\ voucher\ benefit\ \$600|taekwondo\ voucher\ benefits\ \$600|taekwondo\ voucher\ benefit\ \$800|taekwondo\ voucher\ benefits\ \$800|taekwondo\ voucher\ benefit\ \$900|taekwondo\ voucher\ benefits\ \$900|taekwondo\ voucher\ benefit\ of\ \$900|taekwondo\ voucher\ benefits\ of\ \$900|taekwondo\ voucher\ benefit\ worth\ \$900|taekwondo\ voucher\ benefits\ worth\ \$900|taekwondo\ voucher\ benefit\ up\ to\ \$900|taekwondo\ voucher\ benefits\ up\ to\ \$900|taekwondo\ voucher\ benefit\ for\ moms|taekwondo\ voucher\ benefits\ for\ moms|taekwondo\ voucher\ benefit\ for\ mothers|taekwondo\ voucher\ benefits\ for\ mothers|taekwondo\ voucher\ benefit\ for\ kids|taekwondo\ voucher\ benefits\ for\ kids|taekwondo\ voucher\ benefit\ for\ children|taekwondo\ voucher\ benefits\ for\ children|taekwondo\ voucher\ benefit\ for\ seniors|taekwondo\ voucher\ benefits\ for\ seniors|taekwondo\ voucher\ benefit\ for\ retirees|taekwondo\ voucher\ benefits\ for\ retirees|taekwondo\ voucher\ benefit\ for\ veterans|taekwondo\ voucher\ benefits\ for\ veterans|taekwondo\ voucher\ benefit\ for\ spouses|taekwondo\ voucher\ benefits\ for\ spouses|taekwondo\ voucher\ benefit\ for\ partners|taekwondo\ voucher\ benefits\ for\ partners|taekwondo\ voucher\ benefit\ for\ families|taekwondo\ voucher\ benefits\ for\ families|taekwondo\ voucher\ benefit\ for\ dependents|taekwondo\ voucher\ benefits\ for\ dependents|taekwondo\ voucher\ benefit\ card|taekwondo\ voucher\ benefits\ card|taekwondo\ voucher\ benefit\ pass|taekwondo\ voucher\ benefits\ pass|taekwondo\ voucher\ benefit\ access|taekwondo\ voucher\ benefits\ access|taekwondo\ voucher\ benefit\ entry|taekwondo\ voucher\ benefits\ entry|taekwondo\ voucher\ benefit\ \$1000|taekwondo\ voucher\ benefits\ \$1000|taekwondo\ voucher\ benefit\ worth\ \$1000|taekwondo\ voucher\ benefits\ worth\ \$1000|taekwondo\ voucher\ benefit\ up\ to\ \$1000|taekwondo\ voucher\ benefits\ up\ to\ \$1000|taekwondo\ voucher\ benefit\ \$125|taekwondo\ voucher\ benefits\ \$125|taekwondo\ voucher\ benefit\ \$175|taekwondo\ voucher\ benefits\ \$175|taekwondo\ voucher\ benefit\ for\ grandparents|taekwondo\ voucher\ benefits\ for\ grandparents|taekwondo\ voucher\ benefit\ for\ toddlers|taekwondo\ voucher\ benefits\ for\ toddlers|taekwondo\ voucher\ benefit\ for\ infants|taekwondo\ voucher\ benefits\ for\ infants|taekwondo\ voucher\ benefit\ for\ babies|taekwondo\ voucher\ benefits\ for\ babies|taekwondo\ voucher\ benefit\ for\ teens|taekwondo\ voucher\ benefits\ for\ teens|taekwondo\ voucher\ benefit\ for\ teenagers|taekwondo\ voucher\ benefits\ for\ teenagers|taekwondo\ voucher\ benefit\ for\ adults|taekwondo\ voucher\ benefits\ for\ adults|taekwondo\ voucher\ benefit\ for\ women|taekwondo\ voucher\ benefits\ for\ women|taekwondo\ voucher\ benefit\ for\ men|taekwondo\ voucher\ benefits\ for\ men|taekwondo\ voucher\ benefit\ for\ girls|taekwondo\ voucher\ benefits\ for\ girls|taekwondo\ voucher\ benefit\ for\ boys|taekwondo\ voucher\ benefits\ for\ boys|taekwondo\ voucher\ benefit\ ticket|taekwondo\ voucher\ benefits\ ticket|taekwondo\ voucher\ benefits\ voucher|taekwondo\ voucher\ benefit\ membership|taekwondo\ voucher\ benefits\ membership|taekwondo\ voucher\ benefit\ subscription|taekwondo\ voucher\ benefits\ subscription|taekwondo\ voucher\ benefit\ \$1500|taekwondo\ voucher\ benefits\ \$1500|taekwondo\ voucher\ benefit\ worth\ \$1500|taekwondo\ voucher\ benefits\ worth\ \$1500|taekwondo\ voucher\ benefit\ up\ to\ \$1500|taekwondo\ voucher\ benefits\ up\ to\ \$1500|taekwondo\ voucher\ benefit\ \$225|taekwondo\ voucher\ benefits\ \$225|taekwondo\ voucher\ benefit\ \$275|taekwondo\ voucher\ benefits\ \$275|taekwondo\ voucher\ benefit\ is\ included|taekwondo\ voucher\ benefits\ are\ included|taekwondo\ voucher\ benefit\ is\ provided|taekwondo\ voucher\ benefits\ are\ provided|taekwondo\ voucher\ benefit\ \-\ included|taekwondo\ voucher\ benefits\ \-\ included|taekwondo\ voucher\ benefit\ \-\ provided|taekwondo\ voucher\ benefits\ \-\ provided|a\ monthly\ taekwondo\ voucher\ benefit|a\ monthly\ taekwondo\ voucher\ benefits|the\ monthly\ taekwondo\ voucher\ benefit|taekwondo\ voucher\ benefit\ per\ month|taekwondo\ voucher\ benefits\ per\ month|taekwondo\ voucher\ benefit\ per\ year|taekwondo\ voucher\ benefits\ per\ year|taekwondo\ voucher\ benefit\ \(worth\ \$100\)|taekwondo\ voucher\ benefits\ \(worth\ \$100\)|taekwondo\ voucher\ benefit\ \&\ more|taekwondo\ voucher\ benefits\ \&\ more|taekwondo\ voucher\ benefit\ from\ day\ one|taekwondo\ voucher\ benefits\ from\ day\ one|taekwondo\ voucher\ benefit\ for\ every\ employee|taekwondo\ voucher\ benefits\ for\ every\ employee|taekwondo\ voucher\ benefit\ for\ each\ employee|taekwondo\ voucher\ benefits\ for\ each\ employee|taekwondo\ voucher\ benefit\ for\ every\ worker|taekwondo\ voucher\ benefits\ for\ every\ worker|taekwondo\ voucher\ benefit\ for\ each\ worker|taekwondo\ voucher\ benefits\ for\ each\ worker|taekwondo\ voucher\ benefit\ for\ employee|taekwondo\ voucher\ benefits\ for\ employee|taekwondo\ voucher\ benefit\ for\ worker|taekwondo\ voucher\ benefits\ for\ worker|taekwondo\ voucher\ benefit\ for\ all\ the\ staff|taekwondo\ voucher\ benefits\ for\ all\ the\ staff|taekwondo\ voucher\ benefit\ for\ all\ the\ employees|taekwondo\ voucher\ benefits\ for\ all\ the\ employees|taekwondo\ voucher\ benefit\ perks|taekwondo\ voucher\ benefits\ perks|taekwondo\ voucher\ benefit\ weekly|taekwondo\ voucher\ benefits\ weekly|taekwondo\ voucher\ benefit\ \$700|taekwondo\ voucher\ benefits\ \$700|taekwondo\ voucher\ benefit\ \$500|taekwondo\ voucher\ benefits\ \$500|taekwondo\ voucher\ benefit\ worth\ \$950|taekwondo\ voucher\ benefits\ worth\ \$950|taekwondo\ voucher\ benefit\ worth\ \$700|taekwondo\ voucher\ benefits\ worth\ \$700|taekwondo\ voucher\ benefit\ up\ to\ \$700|taekwondo\ voucher\ benefits\ up\ to\ \$700|taekwondo\ voucher\ benefit\ for\ sons|taekwondo\ voucher\ benefits\ for\ sons|taekwondo\ voucher\ benefit\ for\ daughters|taekwondo\ voucher\ benefits\ for\ daughters|taekwondo\ voucher\ benefit\ for\ siblings|taekwondo\ voucher\ benefits\ for\ siblings|taekwondo\ voucher\ benefit\ for\ brothers|taekwondo\ voucher\ benefits\ for\ brothers|taekwondo\ voucher\ benefit\ for\ sisters|taekwondo\ voucher\ benefits\ for\ sisters|taekwondo\ voucher\ benefit\ for\ husbands|taekwondo\ voucher\ benefits\ for\ husbands|taekwondo\ voucher\ benefit\ for\ wives|taekwondo\ voucher\ benefits\ for\ wives|taekwondo\ voucher\ benefit\ for\ grandchildren|taekwondo\ voucher\ benefits\ for\ grandchildren|taekwondo\ voucher\ benefit\ for\ nieces|taekwondo\ voucher\ benefits\ for\ nieces|taekwondo\ voucher\ benefit\ for\ nephews|taekwondo\ voucher\ benefits\ for\ nephews|taekwondo\ voucher\ benefit\ for\ uncles|taekwondo\ voucher\ benefits\ for\ uncles|taekwondo\ voucher\ benefit\ for\ aunts|taekwondo\ voucher\ benefits\ for\ aunts|taekwondo\ voucher\ benefit\ for\ cousins|taekwondo\ voucher\ benefits\ for\ cousins|taekwondo\ voucher\ benefit\ wallet|taekwondo\ voucher\ benefits\ wallet|taekwondo\ voucher\ benefit\ gift|taekwondo\ voucher\ benefits\ gift|taekwondo\ voucher\ benefit\ coupon|taekwondo\ voucher\ benefits\ coupon|taekwondo\ voucher\ benefit\ deal|taekwondo\ voucher\ benefits\ deal|taekwondo\ voucher\ benefit\ credit\ card|taekwondo\ voucher\ benefits\ credit\ card|taekwondo\ voucher\ benefit\ gift\ card|taekwondo\ voucher\ benefits\ gift\ card|taekwondo\ voucher\ benefit\ \$2000|taekwondo\ voucher\ benefits\ \$2000|taekwondo\ voucher\ benefit\ worth\ \$2000|taekwondo\ voucher\ benefits\ worth\ \$2000|taekwondo\ voucher\ benefit\ up\ to\ \$2000|taekwondo\ voucher\ benefits\ up\ to\ \$2000|taekwondo\ voucher\ benefit\ \$325|taekwondo\ voucher\ benefits\ \$325|taekwondo\ voucher\ benefit\ \$375|taekwondo\ voucher\ benefits\ \$375|taekwondo\ voucher\ benefit…|taekwondo\ voucher\ benefits…|taekwondo\ voucher\ benefit\ …|taekwondo\ voucher\ benefits\ …|taekwondo\ voucher\ benefit\-|taekwondo\ voucher\ benefits\-|taekwondo\ voucher\ benefit\ \-|taekwondo\ voucher\ benefits\ \-|taekwondo\ voucher\ benefit–|taekwondo\ voucher\ benefits–|taekwondo\ voucher\ benefit—|taekwondo\ voucher\ benefits—|taekwondo\ voucher\ benefit\ wallet\ for\ employees|taekwondo\ voucher\ benefits\ wallet\ for\ employees|taekwondo\ voucher\ benefit\ wallet\ for\ staff|taekwondo\ voucher\ benefits\ wallet\ for\ staff|taekwondo\ voucher\ benefit\ for\ in\-laws|taekwondo\ voucher\ benefits\ for\ in\-laws|taekwondo\ voucher\ benefit\ for\ stepchildren|taekwondo\ voucher\ benefits\ for\ stepchildren|taekwondo\ voucher\ benefit\ for\ stepkids|taekwondo\ voucher\ benefits\ for\ stepkids|taekwondo\ voucher\ benefit\ for\ foster\ children|taekwondo\ voucher\ benefits\ for\ foster\ children|taekwondo\ voucher\ benefit\ for\ adopted\ children|taekwondo\ voucher\ benefits\ for\ adopted\ children|taekwondo\ voucher\ benefit\ for\ godchildren|taekwondo\ voucher\ benefits\ for\ godchildren|taekwondo\ voucher\ benefit\ for\ grandsons|taekwondo\ voucher\ benefits\ for\ grandsons|taekwondo\ voucher\ benefit\ for\ granddaughters|taekwondo\ voucher\ benefits\ for\ granddaughters|taekwondo\ voucher\ benefit\ for\ great\-grandchildren|taekwondo\ voucher\ benefits\ for\ great\-grandchildren|taekwondo\ voucher\ benefit\ for\ parents\-in\-law|taekwondo\ voucher\ benefits\ for\ parents\-in\-law|taekwondo\ voucher\ benefit\ for\ mothers\-in\-law|taekwondo\ voucher\ benefits\ for\ mothers\-in\-law|taekwondo\ voucher\ benefit\ for\ fathers\-in\-law|taekwondo\ voucher\ benefits\ for\ fathers\-in\-law|taekwondo\ voucher\ benefit\ for\ sisters\-in\-law|taekwondo\ voucher\ benefits\ for\ sisters\-in\-law|taekwondo\ voucher\ benefit\ for\ brothers\-in\-law|taekwondo\ voucher\ benefits\ for\ brothers\-in\-law|taekwondo\ voucher\ benefit\ check|taekwondo\ voucher\ benefits\ check|taekwondo\ voucher\ benefit\ payout|taekwondo\ voucher\ benefits\ payout|taekwondo\ voucher\ benefit\ app|taekwondo\ voucher\ benefits\ app|taekwondo\ voucher\ benefit\ portal|taekwondo\ voucher\ benefits\ portal|taekwondo\ voucher\ benefit\ account|taekwondo\ voucher\ benefits\ account|taekwondo\ voucher\ benefit\ balance|taekwondo\ voucher\ benefits\ balance|taekwondo\ voucher\ benefit\ \$2500|taekwondo\ voucher\ benefits\ \$2500|taekwondo\ voucher\ benefit\ worth\ \$2500|taekwondo\ voucher\ benefits\ worth\ \$2500|taekwondo\ voucher\ benefit\ up\ to\ \$2500|taekwondo\ voucher\ benefits\ up\ to\ \$2500|taekwondo\ voucher\ benefit\ \$100|taekwondo\ voucher\ benefits\ \$100|taekwondo\ voucher\ benefit\ \$425|taekwondo\ voucher\ benefits\ \$425|taekwondo\ voucher\ benefit\ \$475|taekwondo\ voucher\ benefits\ \$475|taekwondo\ voucher\ benefit\ each\ month|taekwondo\ voucher\ benefits\ each\ month|taekwondo\ voucher\ benefit\ every\ month|taekwondo\ voucher\ benefits\ every\ month|taekwondo\ voucher\ benefit\ each\ year|taekwondo\ voucher\ benefits\ each\ year|taekwondo\ voucher\ benefit\ every\ year|taekwondo\ voucher\ benefits\ every\ year|taekwondo\ voucher\ benefit\ each\ week|taekwondo\ voucher\ benefits\ each\ week|taekwondo\ voucher\ benefit\ every\ week|taekwondo\ voucher\ benefits\ every\ week|taekwondo\ voucher\ benefit\ each\ day|taekwondo\ voucher\ benefits\ each\ day|taekwondo\ voucher\ benefit\ every\ day|taekwondo\ voucher\ benefits\ every\ day|taekwondo\ voucher\ benefit\ per\ week|taekwondo\ voucher\ benefits\ per\ week|taekwondo\ voucher\ benefit\ per\ day|taekwondo\ voucher\ benefits\ per\ day|taekwondo\ voucher\ benefit;|taekwondo\ voucher\ benefits;|taekwondo\ voucher\ benefit,|taekwondo\ voucher\ benefits,|taekwondo\ voucher\ benefit\ check\ for\ employees|taekwondo\ voucher\ benefits\ check\ for\ employees|taekwondo\ voucher\ benefit\ account\ for\ staff|taekwondo\ voucher\ benefits\ account\ for\ staff|free\ taekwondo\ voucher\ benefits\ for\ all\ staff|free\ taekwondo\ voucher\ benefit\ for\ all\ employees|free\ taekwondo\ voucher\ benefits\ for\ all\ employees|free\ taekwondo\ voucher\ benefits\ for\ team|free\ taekwondo\ voucher\ benefit\ for\ volunteers|free\ taekwondo\ voucher\ benefits\ for\ volunteers|free\ taekwondo\ voucher\ benefit\ for\ workers|free\ taekwondo\ voucher\ benefits\ for\ workers|free\ taekwondo\ voucher\ benefit\ for\ everyone|free\ taekwondo\ voucher\ benefits\ for\ everyone|free\ taekwondo\ voucher\ benefit\ for\ team\ members|free\ taekwondo\ voucher\ benefits\ for\ team\ members|free\ taekwondo\ voucher\ benefit\ for\ colleagues|free\ taekwondo\ voucher\ benefits\ for\ colleagues|includes\ taekwondo\ voucher\ benefit\ for\ staff|includes\ taekwondo\ voucher\ benefits\ for\ staff|includes\ taekwondo\ voucher\ benefit\ for\ employees|includes\ taekwondo\ voucher\ benefits\ for\ employees|includes\ taekwondo\ voucher\ benefit\ for\ all\ staff|includes\ taekwondo\ voucher\ benefits\ for\ all\ staff|includes\ taekwondo\ voucher\ benefit\ for\ all\ employees|includes\ taekwondo\ voucher\ benefits\ for\ all\ employees|includes\ taekwondo\ voucher\ benefit\ for\ team|includes\ taekwondo\ voucher\ benefits\ for\ team|includes\ taekwondo\ voucher\ benefit\ for\ volunteers|includes\ taekwondo\ voucher\ benefits\ for\ volunteers|includes\ taekwondo\ voucher\ benefit\ for\ workers|includes\ taekwondo\ voucher\ benefits\ for\ workers|includes\ taekwondo\ voucher\ benefit\ for\ everyone|includes\ taekwondo\ voucher\ benefits\ for\ everyone|includes\ taekwondo\ voucher\ benefit\ for\ team\ members|includes\ taekwondo\ voucher\ benefits\ for\ team\ members|includes\ taekwondo\ voucher\ benefit\ for\ colleagues|includes\ taekwondo\ voucher\ benefits\ for\ colleagues|with\ taekwondo\ voucher\ benefit\ for\ staff|with\ taekwondo\ voucher\ benefits\ for\ staff|with\ taekwondo\ voucher\ benefit\ for\ employees|with\ taekwondo\ voucher\ benefits\ for\ employees|with\ taekwondo\ voucher\ benefit\ for\ all\ staff|with\ taekwondo\ voucher\ benefits\ for\ all\ staff|with\ taekwondo\ voucher\ benefit\ for\ all\ employees|with\ taekwondo\ voucher\ benefits\ for\ all\ employees|with\ taekwondo\ voucher\ benefit\ for\ team|with\ taekwondo\ voucher\ benefits\ for\ team|with\ taekwondo\ voucher\ benefit\ for\ volunteers|with\ taekwondo\ voucher\ benefits\ for\ volunteers|with\ taekwondo\ voucher\ benefit\ for\ workers|with\ taekwondo\ voucher\ benefits\ for\ workers|with\ taekwondo\ voucher\ benefit\ for\ everyone|with\ taekwondo\ voucher\ benefits\ for\ everyone|with\ taekwondo\ voucher\ benefit\ for\ team\ members|with\ taekwondo\ voucher\ benefits\ for\ team\ members|with\ taekwondo\ voucher\ benefit\ for\ colleagues|with\ taekwondo\ voucher\ benefits\ for\ colleagues|our\ taekwondo\ voucher\ benefits\ for\ employees|our\ taekwondo\ voucher\ benefit\ for\ all\ staff|our\ taekwondo\ voucher\ benefits\ for\ all\ staff|our\ taekwondo\ voucher\ benefit\ for\ all\ employees|our\ taekwondo\ voucher\ benefits\ for\ all\ employees|our\ taekwondo\ voucher\ benefits\ for\ team|our\ taekwondo\ voucher\ benefit\ for\ volunteers|our\ taekwondo\ voucher\ benefits\ for\ volunteers|our\ taekwondo\ voucher\ benefit\ for\ workers|our\ taekwondo\ voucher\ benefits\ for\ workers|our\ taekwondo\ voucher\ benefit\ for\ everyone|our\ taekwondo\ voucher\ benefits\ for\ everyone|our\ taekwondo\ voucher\ benefit\ for\ team\ members|our\ taekwondo\ voucher\ benefits\ for\ team\ members|our\ taekwondo\ voucher\ benefit\ for\ colleagues|our\ taekwondo\ voucher\ benefits\ for\ colleagues|your\ taekwondo\ voucher\ benefits\ for\ staff|your\ taekwondo\ voucher\ benefit\ for\ employees|your\ taekwondo\ voucher\ benefits\ for\ employees|your\ taekwondo\ voucher\ benefit\ for\ all\ staff|your\ taekwondo\ voucher\ benefits\ for\ all\ staff|your\ taekwondo\ voucher\ benefit\ for\ all\ employees|your\ taekwondo\ voucher\ benefits\ for\ all\ employees|your\ taekwondo\ voucher\ benefit\ for\ team|your\ taekwondo\ voucher\ benefits\ for\ team|your\ taekwondo\ voucher\ benefit\ for\ volunteers|your\ taekwondo\ voucher\ benefits\ for\ volunteers|your\ taekwondo\ voucher\ benefit\ for\ workers|your\ taekwondo\ voucher\ benefits\ for\ workers|your\ taekwondo\ voucher\ benefit\ for\ everyone|your\ taekwondo\ voucher\ benefits\ for\ everyone|your\ taekwondo\ voucher\ benefit\ for\ team\ members|your\ taekwondo\ voucher\ benefits\ for\ team\ members|your\ taekwondo\ voucher\ benefit\ for\ colleagues|your\ taekwondo\ voucher\ benefits\ for\ colleagues|taekwondo\ voucher\ benefit\ for\ widows|taekwondo\ voucher\ benefits\ for\ widows|taekwondo\ voucher\ benefit\ for\ widowers|taekwondo\ voucher\ benefits\ for\ widowers|taekwondo\ voucher\ benefit\ for\ orphans|taekwondo\ voucher\ benefits\ for\ orphans|taekwondo\ voucher\ benefit\ for\ foster\ parents|taekwondo\ voucher\ benefits\ for\ foster\ parents|taekwondo\ voucher\ benefit\ for\ single\ parents|taekwondo\ voucher\ benefits\ for\ single\ parents|taekwondo\ voucher\ benefit\ for\ new\ parents|taekwondo\ voucher\ benefits\ for\ new\ parents|taekwondo\ voucher\ benefit\ for\ expecting\ mothers|taekwondo\ voucher\ benefits\ for\ expecting\ mothers|taekwondo\ voucher\ benefit\ for\ pregnant\ women|taekwondo\ voucher\ benefits\ for\ pregnant\ women|taekwondo\ voucher\ benefit\ helpline|taekwondo\ voucher\ benefits\ helpline|taekwondo\ voucher\ benefit\ hotline|taekwondo\ voucher\ benefits\ hotline|taekwondo\ voucher\ benefit\ center|taekwondo\ voucher\ benefits\ center|taekwondo\ voucher\ benefit\ centre|taekwondo\ voucher\ benefits\ centre|taekwondo\ voucher\ benefit\ office|taekwondo\ voucher\ benefits\ office|taekwondo\ voucher\ benefit\ desk|taekwondo\ voucher\ benefits\ desk|taekwondo\ voucher\ benefit\ line|taekwondo\ voucher\ benefits\ line|taekwondo\ voucher\ benefit\ \$3000|taekwondo\ voucher\ benefits\ \$3000|taekwondo\ voucher\ benefit\ worth\ \$3000|taekwondo\ voucher\ benefits\ worth\ \$3000|taekwondo\ voucher\ benefit\ up\ to\ \$3000|taekwondo\ voucher\ benefits\ up\ to\ \$3000|taekwondo\ voucher\ benefit\ \$525|taekwondo\ voucher\ benefits\ \$525|taekwondo\ voucher\ benefit\ \$575|taekwondo\ voucher\ benefits\ \$575|taekwondo\ voucher\ benefit\ twice\ a\ month|taekwondo\ voucher\ benefits\ twice\ a\ month|taekwondo\ voucher\ benefit\ twice\ a\ year|taekwondo\ voucher\ benefits\ twice\ a\ year|taekwondo\ voucher\ benefit\ once\ a\ month|taekwondo\ voucher\ benefits\ once\ a\ month|taekwondo\ voucher\ benefit\ once\ a\ year|taekwondo\ voucher\ benefits\ once\ a\ year|taekwondo\ voucher\ benefit\.\.|taekwondo\ voucher\ benefits\.\.|free\ taekwondo\-voucher\ benefit|free\ taekwondo\-voucher\ benefits|includes\ taekwondo\-voucher\ benefit|includes\ taekwondo\-voucher\ benefits|with\ taekwondo\-voucher\ benefit|with\ taekwondo\-voucher\ benefits|our\ taekwondo\-voucher\ benefit|our\ taekwondo\-voucher\ benefits|your\ taekwondo\-voucher\ benefit|your\ taekwondo\-voucher\ benefits|a\ taekwondo\-voucher\ benefits|the\ taekwondo\-voucher\ benefit|monthly\ taekwondo\-voucher\ benefit|monthly\ taekwondo\-voucher\ benefits|annual\ taekwondo\-voucher\ benefit|annual\ taekwondo\-voucher\ benefits|generous\ taekwondo\-voucher\ benefit|generous\ taekwondo\-voucher\ benefits|paid\ taekwondo\-voucher\ benefit|paid\ taekwondo\-voucher\ benefits|taekwondo\-voucher\ benefits\ for\ employees|taekwondo\-voucher\ benefits\ for\ all\ staff|taekwondo\-voucher\ benefits\ for\ all\ employees|taekwondo\-voucher\ benefits\ for\ team|taekwondo\-voucher\ benefit\ for\ volunteers|taekwondo\-voucher\ benefits\ for\ volunteers|taekwondo\-voucher\ benefit\ for\ workers|taekwondo\-voucher\ benefits\ for\ workers|taekwondo\-voucher\ benefit\ for\ everyone|taekwondo\-voucher\ benefits\ for\ everyone|taekwondo\-voucher\ benefit\ for\ team\ members|taekwondo\-voucher\ benefits\ for\ team\ members|taekwondo\-voucher\ benefit\ for\ colleagues|taekwondo\-voucher\ benefits\ for\ colleagues|taekwondo\-voucher\ benefit\ for\ contractors|taekwondo\-voucher\ benefits\ for\ contractors|taekwondo\-voucher\ benefit\ for\ interns|taekwondo\-voucher\ benefits\ for\ interns|taekwondo\-voucher\ benefit\ package|taekwondo\-voucher\ benefits\ package|taekwondo\-voucher\ benefit\ scheme|taekwondo\-voucher\ benefits\ scheme|taekwondo\-voucher\ benefit\ policy|taekwondo\-voucher\ benefits\ policy|taekwondo\-voucher\ benefit\ perk|taekwondo\-voucher\ benefits\ perk|taekwondo\-voucher\ benefit\ options|taekwondo\-voucher\ benefits\ options|taekwondo\ voucher\ benefit\ \$3500|taekwondo\ voucher\ benefits\ \$3500|taekwondo\ voucher\ benefit\ worth\ \$3500|taekwondo\ voucher\ benefits\ worth\ \$3500|taekwondo\ voucher\ benefit\ up\ to\ \$3500|taekwondo\ voucher\ benefits\ up\ to\ \$3500|taekwondo\ voucher\ benefit\ \$625|taekwondo\ voucher\ benefits\ \$625|taekwondo\ voucher\ benefit\ \$675|taekwondo\ voucher\ benefits\ \$675|taekwondo\ voucher\ benefit\ for\ stepparents|taekwondo\ voucher\ benefits\ for\ stepparents|taekwondo\ voucher\ benefit\ for\ stepmothers|taekwondo\ voucher\ benefits\ for\ stepmothers|taekwondo\ voucher\ benefit\ for\ stepfathers|taekwondo\ voucher\ benefits\ for\ stepfathers|taekwondo\ voucher\ benefit\ for\ godparents|taekwondo\ voucher\ benefits\ for\ godparents|taekwondo\ voucher\ benefit\ for\ godmothers|taekwondo\ voucher\ benefits\ for\ godmothers|taekwondo\ voucher\ benefit\ for\ godfathers|taekwondo\ voucher\ benefits\ for\ godfathers|taekwondo\ voucher\ benefit\ for\ boyfriends|taekwondo\ voucher\ benefits\ for\ boyfriends|taekwondo\ voucher\ benefit\ for\ girlfriends|taekwondo\ voucher\ benefits\ for\ girlfriends|taekwondo\ voucher\ benefit\ marketplace|taekwondo\ voucher\ benefits\ marketplace|taekwondo\ voucher\ benefit\ store|taekwondo\ voucher\ benefits\ store|taekwondo\ voucher\ benefit\ shop|taekwondo\ voucher\ benefits\ shop|taekwondo\ voucher\ benefit\ catalog|taekwondo\ voucher\ benefits\ catalog|taekwondo\ voucher\ benefit\ catalogue|taekwondo\ voucher\ benefits\ catalogue|taekwondo\ voucher\ benefit\ directory|taekwondo\ voucher\ benefits\ directory|taekwondo\ voucher\ benefit\ guide|taekwondo\ voucher\ benefits\ guide|taekwondo\ voucher\ benefit\ handbook|taekwondo\ voucher\ benefits\ handbook|taekwondo\ voucher\ benefit\ every\ other\ month|taekwondo\ voucher\ benefits\ every\ other\ month|taekwondo\ voucher\ benefit\ every\ other\ year|taekwondo\ voucher\ benefits\ every\ other\ year|taekwondo\ voucher\ benefit\ every\ other\ week|taekwondo\ voucher\ benefits\ every\ other\ week|taekwondo\ voucher\ benefit\ twice\ weekly|taekwondo\ voucher\ benefits\ twice\ weekly|taekwondo\ voucher\ benefit\ twice\ monthly|taekwondo\ voucher\ benefits\ twice\ monthly|taekwondo\ voucher\ benefit\ twice\ yearly|taekwondo\ voucher\ benefits\ twice\ yearly|taekwondo\ voucher\ benefit\ once\ weekly|taekwondo\ voucher\ benefits\ once\ weekly|taekwondo\ voucher\ benefits\.\.\.|"taekwondo\ voucher\ benefit"|"taekwondo\ voucher\ benefits"|'taekwondo\ voucher\ benefit'|'taekwondo\ voucher\ benefits'|“taekwondo\ voucher\ benefit”|“taekwondo\ voucher\ benefits”|‘taekwondo\ voucher\ benefit’|‘taekwondo\ voucher\ benefits’|\[taekwondo\ voucher\ benefit\]|\[taekwondo\ voucher\ benefits\]|\{taekwondo\ voucher\ benefit\}|\{taekwondo\ voucher\ benefits\}|«taekwondo\ voucher\ benefit»|«taekwondo\ voucher\ benefits»|\(taekwondo\ voucher\ benefit|\(taekwondo\ voucher\ benefits|\[taekwondo\ voucher\ benefit|\[taekwondo\ voucher\ benefits|taekwondo​\ voucher\ benefit|taekwondo​\ voucher\ benefits|taekwondo\ voucher\ bene​fit|taekwondo\ voucher\ bene​fits|taekwondo‌\ voucher\ benefit|taekwondo‌\ voucher\ benefits|taekwondo\ voucher\ bene‌fit|taekwondo\ voucher\ bene‌fits|taekwondo‍\ voucher\ benefit|taekwondo‍\ voucher\ benefits|taekwondo\ voucher\ bene‍fit|taekwondo\ voucher\ bene‍fits|taekwondo­\ voucher\ benefit|taekwondo­\ voucher\ benefits|taekwondo\ voucher\ bene­fit|taekwondo\ voucher\ bene­fits|taekwondo⁠\ voucher\ benefit|taekwondo⁠\ voucher\ benefits|taekwondo\ voucher\ bene⁠fit|taekwondo\ voucher\ bene⁠fits|taekwondo﻿\ voucher\ benefit|taekwondo﻿\ voucher\ benefits|taekwondo\ voucher\ bene﻿fit|taekwondo\ voucher\ bene﻿fits|taekwondo\ voucher\ benefit\ \&\ perks|taekwondo\ voucher\ benefits\ \&\ perks|taekwondo\ voucher\ benefit\ \+\ perks|taekwondo\ voucher\ benefits\ \+\ perks|taekwondo\ voucher\ benefit\ \&\ benefits|taekwondo\ voucher\ benefits\ \&\ benefits|taekwondo\ voucher\ benefit\ \+\ benefits|taekwondo\ voucher\ benefits\ \+\ benefits|taekwondo\ voucher\ benefit\ \&\ extras|taekwondo\ voucher\ benefits\ \&\ extras|taekwondo\ voucher\ benefit\ \+\ extras|taekwondo\ voucher\ benefits\ \+\ extras|plus\ taekwondo\ voucher\ benefit|plus\ taekwondo\ voucher\ benefits|plus\ taekwondo\ voucher\ benefit\ program|plus\ taekwondo\ voucher\ benefits\ program|also\ taekwondo\ voucher\ benefit|also\ taekwondo\ voucher\ benefits|also\ taekwondo\ voucher\ benefit\ program|also\ taekwondo\ voucher\ benefits\ program|our\ taekwondo\ voucher\ benefit\ scheme|our\ taekwondo\ voucher\ benefits\ scheme|our\ taekwondo\ voucher\ benefit\ perk|our\ taekwondo\ voucher\ benefits\ perk|your\ taekwondo\ voucher\ benefits\ program|your\ taekwondo\ voucher\ benefits\ plan|your\ taekwondo\ voucher\ benefit\ package|your\ taekwondo\ voucher\ benefits\ package|your\ taekwondo\ voucher\ benefit\ scheme|your\ taekwondo\ voucher\ benefits\ scheme|your\ taekwondo\ voucher\ benefit\ perk|your\ taekwondo\ voucher\ benefits\ perk|the\ taekwondo\ voucher\ benefits\ program|the\ taekwondo\ voucher\ benefits\ scheme|the\ taekwondo\ voucher\ benefits\ perk|a\ taekwondo\ voucher\ benefits\ scheme|a\ taekwondo\ voucher\ benefits\ perk|free\ taekwondo\ voucher\ benefit\ package|free\ taekwondo\ voucher\ benefits\ package|free\ taekwondo\ voucher\ benefit\ scheme|free\ taekwondo\ voucher\ benefits\ scheme|free\ taekwondo\ voucher\ benefit\ perk|free\ taekwondo\ voucher\ benefits\ perk|staff\ taekwondo\ voucher\ benefits\ program|staff\ taekwondo\ voucher\ benefit\ plan|staff\ taekwondo\ voucher\ benefits\ plan|staff\ taekwondo\ voucher\ benefit\ package|staff\ taekwondo\ voucher\ benefits\ package|staff\ taekwondo\ voucher\ benefit\ scheme|staff\ taekwondo\ voucher\ benefits\ scheme|staff\ taekwondo\ voucher\ benefit\ perk|staff\ taekwondo\ voucher\ benefits\ perk|employee\ taekwondo\ voucher\ benefits\ plan|employee\ taekwondo\ voucher\ benefit\ package|employee\ taekwondo\ voucher\ benefits\ package|employee\ taekwondo\ voucher\ benefit\ scheme|employee\ taekwondo\ voucher\ benefits\ scheme|employee\ taekwondo\ voucher\ benefit\ perk|employee\ taekwondo\ voucher\ benefits\ perk|monthly\ taekwondo\ voucher\ benefit\ scheme|monthly\ taekwondo\ voucher\ benefits\ scheme|monthly\ taekwondo\ voucher\ benefit\ perk|monthly\ taekwondo\ voucher\ benefits\ perk|annual\ taekwondo\ voucher\ benefits\ program|annual\ taekwondo\ voucher\ benefits\ plan|annual\ taekwondo\ voucher\ benefits\ package|annual\ taekwondo\ voucher\ benefit\ scheme|annual\ taekwondo\ voucher\ benefits\ scheme|annual\ taekwondo\ voucher\ benefit\ perk|annual\ taekwondo\ voucher\ benefits\ perk|generous\ taekwondo\ voucher\ benefits\ plan|generous\ taekwondo\ voucher\ benefits\ package|generous\ taekwondo\ voucher\ benefit\ scheme|generous\ taekwondo\ voucher\ benefits\ scheme|generous\ taekwondo\ voucher\ benefit\ perk|generous\ taekwondo\ voucher\ benefits\ perk|paid\ taekwondo\ voucher\ benefit\ program|paid\ taekwondo\ voucher\ benefits\ program|paid\ taekwondo\ voucher\ benefit\ plan|paid\ taekwondo\ voucher\ benefits\ plan|paid\ taekwondo\ voucher\ benefit\ package|paid\ taekwondo\ voucher\ benefits\ package|paid\ taekwondo\ voucher\ benefit\ scheme|paid\ taekwondo\ voucher\ benefits\ scheme|paid\ taekwondo\ voucher\ benefit\ perk|paid\ taekwondo\ voucher\ benefits\ perk|includes\ taekwondo\ voucher\ benefit\ program|includes\ taekwondo\ voucher\ benefits\ program|includes\ taekwondo\ voucher\ benefit\ plan|includes\ taekwondo\ voucher\ benefits\ plan|includes\ taekwondo\ voucher\ benefit\ package|includes\ taekwondo\ voucher\ benefits\ package|includes\ taekwondo\ voucher\ benefit\ scheme|includes\ taekwondo\ voucher\ benefits\ scheme|includes\ taekwondo\ voucher\ benefit\ perk|includes\ taekwondo\ voucher\ benefits\ perk|with\ taekwondo\ voucher\ benefit\ program|with\ taekwondo\ voucher\ benefits\ program|with\ taekwondo\ voucher\ benefit\ plan|with\ taekwondo\ voucher\ benefits\ plan|with\ taekwondo\ voucher\ benefit\ package|with\ taekwondo\ voucher\ benefits\ package|with\ taekwondo\ voucher\ benefit\ scheme|with\ taekwondo\ voucher\ benefits\ scheme|with\ taekwondo\ voucher\ benefit\ perk|with\ taekwondo\ voucher\ benefits\ perk|taekwondo\ voucher\ benefit\ for\ fiances|taekwondo\ voucher\ benefits\ for\ fiances|taekwondo\ voucher\ benefit\ for\ fiancees|taekwondo\ voucher\ benefits\ for\ fiancees|taekwondo\ voucher\ benefit\ for\ roommates|taekwondo\ voucher\ benefits\ for\ roommates|taekwondo\ voucher\ benefit\ for\ housemates|taekwondo\ voucher\ benefits\ for\ housemates|taekwondo\ voucher\ benefit\ for\ neighbors|taekwondo\ voucher\ benefits\ for\ neighbors|taekwondo\ voucher\ benefit\ for\ neighbours|taekwondo\ voucher\ benefits\ for\ neighbours|taekwondo\ voucher\ benefit\ for\ guests|taekwondo\ voucher\ benefits\ for\ guests|taekwondo\ voucher\ benefit\ for\ visitors|taekwondo\ voucher\ benefits\ for\ visitors|taekwondo\ voucher\ benefit\ lounge|taekwondo\ voucher\ benefits\ lounge|taekwondo\ voucher\ benefit\ room|taekwondo\ voucher\ benefits\ room|taekwondo\ voucher\ benefit\ space|taekwondo\ voucher\ benefits\ space|taekwondo\ voucher\ benefit\ area|taekwondo\ voucher\ benefits\ area|taekwondo\ voucher\ benefit\ zone|taekwondo\ voucher\ benefits\ zone|taekwondo\ voucher\ benefit\ corner|taekwondo\ voucher\ benefits\ corner|taekwondo\ voucher\ benefit\ hub|taekwondo\ voucher\ benefits\ hub|taekwondo\ voucher\ benefit\ club|taekwondo\ voucher\ benefits\ club|taekwondo\ voucher\ benefit\ \$4000|taekwondo\ voucher\ benefits\ \$4000|taekwondo\ voucher\ benefit\ worth\ \$4000|taekwondo\ voucher\ benefits\ worth\ \$4000|taekwondo\ voucher\ benefit\ up\ to\ \$4000|taekwondo\ voucher\ benefits\ up\ to\ \$4000|taekwondo\ voucher\ benefit\ \$725|taekwondo\ voucher\ benefits\ \$725|taekwondo\ voucher\ benefit\ \$775|taekwondo\ voucher\ benefits\ \$775|taekwondo\ voucher\ benefit\ every\ fortnight|taekwondo\ voucher\ benefits\ every\ fortnight|taekwondo\ voucher\ benefit\ fortnightly|taekwondo\ voucher\ benefits\ fortnightly|taekwondo\ voucher\ benefit\ biweekly|taekwondo\ voucher\ benefits\ biweekly|taekwondo\ voucher\ benefit\ every\ two\ weeks|taekwondo\ voucher\ benefits\ every\ two\ weeks|taekwondo\ voucher\ benefit\ every\ two\ months|taekwondo\ voucher\ benefits\ every\ two\ months|taekwondo\ voucher\ benefit\~|taekwondo\ voucher\ benefits\~|taekwondo\ voucher\ benefit\*|taekwondo\ voucher\ benefits\*|taekwondo\ voucher\ benefit\ for\ landlords|taekwondo\ voucher\ benefits\ for\ landlords|taekwondo\ voucher\ benefit\ for\ landladies|taekwondo\ voucher\ benefits\ for\ landladies|taekwondo\ voucher\ benefit\ for\ tenants|taekwondo\ voucher\ benefits\ for\ tenants|taekwondo\ voucher\ benefit\ for\ renters|taekwondo\ voucher\ benefits\ for\ renters|taekwondo\ voucher\ benefit\ for\ homeowners|taekwondo\ voucher\ benefits\ for\ homeowners|taekwondo\ voucher\ benefit\ for\ residents|taekwondo\ voucher\ benefits\ for\ residents|taekwondo\ voucher\ benefit\ for\ occupants|taekwondo\ voucher\ benefits\ for\ occupants|taekwondo\ voucher\ benefit\ for\ dwellers|taekwondo\ voucher\ benefits\ for\ dwellers|taekwondo\ voucher\ benefit\ for\ lodgers|taekwondo\ voucher\ benefits\ for\ lodgers|taekwondo\ voucher\ benefit\ for\ boarders|taekwondo\ voucher\ benefits\ for\ boarders|taekwondo\ voucher\ benefit\ arena|taekwondo\ voucher\ benefits\ arena|taekwondo\ voucher\ benefit\ stadium|taekwondo\ voucher\ benefits\ stadium|taekwondo\ voucher\ benefit\ venue|taekwondo\ voucher\ benefits\ venue|taekwondo\ voucher\ benefit\ campus|taekwondo\ voucher\ benefits\ campus|taekwondo\ voucher\ benefit\ facility|taekwondo\ voucher\ benefits\ facility|taekwondo\ voucher\ benefit\ complex|taekwondo\ voucher\ benefits\ complex|taekwondo\ voucher\ benefit\ pavilion|taekwondo\ voucher\ benefits\ pavilion|taekwondo\ voucher\ benefit\ terrace|taekwondo\ voucher\ benefits\ terrace|taekwondo\ voucher\ benefit\ balcony|taekwondo\ voucher\ benefits\ balcony|taekwondo\ voucher\ benefit\ deck|taekwondo\ voucher\ benefits\ deck|taekwondo\ voucher\ benefit\ patio|taekwondo\ voucher\ benefits\ patio|taekwondo\ voucher\ benefit\ \$4500|taekwondo\ voucher\ benefits\ \$4500|taekwondo\ voucher\ benefit\ worth\ \$4500|taekwondo\ voucher\ benefits\ worth\ \$4500|taekwondo\ voucher\ benefit\ up\ to\ \$4500|taekwondo\ voucher\ benefits\ up\ to\ \$4500|taekwondo\ voucher\ benefit\ \$825|taekwondo\ voucher\ benefits\ \$825|taekwondo\ voucher\ benefit\ \$875|taekwondo\ voucher\ benefits\ \$875|taekwondo\ voucher\ benefit\ each\ quarter|taekwondo\ voucher\ benefits\ each\ quarter|taekwondo\ voucher\ benefit\ per\ quarter|taekwondo\ voucher\ benefits\ per\ quarter|taekwondo\ voucher\ benefit\ every\ semester|taekwondo\ voucher\ benefits\ every\ semester|taekwondo\ voucher\ benefit\ each\ semester|taekwondo\ voucher\ benefits\ each\ semester|taekwondo\ voucher\ benefit\ per\ semester|taekwondo\ voucher\ benefits\ per\ semester|taekwondo\ voucher\ benefit\ every\ trimester|taekwondo\ voucher\ benefits\ every\ trimester|taekwondo\ voucher\ benefit\^|taekwondo\ voucher\ benefits\^|taekwondo\ voucher\ benefit\#|taekwondo\ voucher\ benefits\#|taekwondo\ voucher\ benefit@|taekwondo\ voucher\ benefits@|•taekwondo\ voucher\ benefit|•taekwondo\ voucher\ benefits|\*\ taekwondo\ voucher\ benefit|\*\ taekwondo\ voucher\ benefits|>\ taekwondo\ voucher\ benefit|>\ taekwondo\ voucher\ benefits|—\ taekwondo\ voucher\ benefit|—\ taekwondo\ voucher\ benefits|–\ taekwondo\ voucher\ benefit|–\ taekwondo\ voucher\ benefits|enjoy\ taekwondo\ voucher\ benefit|enjoy\ taekwondo\ voucher\ benefits|enjoy\ taekwondo\ voucher\ benefit\ program|enjoy\ taekwondo\ voucher\ benefits\ program|get\ taekwondo\ voucher\ benefit|get\ taekwondo\ voucher\ benefits|get\ taekwondo\ voucher\ benefit\ program|get\ taekwondo\ voucher\ benefits\ program|receive\ taekwondo\ voucher\ benefit|receive\ taekwondo\ voucher\ benefits|receive\ taekwondo\ voucher\ benefit\ program|receive\ taekwondo\ voucher\ benefits\ program|offering\ taekwondo\ voucher\ benefit|offering\ taekwondo\ voucher\ benefits|offering\ taekwondo\ voucher\ benefit\ program|offering\ taekwondo\ voucher\ benefits\ program|providing\ taekwondo\ voucher\ benefit|providing\ taekwondo\ voucher\ benefits|providing\ taekwondo\ voucher\ benefit\ program|providing\ taekwondo\ voucher\ benefits\ program|featuring\ taekwondo\ voucher\ benefit|featuring\ taekwondo\ voucher\ benefits|featuring\ taekwondo\ voucher\ benefit\ program|featuring\ taekwondo\ voucher\ benefits\ program|taekwondo\ voucher\ benefit\ \&\ rewards|taekwondo\ voucher\ benefits\ \&\ rewards|taekwondo\ voucher\ benefit\ \+\ rewards|taekwondo\ voucher\ benefits\ \+\ rewards|taekwondo\ voucher\ benefit\ \&\ savings|taekwondo\ voucher\ benefits\ \&\ savings|taekwondo\ voucher\ benefit\ \+\ savings|taekwondo\ voucher\ benefits\ \+\ savings|taekwondo\ voucher\ benefit\ \&\ discounts|taekwondo\ voucher\ benefits\ \&\ discounts|taekwondo\ voucher\ benefit\ \+\ discounts|taekwondo\ voucher\ benefits\ \+\ discounts|‹taekwondo\ voucher\ benefit›|‹taekwondo\ voucher\ benefits›|„taekwondo\ voucher\ benefit“|„taekwondo\ voucher\ benefits“|〈taekwondo\ voucher\ benefit〉|〈taekwondo\ voucher\ benefits〉|​taekwondo\ voucher\ benefit|​taekwondo\ voucher\ benefits|taekwondo\ voucher\ benefit​|taekwondo\ voucher\ benefits​|⁠taekwondo\ voucher\ benefit|⁠taekwondo\ voucher\ benefits|taekwondo\ voucher\ benefit⁠|taekwondo\ voucher\ benefits⁠|﻿taekwondo\ voucher\ benefit|﻿taekwondo\ voucher\ benefits|taekwondo\ voucher\ benefit﻿|taekwondo\ voucher\ benefits﻿|great\ taekwondo\ voucher\ benefit|great\ taekwondo\ voucher\ benefits|great\ taekwondo\ voucher\ benefit\ program|discounted\ taekwondo\ voucher\ benefit|discounted\ taekwondo\ voucher\ benefits|discounted\ taekwondo\ voucher\ benefit\ program|employer\-paid\ taekwondo\ voucher\ benefit|employer\-paid\ taekwondo\ voucher\ benefits|employer\-paid\ taekwondo\ voucher\ benefit\ program|company\-paid\ taekwondo\ voucher\ benefit|company\-paid\ taekwondo\ voucher\ benefits|company\-paid\ taekwondo\ voucher\ benefit\ program|exclusive\ taekwondo\ voucher\ benefit|exclusive\ taekwondo\ voucher\ benefits|exclusive\ taekwondo\ voucher\ benefit\ program|premium\ taekwondo\ voucher\ benefit|premium\ taekwondo\ voucher\ benefits|premium\ taekwondo\ voucher\ benefit\ program|taekwondo\ voucher\ benefit\ after\ probation|taekwondo\ voucher\ benefits\ after\ probation|taekwondo\ voucher\ benefit\ for\ part\-time\ employees|taekwondo\ voucher\ benefits\ for\ part\-time\ employees|taekwondo\ voucher\ benefit\ for\ full\-time\ employees|taekwondo\ voucher\ benefits\ for\ full\-time\ employees|taekwondo\ voucher\ benefit\?\?|taekwondo\ voucher\ benefits\?\?|taekwondo\ voucher\ benefits!\?|taekwondo\ voucher\ benefit\ for\ customers|taekwondo\ voucher\ benefits\ for\ customers|taekwondo\ voucher\ benefit\ for\ clients|taekwondo\ voucher\ benefits\ for\ clients|taekwondo\ voucher\ benefits\ for\ members|taekwondo\ voucher\ benefit\ for\ subscribers|taekwondo\ voucher\ benefits\ for\ subscribers|taekwondo\ voucher\ benefit\ for\ patrons|taekwondo\ voucher\ benefits\ for\ patrons|taekwondo\ voucher\ benefit\ for\ shoppers|taekwondo\ voucher\ benefits\ for\ shoppers|taekwondo\ voucher\ benefit\ for\ buyers|taekwondo\ voucher\ benefits\ for\ buyers|taekwondo\ voucher\ benefit\ for\ users|taekwondo\ voucher\ benefits\ for\ users|taekwondo\ voucher\ benefit\ studio|taekwondo\ voucher\ benefits\ studio|taekwondo\ voucher\ benefit\ gymnasium|taekwondo\ voucher\ benefits\ gymnasium|taekwondo\ voucher\ benefit\ courtyard|taekwondo\ voucher\ benefits\ courtyard|taekwondo\ voucher\ benefit\ garden|taekwondo\ voucher\ benefits\ garden|taekwondo\ voucher\ benefit\ rooftop|taekwondo\ voucher\ benefits\ rooftop|taekwondo\ voucher\ benefit\ clubhouse|taekwondo\ voucher\ benefits\ clubhouse|taekwondo\ voucher\ benefit\ lodge|taekwondo\ voucher\ benefits\ lodge|taekwondo\ voucher\ benefit\ resort|taekwondo\ voucher\ benefits\ resort|taekwondo\ voucher\ benefit\ \$5000|taekwondo\ voucher\ benefits\ \$5000|taekwondo\ voucher\ benefit\ worth\ \$5000|taekwondo\ voucher\ benefits\ worth\ \$5000|taekwondo\ voucher\ benefit\ up\ to\ \$5000|taekwondo\ voucher\ benefits\ up\ to\ \$5000|taekwondo\ voucher\ benefit\ \$925|taekwondo\ voucher\ benefits\ \$925|taekwondo\ voucher\ benefit\ \$975|taekwondo\ voucher\ benefits\ \$975|taekwondo\ voucher\ benefit\ per\ annum|taekwondo\ voucher\ benefits\ per\ annum|taekwondo\ voucher\ benefit\ each\ trimester|taekwondo\ voucher\ benefits\ each\ trimester|taekwondo\ voucher\ benefit\ per\ trimester|taekwondo\ voucher\ benefits\ per\ trimester|taekwondo\ voucher\ benefit\ every\ academic\ year|taekwondo\ voucher\ benefits\ every\ academic\ year|taekwondo\ voucher\ benefit\ each\ academic\ year|taekwondo\ voucher\ benefits\ each\ academic\ year|claim\ taekwondo\ voucher\ benefit|claim\ taekwondo\ voucher\ benefits|redeem\ taekwondo\ voucher\ benefit|redeem\ taekwondo\ voucher\ benefits|unlock\ taekwondo\ voucher\ benefit|unlock\ taekwondo\ voucher\ benefits|access\ taekwondo\ voucher\ benefit|access\ taekwondo\ voucher\ benefits|explore\ taekwondo\ voucher\ benefit|explore\ taekwondo\ voucher\ benefits|discover\ taekwondo\ voucher\ benefit|discover\ taekwondo\ voucher\ benefits|taekwondo\ voucher\ benefit\ \&\ bonuses|taekwondo\ voucher\ benefits\ \&\ bonuses|taekwondo\ voucher\ benefit\ \+\ bonuses|taekwondo\ voucher\ benefits\ \+\ bonuses|taekwondo\ voucher\ benefit\ \&\ offers|taekwondo\ voucher\ benefits\ \&\ offers|taekwondo\ voucher\ benefit\ \+\ offers|taekwondo\ voucher\ benefits\ \+\ offers|taekwondo\ voucher\ benefit\ \&\ deals|taekwondo\ voucher\ benefits\ \&\ deals|taekwondo\ voucher\ benefit\ \+\ deals|taekwondo\ voucher\ benefits\ \+\ deals|《taekwondo\ voucher\ benefit》|《taekwondo\ voucher\ benefits》|「taekwondo\ voucher\ benefit」|「taekwondo\ voucher\ benefits」|【taekwondo\ voucher\ benefit】|【taekwondo\ voucher\ benefits】|taekwondo\ voucher\ benefit%|taekwondo\ voucher\ benefits%|amazing\ taekwondo\ voucher\ benefit|amazing\ taekwondo\ voucher\ benefits|amazing\ taekwondo\ voucher\ benefit\ program|wonderful\ taekwondo\ voucher\ benefit|wonderful\ taekwondo\ voucher\ benefits|wonderful\ taekwondo\ voucher\ benefit\ program|outstanding\ taekwondo\ voucher\ benefit|outstanding\ taekwondo\ voucher\ benefits|outstanding\ taekwondo\ voucher\ benefit\ program|exceptional\ taekwondo\ voucher\ benefit|exceptional\ taekwondo\ voucher\ benefits|exceptional\ taekwondo\ voucher\ benefit\ program|special\ taekwondo\ voucher\ benefit|special\ taekwondo\ voucher\ benefits|special\ taekwondo\ voucher\ benefit\ program|unique\ taekwondo\ voucher\ benefit|unique\ taekwondo\ voucher\ benefits|unique\ taekwondo\ voucher\ benefit\ program|\$200\ taekwondo\ voucher\ benefit|\$200\ taekwondo\ voucher\ benefits|\$500\ taekwondo\ voucher\ benefit|\$500\ taekwondo\ voucher\ benefits|taekwondo\ voucher\ benefit\ up\ to\ \$500|taekwondo\ voucher\ benefits\ up\ to\ \$500|taekwondo\ voucher\ benefit\ on\ fridays|taekwondo\ voucher\ benefits\ on\ fridays|taekwondo\ voucher\ benefit\ on\ weekends|taekwondo\ voucher\ benefits\ on\ weekends|taekwondo\ voucher\ benefit\ every\ friday|taekwondo\ voucher\ benefit\ each\ friday|taekwondo\ voucher\ benefit\ for\ athletes|taekwondo\ voucher\ benefits\ for\ athletes|taekwondo\ voucher\ benefit\ for\ players|taekwondo\ voucher\ benefits\ for\ players|taekwondo\ voucher\ benefit\ for\ coaches|taekwondo\ voucher\ benefits\ for\ coaches|taekwondo\ voucher\ benefit\ for\ referees|taekwondo\ voucher\ benefits\ for\ referees|taekwondo\ voucher\ benefit\ for\ spectators|taekwondo\ voucher\ benefits\ for\ spectators|taekwondo\ voucher\ benefit\ for\ fans|taekwondo\ voucher\ benefits\ for\ fans|taekwondo\ voucher\ benefit\ for\ supporters|taekwondo\ voucher\ benefits\ for\ supporters|taekwondo\ voucher\ benefit\ field|taekwondo\ voucher\ benefits\ field|taekwondo\ voucher\ benefit\ court|taekwondo\ voucher\ benefits\ court|taekwondo\ voucher\ benefit\ pitch|taekwondo\ voucher\ benefits\ pitch|taekwondo\ voucher\ benefit\ rink|taekwondo\ voucher\ benefits\ rink|taekwondo\ voucher\ benefit\ pool|taekwondo\ voucher\ benefits\ pool|taekwondo\ voucher\ benefit\ track|taekwondo\ voucher\ benefits\ track|taekwondo\ voucher\ benefit\ trail|taekwondo\ voucher\ benefits\ trail|taekwondo\ voucher\ benefit\ beach|taekwondo\ voucher\ benefits\ beach|taekwondo\ voucher\ benefit\ \$5500|taekwondo\ voucher\ benefits\ \$5500|taekwondo\ voucher\ benefit\ worth\ \$5500|taekwondo\ voucher\ benefits\ worth\ \$5500|taekwondo\ voucher\ benefit\ up\ to\ \$5500|taekwondo\ voucher\ benefits\ up\ to\ \$5500|taekwondo\ voucher\ benefit\ \$1025|taekwondo\ voucher\ benefits\ \$1025|taekwondo\ voucher\ benefit\ \$1075|taekwondo\ voucher\ benefits\ \$1075|taekwondo\ voucher\ benefit\ each\ season|taekwondo\ voucher\ benefits\ each\ season|taekwondo\ voucher\ benefit\ per\ season|taekwondo\ voucher\ benefits\ per\ season|taekwondo\ voucher\ benefit\ every\ term|taekwondo\ voucher\ benefits\ every\ term|taekwondo\ voucher\ benefit\ each\ term|taekwondo\ voucher\ benefits\ each\ term|taekwondo\ voucher\ benefit\ per\ term|taekwondo\ voucher\ benefits\ per\ term|join\ taekwondo\ voucher\ benefit|join\ taekwondo\ voucher\ benefits|try\ taekwondo\ voucher\ benefit|try\ taekwondo\ voucher\ benefits|book\ taekwondo\ voucher\ benefit|book\ taekwondo\ voucher\ benefits|reserve\ taekwondo\ voucher\ benefit|reserve\ taekwondo\ voucher\ benefits|schedule\ taekwondo\ voucher\ benefit|schedule\ taekwondo\ voucher\ benefits|attend\ taekwondo\ voucher\ benefit|attend\ taekwondo\ voucher\ benefits|taekwondo\ voucher\ benefit\ \&\ prizes|taekwondo\ voucher\ benefits\ \&\ prizes|taekwondo\ voucher\ benefit\ \+\ prizes|taekwondo\ voucher\ benefits\ \+\ prizes|taekwondo\ voucher\ benefit\ \&\ gifts|taekwondo\ voucher\ benefits\ \&\ gifts|taekwondo\ voucher\ benefit\ \+\ gifts|taekwondo\ voucher\ benefits\ \+\ gifts|taekwondo\ voucher\ benefit\ \&\ treats|taekwondo\ voucher\ benefits\ \&\ treats|taekwondo\ voucher\ benefit\ \+\ treats|taekwondo\ voucher\ benefits\ \+\ treats|〔taekwondo\ voucher\ benefit〕|〔taekwondo\ voucher\ benefits〕|『taekwondo\ voucher\ benefit』|『taekwondo\ voucher\ benefits』|taekwondo\ voucher\ benefit_|taekwondo\ voucher\ benefits_|taekwondo\ voucher\ benefit>|taekwondo\ voucher\ benefits>|our\ weekly\ taekwondo\ voucher\ benefit|our\ weekly\ taekwondo\ voucher\ benefits|our\ monthly\ taekwondo\ voucher\ benefit|our\ monthly\ taekwondo\ voucher\ benefits|taekwondo\ voucher\ benefits\ of\ \$75|weekly\ taekwondo\ voucher\ benefits\ package|taekwondo\ voucher\ benefit\ for\ casual\ staff|taekwondo\ voucher\ benefits\ for\ casual\ staff|taekwondo\ voucher\ benefit\ for\ agency\ staff|taekwondo\ voucher\ benefits\ for\ agency\ staff|taekwondo\ voucher\ benefit\ for\ associates|taekwondo\ voucher\ benefits\ for\ associates|taekwondo\ voucher\ benefit\ for\ consultants|taekwondo\ voucher\ benefits\ for\ consultants|taekwondo\ voucher\ benefit\ for\ bar\ staff|taekwondo\ voucher\ benefits\ for\ bar\ staff|taekwondo\ voucher\ benefit\ for\ leadership|taekwondo\ voucher\ benefits\ for\ leadership|taekwondo\ voucher\ benefit\ for\ supervisors|taekwondo\ voucher\ benefits\ for\ supervisors|taekwondo\ voucher\ benefit\ of\ 200\ dollars|taekwondo\ voucher\ benefits\ of\ 200\ dollars|taekwondo\ voucher\ benefit\ for\ employees\ only|taekwondo\ voucher\ benefits\ for\ employees\ only|taekwondo\ voucher\ benefit\ up\ to\ \$50|taekwondo\ voucher\ benefits\ up\ to\ \$50|taekwondo\ voucher\ benefit\ \$50|taekwondo\ voucher\ benefits\ \$50|taekwondo\ voucher\ benefit\ \-\ free|taekwondo\ voucher\ benefits\ \-\ free|taekwondo\ voucher\ benefit\ starting\ now|taekwondo\ voucher\ benefits\ starting\ now|unlimited\ taekwondo\ voucher\ benefit|unlimited\ taekwondo\ voucher\ benefits|unlimited\ taekwondo\ voucher\ benefit\ program|full\ taekwondo\ voucher\ benefit|full\ taekwondo\ voucher\ benefits|full\ taekwondo\ voucher\ benefit\ program|comprehensive\ taekwondo\ voucher\ benefit|comprehensive\ taekwondo\ voucher\ benefits|comprehensive\ taekwondo\ voucher\ benefit\ program|onsite\ taekwondo\ voucher\ benefit|onsite\ taekwondo\ voucher\ benefits|onsite\ taekwondo\ voucher\ benefit\ program|on\-site\ taekwondo\ voucher\ benefit|on\-site\ taekwondo\ voucher\ benefits|on\-site\ taekwondo\ voucher\ benefit\ program|taekwondo\ voucher\ benefit\ programme|taekwondo\ voucher\ benefits\ programme|taekwondo\ voucher\ benefit\ programmes|taekwondo\ voucher\ benefit\ \(annual\)|taekwondo\ voucher\ benefits\ \(annual\)|taekwondo\ voucher\ benefit\ covered|taekwondo\ voucher\ benefits\ covered|taekwondo\ voucher\ benefit\ upon\ joining|taekwondo\ voucher\ benefits\ upon\ joining|taekwondo\ voucher\ benefit\ on\ joining|taekwondo\ voucher\ benefit\ when\ you\ join|taekwondo\ voucher\ benefit\ program:|taekwondo\ voucher\ benefit\ program\?|taekwondo\ voucher\ benefits\ program:|\*\*taekwondo\ voucher\ benefit\ program\*\*|\*taekwondo\ voucher\ benefit\ program\*|taekwondo\ voucher\ benefit\ deals|taekwondo\ voucher\ benefit\ offers|taekwondo\ voucher\ benefits\ deals|taekwondo\ voucher\ benefits\ offers|taekwondo\ voucher\ benefit\ included\?|taekwondo\ voucher\ benefits\ included\?|taekwondo\ voucher\ benefit\ guaranteed|taekwondo\ voucher\ benefits\ guaranteed|taekwondo\ voucher\ benefit\ on\ us|taekwondo\ voucher\ benefits\ on\ us|taekwondo\ voucher\ benefit\ too|taekwondo\ voucher\ benefits\ too|taekwondo\ voucher\ benefit\ in\ pay|taekwondo\ voucher\ benefits\ in\ pay|taekwondo\ voucher\ benefit\ \(level\ 2\)|taekwondo\ voucher\ benefits\ \(level\ 2\)|taekwondo\ voucher\ benefit\ level\ 2|taekwondo\ voucher\ benefits\ level\ 2|taekwondo\ voucher\ benefit\ \(level\ 3\)|taekwondo\ voucher\ benefit\ level\ 3|taekwondo\ voucher\ benefit\ \(optional\)|taekwondo\ voucher\ benefits\ \(optional\)|taekwondo\ voucher\ benefit\ \(voluntary\)|taekwondo\ voucher\ benefits\ \(voluntary\)|taekwondo\ voucher\ benefit\ \(elective\)|taekwondo\ voucher\ benefits\ \(elective\)|taekwondo\ voucher\ benefit\ \(extra\)|taekwondo\ voucher\ benefits\ \(extra\)|taekwondo\ voucher\ benefit\ \(bonus\)|taekwondo\ voucher\ benefits\ \(bonus\)|taekwondo\ voucher\ benefit\ \(additional\)|taekwondo\ voucher\ benefits\ \(additional\)|taekwondo\ voucher\ benefit\ \(available\)|taekwondo\ voucher\ benefits\ \(available\)|taekwondo\ voucher\ benefit\ \(offered\)|taekwondo\ voucher\ benefits\ \(offered\)|taekwondo\ voucher\ benefit\ \(provided\)|taekwondo\ voucher\ benefits\ \(provided\)|taekwondo\ voucher\ benefit\ \(complimentary\)|taekwondo\ voucher\ benefits\ \(complimentary\)|taekwondo\ voucher\ benefit\ \(free\ of\ charge\)|taekwondo\ voucher\ benefits\ \(free\ of\ charge\)|taekwondo\ voucher\ benefit\ \(at\ no\ cost\)|taekwondo\ voucher\ benefits\ \(at\ no\ cost\)|taekwondo\ voucher\ benefit\ \(where\ applicable\)|taekwondo\ voucher\ benefits\ \(where\ applicable\)|taekwondo\ voucher\ benefit\ \(subject\ to\ availability\)|taekwondo\ voucher\ benefits\ \(subject\ to\ availability\)|taekwondo\ voucher\ benefit\ \(terms\ apply\)|taekwondo\ voucher\ benefits\ \(terms\ apply\)|taekwondo\ voucher\ benefit\ optional|taekwondo\ voucher\ benefits\ optional|optional\ taekwondo\ voucher\ benefit|optional\ taekwondo\ voucher\ benefits|taekwondo\ voucher\ optional\ benefit|taekwondo\ voucher\ optional\ benefits|taekwondo\ voucher\ benefit\ as\ an\ extra|taekwondo\ voucher\ benefits\ as\ an\ extra|taekwondo\ voucher\ benefit\ as\ a\ bonus|taekwondo\ voucher\ benefits\ as\ a\ bonus|taekwondo\ voucher\ benefit\ where\ applicable|taekwondo\ voucher\ benefits\ where\ applicable|taekwondo\ voucher\ benefit\ subject\ to\ availability|taekwondo\ voucher\ benefits\ subject\ to\ availability|taekwondo\ voucher\ benefit\ terms\ apply|taekwondo\ voucher\ benefits\ terms\ apply|taekwondo\ voucher\ benefit\ at\ no\ extra\ cost|taekwondo\ voucher\ benefits\ at\ no\ extra\ cost|taekwondo\ voucher\ benefit\ free\ of\ charge|taekwondo\ voucher\ benefits\ free\ of\ charge|taekwondo\ voucher\ benefit\ at\ no\ charge|taekwondo\ voucher\ benefits\ at\ no\ charge|taekwondo\ voucher\ benefit\ as\ part\ of\ compensation|taekwondo\ voucher\ benefits\ as\ part\ of\ compensation|taekwondo\ voucher\ benefit\ available\ now|taekwondo\ voucher\ benefits\ available\ now|taekwondo\ voucher\ benefit\ to\ employees|taekwondo\ voucher\ benefits\ to\ employees|taekwondo\ voucher\ benefit\ offering|taekwondo\ voucher\ benefits\ offering|taekwondo\ voucher\ benefit\ as\ well|taekwondo\ voucher\ benefits\ as\ well|taekwondo\ voucher\ benefit\ daily|taekwondo\ voucher\ benefits\ daily|taekwondo\ voucher\ benefit\ at\ work|taekwondo\ voucher\ benefits\ at\ work|taekwondo\ voucher\ benefit\ on\ site|taekwondo\ voucher\ benefits\ on\ site|taekwondo\ voucher\ benefit\ program\ at\ work|taekwondo\ voucher\ benefit\ program\ on\ site|taekwondo\ voucher\ benefit—included|taekwondo\ voucher\ benefits—included|taekwondo\ voucher\ benefit\ \&\ program|taekwondo\ voucher\ benefits\ \&\ program|taekwondo\ voucher\ benefit\ \(no\ cost\)|taekwondo\ voucher\ benefits\ \(no\ cost\)|taekwondo\ voucher\ benefit\ for\ the\ season|taekwondo\ voucher\ benefits\ for\ the\ season|taekwondo\ voucher\ benefit\ annual|taekwondo\ voucher\ benefits\ annual|eligible\ for\ taekwondo\ voucher\ benefit|eligible\ for\ taekwondo\ voucher\ benefits|taekwondo\ voucher\ benefit\ eligible|taekwondo\ voucher\ benefits\ eligible|free\ taekwondo\ voucher\ benefit\ \(optional\)|free\ taekwondo\ voucher\ benefits\ \(optional\)|taekwondo\ voucher\ benefit\ \(perk\)|taekwondo\ voucher\ benefits\ \(perk\)|taekwondo\ voucher\ benefit\ \(yearly\)|taekwondo\ voucher\ benefits\ \(yearly\)|taekwondo\ voucher\ benefit\ \(seasonal\)|taekwondo\ voucher\ benefits\ \(seasonal\)|taekwondo\ voucher\ benefit\ \(unlimited\)|taekwondo\ voucher\ benefits\ \(unlimited\)|taekwondo\ voucher\ benefit\ \(for\ all\)|taekwondo\ voucher\ benefits\ \(for\ all\)|taekwondo\ voucher\ benefit\ \(season\)|taekwondo\ voucher\ benefits\ \(season\)|taekwondo\ voucher\ benefit\ for\ cousin|taekwondo\ voucher\ benefits\ for\ cousin|taekwondo\ voucher\ benefit\ for\ son|taekwondo\ voucher\ benefits\ for\ son|taekwondo\ voucher\ benefit\ for\ daughter|taekwondo\ voucher\ benefits\ for\ daughter|taekwondo\ voucher\ benefit\ for\ brother|taekwondo\ voucher\ benefits\ for\ brother|taekwondo\ voucher\ benefit\ for\ sister|taekwondo\ voucher\ benefits\ for\ sister|taekwondo\ voucher\ benefit\ for\ husband|taekwondo\ voucher\ benefits\ for\ husband|taekwondo\ voucher\ benefit\ for\ wife|taekwondo\ voucher\ benefits\ for\ wife|taekwondo\ voucher\ benefit\ for\ niece|taekwondo\ voucher\ benefits\ for\ niece|taekwondo\ voucher\ benefit\ for\ nephew|taekwondo\ voucher\ benefits\ for\ nephew|taekwondo\ voucher\ benefit\ for\ uncle|taekwondo\ voucher\ benefits\ for\ uncle|taekwondo\ voucher\ benefit\ for\ aunt|taekwondo\ voucher\ benefits\ for\ aunt|taekwondo\ voucher\ benefit\ for\ grandchild|taekwondo\ voucher\ benefits\ for\ grandchild|taekwondo\ voucher\ benefit\ for\ sibling|taekwondo\ voucher\ benefits\ for\ sibling|taekwondo\ voucher\ benefit\ for\ parent|taekwondo\ voucher\ benefits\ for\ parent|taekwondo\ voucher\ benefit\ for\ mother|taekwondo\ voucher\ benefits\ for\ mother|taekwondo\ voucher\ benefit\ for\ father|taekwondo\ voucher\ benefits\ for\ father|taekwondo\ voucher\ benefit\ for\ child|taekwondo\ voucher\ benefits\ for\ child|taekwondo\ voucher\ benefit\ for\ spouse|taekwondo\ voucher\ benefits\ for\ spouse|taekwondo\ voucher\ benefit\ for\ partner|taekwondo\ voucher\ benefits\ for\ partner|taekwondo\ voucher\ benefit\ for\ dependent|taekwondo\ voucher\ benefits\ for\ dependent|taekwondo\ voucher\ benefit\ for\ retiree|taekwondo\ voucher\ benefits\ for\ retiree|taekwondo\ voucher\ benefit\ for\ veteran|taekwondo\ voucher\ benefits\ for\ veteran|taekwondo\ voucher\ benefit\ for\ senior|taekwondo\ voucher\ benefits\ for\ senior|taekwondo\ voucher\ benefit\ for\ grandparent|taekwondo\ voucher\ benefits\ for\ grandparent|taekwondo\ voucher\ benefit\ for\ toddler|taekwondo\ voucher\ benefits\ for\ toddler|taekwondo\ voucher\ benefit\ for\ infant|taekwondo\ voucher\ benefits\ for\ infant|taekwondo\ voucher\ benefit\ for\ baby|taekwondo\ voucher\ benefits\ for\ baby|taekwondo\ voucher\ benefit\ for\ teen|taekwondo\ voucher\ benefits\ for\ teen|taekwondo\ voucher\ benefit\ for\ teenager|taekwondo\ voucher\ benefits\ for\ teenager|taekwondo\ voucher\ benefit\ for\ adult|taekwondo\ voucher\ benefits\ for\ adult|taekwondo\ voucher\ benefit\ for\ woman|taekwondo\ voucher\ benefits\ for\ woman|taekwondo\ voucher\ benefit\ for\ man|taekwondo\ voucher\ benefits\ for\ man|taekwondo\ voucher\ benefit\ for\ girl|taekwondo\ voucher\ benefits\ for\ girl|taekwondo\ voucher\ benefit\ for\ boy|taekwondo\ voucher\ benefits\ for\ boy|taekwondo\ voucher\ benefit\ for\ your\ family|taekwondo\ voucher\ benefits\ for\ your\ family|taekwondo\ voucher\ benefit\ for\ family|taekwondo\ voucher\ benefits\ for\ family|taekwondo\ voucher\ benefit\ for\ your\ friends|taekwondo\ voucher\ benefits\ for\ your\ friends|taekwondo\ voucher\ benefit\ program\ included|taekwondo\ voucher\ benefits\ program\ included|taekwondo\ voucher\ benefit\ package\ included|taekwondo\ voucher\ benefits\ package\ included|taekwondo\ voucher\ benefit\ plan\ included|taekwondo\ voucher\ benefits\ plan\ included|taekwondo\ voucher\ benefit\ for\ coworkers|taekwondo\ voucher\ benefits\ for\ coworkers|taekwondo\ voucher\ benefit\ for\ co\-workers|taekwondo\ voucher\ benefits\ for\ co\-workers|taekwondo\ voucher\ benefit\ for\ coworker|taekwondo\ voucher\ benefits\ for\ coworker|taekwondo\ voucher\ benefit\ tomorrow|taekwondo\ voucher\ benefits\ tomorrow|taekwondo\ voucher\ benefit\ forever|taekwondo\ voucher\ benefits\ forever|taekwondo\ voucher\ benefit\ plus|taekwondo\ voucher\ benefits\ plus|taekwondo\ voucher\ benefit\ tonight|taekwondo\ voucher\ benefits\ tonight|taekwondo\ voucher\ benefit\ always|taekwondo\ voucher\ benefits\ always|taekwondo\ voucher\ benefit\ gym|taekwondo\ voucher\ benefits\ gym|taekwondo\ voucher\ benefit\ \(gym\)|taekwondo\ voucher\ benefits\ \(gym\)|taekwondo\ voucher\ benefit\ for\ friend|taekwondo\ voucher\ benefits\ for\ friend|taekwondo\ voucher\ benefit\ for\ friends|taekwondo\ voucher\ benefits\ for\ friends|taekwondo\ voucher\ benefit\ for\ grandma|taekwondo\ voucher\ benefits\ for\ grandma|taekwondo\ voucher\ benefit\ for\ grandpa|taekwondo\ voucher\ benefits\ for\ grandpa|taekwondo\ voucher\ benefit\ for\ roommate|taekwondo\ voucher\ benefits\ for\ roommate|taekwondo\ voucher\ benefit\ for\ boyfriend|taekwondo\ voucher\ benefits\ for\ boyfriend|taekwondo\ voucher\ benefit\ for\ girlfriend|taekwondo\ voucher\ benefits\ for\ girlfriend|taekwondo\ voucher\ benefit\ of\ \$650|taekwondo\ voucher\ benefits\ of\ \$650|taekwondo\ voucher\ benefit\ worth\ \$650|taekwondo\ voucher\ benefits\ worth\ \$650|taekwondo\ voucher\ benefit\ up\ to\ \$650|taekwondo\ voucher\ benefits\ up\ to\ \$650|taekwondo\ voucher\ benefit\ \$650|taekwondo\ voucher\ benefits\ \$650|taekwondo\ voucher\ benefit\ of\ \$750|taekwondo\ voucher\ benefits\ of\ \$750|taekwondo\ voucher\ benefit\ worth\ \$750|taekwondo\ voucher\ benefits\ worth\ \$750|taekwondo\ voucher\ benefit\ up\ to\ \$750|taekwondo\ voucher\ benefits\ up\ to\ \$750|taekwondo\ voucher\ benefit\ \$750|taekwondo\ voucher\ benefits\ \$750|taekwondo\ voucher\ benefit\ of\ \$850|taekwondo\ voucher\ benefits\ of\ \$850|taekwondo\ voucher\ benefit\ worth\ \$850|taekwondo\ voucher\ benefits\ worth\ \$850|taekwondo\ voucher\ benefit\ up\ to\ \$850|taekwondo\ voucher\ benefits\ up\ to\ \$850|taekwondo\ voucher\ benefit\ \$850|taekwondo\ voucher\ benefits\ \$850|taekwondo\ voucher\ benefit\ \(pool\)|taekwondo\ voucher\ benefits\ \(pool\)|taekwondo\ voucher\ benefit\ \(court\)|taekwondo\ voucher\ benefits\ \(court\)|taekwondo\ voucher\ benefit\ \(field\)|taekwondo\ voucher\ benefits\ \(field\)|taekwondo\ voucher\ benefit\ \(track\)|taekwondo\ voucher\ benefits\ \(track\)|taekwondo\ voucher\ benefit\ \(rink\)|taekwondo\ voucher\ benefits\ \(rink\)|taekwondo\ voucher\ benefit\ \(studio\)|taekwondo\ voucher\ benefits\ \(studio\)|taekwondo\ voucher\ benefit"|taekwondo\ voucher\ benefits"|taekwondo\ voucher\ benefit'|taekwondo\ voucher\ benefits'|taekwondo\ voucher\ benefit\]|taekwondo\ voucher\ benefits\]|taekwondo\ voucher\ benefit\}|taekwondo\ voucher\ benefits\}|taekwondo\ voucher\ benefit”|taekwondo\ voucher\ benefits”|taekwondo\ voucher\ benefit’|taekwondo\ voucher\ benefits’|taekwondo\ voucher\ benefit»|taekwondo\ voucher\ benefits»|employer\ taekwondo\ voucher\ benefit|employer\ taekwondo\ voucher\ benefits|taekwondo\ voucher\ benefit\ paid|taekwondo\ voucher\ benefits\ paid|taekwondo\ voucher\ benefit\ quarterly|taekwondo\ voucher\ benefits\ quarterly|taekwondo\ voucher\ benefit\ 2x\ a\ month|taekwondo\ voucher\ benefits\ 2x\ a\ month|taekwondo\ voucher\ benefit\ 2x\ per\ month|taekwondo\ voucher\ benefits\ 2x\ per\ month|taekwondo\ voucher\ benefit\ 2x\ monthly|taekwondo\ voucher\ benefits\ 2x\ monthly|\-\ taekwondo\ voucher\ benefit|\-\ taekwondo\ voucher\ benefits|•\ taekwondo\ voucher\ benefit|•\ taekwondo\ voucher\ benefits|·\ taekwondo\ voucher\ benefit|·\ taekwondo\ voucher\ benefits|taekwondo\ voucher\ benefit\ —|taekwondo\ voucher\ benefits\ —|taekwondo\ voucher\ benefit\ •|taekwondo\ voucher\ benefits\ •|taekwondo\ voucher\ benefit\ \(sauna\)|taekwondo\ voucher\ benefits\ \(sauna\)|taekwondo\ voucher\ benefit\ \(spa\)|taekwondo\ voucher\ benefits\ \(spa\)|taekwondo\ voucher\ benefit\ sauna|taekwondo\ voucher\ benefits\ sauna|taekwondo\ voucher\ benefit\ spa|taekwondo\ voucher\ benefits\ spa|taekwondo\ voucher\ benefit\ for\ pets|taekwondo\ voucher\ benefits\ for\ pets|taekwondo\ voucher\ benefit\ for\ pet|taekwondo\ voucher\ benefits\ for\ pet|taekwondo\ voucher\ benefit\ plus\ perks|taekwondo\ voucher\ benefits\ plus\ perks|taekwondo\ voucher\ benefit\ plus\ benefits|taekwondo\ voucher\ benefits\ plus\ benefits|taekwondo\ voucher\ benefit\ plus\ extras|taekwondo\ voucher\ benefits\ plus\ extras|taekwondo\ voucher\ benefit\ plus\ rewards|taekwondo\ voucher\ benefits\ plus\ rewards|taekwondo\ voucher\ benefit\ plus\ bonuses|taekwondo\ voucher\ benefits\ plus\ bonuses|taekwondo\ voucher\ benefit\ of\ \$450|taekwondo\ voucher\ benefits\ of\ \$450|taekwondo\ voucher\ benefit\ worth\ \$450|taekwondo\ voucher\ benefits\ worth\ \$450|taekwondo\ voucher\ benefit\ up\ to\ \$450|taekwondo\ voucher\ benefits\ up\ to\ \$450|taekwondo\ voucher\ benefit\ \$450|taekwondo\ voucher\ benefits\ \$450|taekwondo\ voucher\ benefit\ of\ \$550|taekwondo\ voucher\ benefits\ of\ \$550|taekwondo\ voucher\ benefit\ worth\ \$550|taekwondo\ voucher\ benefits\ worth\ \$550|taekwondo\ voucher\ benefit\ up\ to\ \$550|taekwondo\ voucher\ benefits\ up\ to\ \$550|taekwondo\ voucher\ benefit\ \$550|taekwondo\ voucher\ benefits\ \$550|taekwondo\ voucher\ benefit\ of\ \$350|taekwondo\ voucher\ benefits\ of\ \$350|taekwondo\ voucher\ benefit\ worth\ \$350|taekwondo\ voucher\ benefits\ worth\ \$350|taekwondo\ voucher\ benefit\ up\ to\ \$350|taekwondo\ voucher\ benefits\ up\ to\ \$350|taekwondo\ voucher\ benefit\ \$350|taekwondo\ voucher\ benefits\ \$350|\$350\ taekwondo\ voucher\ benefit|\$350\ taekwondo\ voucher\ benefits|up\ to\ \$350\ taekwondo\ voucher\ benefit|up\ to\ \$350\ taekwondo\ voucher\ benefits|taekwondo\ voucher\ benefit\ of\ \$1050|taekwondo\ voucher\ benefits\ of\ \$1050|taekwondo\ voucher\ benefit\ worth\ \$1050|taekwondo\ voucher\ benefits\ worth\ \$1050|taekwondo\ voucher\ benefit\ up\ to\ \$1050|taekwondo\ voucher\ benefits\ up\ to\ \$1050|taekwondo\ voucher\ benefit\ \$1050|taekwondo\ voucher\ benefits\ \$1050|\$1050\ taekwondo\ voucher\ benefit|\$1050\ taekwondo\ voucher\ benefits|up\ to\ \$1050\ taekwondo\ voucher\ benefit|up\ to\ \$1050\ taekwondo\ voucher\ benefits|taekwondo\ voucher\ benefit\ for\ dogs|taekwondo\ voucher\ benefits\ for\ dogs|taekwondo\ voucher\ benefit\ for\ cats|taekwondo\ voucher\ benefits\ for\ cats|taekwondo\ voucher\ benefit\ for\ pet\ owners|taekwondo\ voucher\ benefits\ for\ pet\ owners|taekwondo\ voucher\ benefit\ \(dogs\)|taekwondo\ voucher\ benefits\ \(dogs\)|taekwondo\ voucher\ benefit\ \(cats\)|taekwondo\ voucher\ benefits\ \(cats\)|taekwondo\ voucher\ benefit\ 3x\ a\ month|taekwondo\ voucher\ benefits\ 3x\ a\ month|taekwondo\ voucher\ benefit\ 3x\ per\ month|taekwondo\ voucher\ benefits\ 3x\ per\ month|taekwondo\ voucher\ benefit\ 3x\ monthly|taekwondo\ voucher\ benefits\ 3x\ monthly|taekwondo\ voucher\ benefit\ twice\ per\ month|taekwondo\ voucher\ benefits\ twice\ per\ month|taekwondo\ voucher\ benefit\ once\ per\ month|taekwondo\ voucher\ benefits\ once\ per\ month|taekwondo\ voucher\ benefit\ for\ teams|taekwondo\ voucher\ benefits\ for\ teams|taekwondo\ voucher\ benefit\ for\ the\ teams|taekwondo\ voucher\ benefits\ for\ the\ teams|taekwondo\ voucher\ benefit\ payment|taekwondo\ voucher\ benefits\ payment|taekwondo\ voucher\ benefit\ payments|taekwondo\ voucher\ benefits\ payments|taekwondo\ voucher\ benefit\ contribution|taekwondo\ voucher\ benefits\ contribution|taekwondo\ voucher\ benefit\ contributions|taekwondo\ voucher\ benefits\ contributions|taekwondo\ voucher\ benefit\ program\ \$400|taekwondo\ voucher\ benefits\ program\ \$400|taekwondo\ voucher\ benefit\ package\ \$400|taekwondo\ voucher\ benefits\ package\ \$400|taekwondo\ voucher\ benefit\ plan\ \$400|taekwondo\ voucher\ benefits\ plan\ \$400|taekwondo\ voucher\ benefit\ program\ worth\ \$400|taekwondo\ voucher\ benefits\ program\ worth\ \$400|taekwondo\ voucher\ benefit\ package\ worth\ \$400|taekwondo\ voucher\ benefits\ package\ worth\ \$400|free\ taekwondo\ voucher\ benefit\ \$400|free\ taekwondo\ voucher\ benefits\ \$400|taekwondo\ voucher\ benefit\ for\ staff\?|taekwondo\ voucher\ benefits\ for\ staff\?|taekwondo\ voucher\ benefit\ for\ employees\?|taekwondo\ voucher\ benefits\ for\ employees\?|taekwondo\ voucher\ benefit\ for\ staff:|taekwondo\ voucher\ benefits\ for\ staff:|taekwondo\ voucher\ benefit\ for\ employees:|taekwondo\ voucher\ benefits\ for\ employees:|taekwondo\ voucher\ benefit\ for\ team\?|taekwondo\ voucher\ benefits\ for\ team\?|taekwondo\ voucher\ benefit\ for\ teams\?|taekwondo\ voucher\ benefits\ for\ teams\?|taekwondo\ voucher\ benefits\ for\ directors|taekwondo\ voucher\ benefits\ on\ joining|the\ taekwondo\ voucher\ benefits\ for\ employees|taekwondo\ voucher\ benefits\ package\ provided|taekwondo\ voucher\ benefits\ for\ gig\ workers|taekwondo\ voucher\ benefits\ worth\ \$200|taekwondo\ voucher\ benefits\ program\ on\ site|taekwondo\ voucher\ benefit\ \$250|taekwondo\ voucher\ benefit\ for\ ferrets|taekwondo\ voucher\ benefits\ for\ ferrets|taekwondo\ voucher\ benefit\ administration|taekwondo\ voucher\ benefits\ administration|taekwondo\ voucher\ benefit\ provided\ monthly|taekwondo\ voucher\ benefits\ provided\ monthly|taekwondo\ voucher\ benefits\ for\ nurses|taekwondo\ voucher\ benefits\ for\ drivers|taekwondo\ voucher\ benefit\ for\ all\ nurses|taekwondo\ voucher\ benefits\ for\ all\ nurses|taekwondo\ voucher\ benefit\ of\ \$12345|taekwondo\ voucher\ benefits\ of\ \$12345|taekwondo\ voucher\ benefit\ worth\ \$12345|taekwondo\ voucher\ benefits\ worth\ \$12345|taekwondo\ voucher\ benefit\ up\ to\ \$12345|taekwondo\ voucher\ benefits\ up\ to\ \$12345|taekwondo\ voucher\ benefit\ \$12345|taekwondo\ voucher\ benefits\ \$12345|\$12345\ taekwondo\ voucher\ benefit|\$12345\ taekwondo\ voucher\ benefits|up\ to\ \$12345\ taekwondo\ voucher\ benefit|up\ to\ \$12345\ taekwondo\ voucher\ benefits|a\ taekwondo\-voucher\-benefits|a\ taekwondo\-voucher\-benefit\ program|a\ taekwondo\-voucher\-benefits\ program|a\ taekwondo\-voucher\-benefit\ plan|a\ taekwondo\-voucher\-benefits\ plan|a\ taekwondo\-voucher\-benefit\ package|a\ taekwondo\-voucher\-benefits\ package|the\ taekwondo\-voucher\-benefit\ program|the\ taekwondo\-voucher\-benefits\ program|the\ taekwondo\-voucher\-benefit\ plan|the\ taekwondo\-voucher\-benefits\ plan|the\ taekwondo\-voucher\-benefit\ package|the\ taekwondo\-voucher\-benefits\ package|complimentary\ taekwondo\ voucher\ benefit\ for\ volunteers|complimentary\ taekwondo\ voucher\ benefits\ for\ volunteers|complimentary\ taekwondo\ voucher\ benefit\ for\ dependents|complimentary\ taekwondo\ voucher\ benefits\ for\ dependents|complimentary\ taekwondo\ voucher\ benefit\ for\ staff|complimentary\ taekwondo\ voucher\ benefits\ for\ staff|complimentary\ taekwondo\ voucher\ benefit\ for\ employees|complimentary\ taekwondo\ voucher\ benefits\ for\ employees|complimentary\ taekwondo\-voucher\-benefit|complimentary\ taekwondo\-voucher\-benefits|yearly\ taekwondo\ voucher\ benefit\ for\ volunteers|yearly\ taekwondo\ voucher\ benefits\ for\ volunteers|yearly\ taekwondo\ voucher\ benefit\ for\ dependents|yearly\ taekwondo\ voucher\ benefits\ for\ dependents|yearly\ taekwondo\ voucher\ benefit\ for\ staff|yearly\ taekwondo\ voucher\ benefits\ for\ staff|yearly\ taekwondo\ voucher\ benefit\ for\ employees|yearly\ taekwondo\ voucher\ benefits\ for\ employees|yearly\ taekwondo\-voucher\-benefit|yearly\ taekwondo\-voucher\-benefits|taekwondo\ voucher\ benefit\ for\ all\ volunteers|taekwondo\ voucher\ benefits\ for\ all\ volunteers|taekwondo\ voucher\ benefit\ for\ all\ dependents|taekwondo\ voucher\ benefits\ for\ all\ dependents|taekwondo\ voucher\ benefit\ program\ for\ volunteers|taekwondo\ voucher\ benefits\ program\ for\ volunteers|taekwondo\ voucher\ benefit\ program\ for\ dependents|taekwondo\ voucher\ benefits\ program\ for\ dependents|taekwondo\ voucher\ benefit\ plan\ for\ volunteers|taekwondo\ voucher\ benefits\ plan\ for\ volunteers|taekwondo\ voucher\ benefit\ plan\ for\ dependents|taekwondo\ voucher\ benefits\ plan\ for\ dependents|the\ taekwondo\ voucher\-benefit|free\ taekwondo\-voucher\-benefit|free\ taekwondo\-voucher\-benefits|monthly\ taekwondo\-voucher\-benefit|monthly\ taekwondo\-voucher\-benefits|our\ taekwondo\-voucher\-benefit|our\ taekwondo\-voucher\-benefits|your\ taekwondo\-voucher\-benefit|your\ taekwondo\-voucher\-benefits|with\ taekwondo\-voucher\-benefit|with\ taekwondo\-voucher\-benefits|includes\ taekwondo\-voucher\-benefit|includes\ taekwondo\-voucher\-benefits|includes\ a\ taekwondo\-voucher\-benefit|includes\ a\ taekwondo\-voucher\-benefits|includes\ the\ taekwondo\-voucher\-benefit|includes\ the\ taekwondo\-voucher\-benefits|with\ a\ taekwondo\-voucher\-benefit|with\ a\ taekwondo\-voucher\-benefits|with\ the\ taekwondo\-voucher\-benefit|with\ the\ taekwondo\-voucher\-benefits|free\ taekwondo\ voucher\-benefit|free\ taekwondo\ voucher\-benefits|monthly\ taekwondo\ voucher\-benefit|monthly\ taekwondo\ voucher\-benefits|our\ taekwondo\ voucher\-benefit|our\ taekwondo\ voucher\-benefits|taekwondo\-voucher\-benefit\ program|taekwondo\-voucher\-benefits\ program|free\ taekwondo\-voucher\-benefit\ program|monthly\ taekwondo\-voucher\-benefit\ program|taekwondo\-voucher\-benefit\ plan|taekwondo\-voucher\-benefits\ plan|free\ taekwondo\-voucher\-benefit\ plan|monthly\ taekwondo\-voucher\-benefit\ plan|taekwondo\-voucher\-benefit\ package|taekwondo\-voucher\-benefits\ package|free\ taekwondo\-voucher\-benefit\ package|monthly\ taekwondo\-voucher\-benefit\ package|\(taekwondo\-voucher\-benefit\)|\(taekwondo\-voucher\-benefits\)|\(taekwondo\ voucher\ benefits\)|\(taekwondo\-voucher\ benefit\)|\(taekwondo\-voucher\ benefits\)|taekwondo\-voucher\-benefit\.\.\.|taekwondo\-voucher\-benefits\.\.\.)[.!)]?$/.test(x));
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
