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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:stickball\ ticket\ benefit|stickball\ ticket\ benefit\ program|stickball\ ticket\ provided\ benefit|stickball\ ticket\ allowance\ benefit|stickball\ ticket\ stipend\ benefit|stickball\ ticket\ coverage\ benefit|stickball\ ticket\ perk\ benefit\ program|stickball\ ticket\ access\ benefit\ program|stickball\ ticket\ benefit\ provided|employee\ stickball\ ticket\ benefit|stickball\ ticket\ benefits|stickball\ ticket\ benefit\ included|stickball\ ticket\ benefit\ package|includes\ stickball\ ticket\ benefit|free\ stickball\ ticket\ benefit|stickball\ ticket\ benefit\-program|stickball\-ticket\ benefit\-program|stickball\ ticket\ benefit\ plan|stickball\ ticket\ benefit\ offered|stickball\ ticket\ benefits\ program|stickball\ ticket\-benefit|stickball\-ticket\ benefit|stickball\-ticket\-benefit|stickball\ ticket\-benefit\ program|stickball\ ticket\ benefits\ package|employee\ stickball\ ticket\ benefits|stickball\ ticket\ benefits\ included|stickball\-ticket\ benefits|stickball\ ticket\ benefits\ plan|stickball\ ticket\ benefits\ offered|includes\ stickball\ ticket\ benefits|free\ stickball\ ticket\ benefits|a\ stickball\ ticket\ benefit|the\ stickball\ ticket\ benefit|\(stickball\ ticket\ benefit\)|stickball\ ticket\ benefit\?|stickball\ ticket\ benefit:|stickball–ticket\ benefit|a\ stickball\ ticket\ benefits|the\ stickball\ ticket\ benefits|free\ stickball\ ticket\ benefits\ program|free\ stickball\ ticket\ benefit\ program|stickball\ ticket\ benefit\ available|stickball\ ticket\ benefits\ available|our\ stickball\ ticket\ benefit|with\ stickball\ ticket\ benefit|stickball\ ticket–benefit|stickball\ ticket\ benefit\ for\ employees|stickball\ ticket\ benefits\ for\ employees|stickball\ ticket\ benefit\ for\ staff|stickball\ ticket\ benefits\ for\ staff|stickball\ ticket\ benefit\ for\ all\ staff|stickball\ ticket\ benefits\ for\ all\ staff|stickball—ticket\ benefit|stickball\ ticket—benefit|stickball—ticket\ benefits|stickball\ ticket—benefits|stickball–ticket\ benefits|stickball\ ticket–benefits|stickball\ ticket\-benefits|stickball\-ticket\-benefits|stickball\ ticket\-benefits\ program|stickball\-ticket\ benefits\ program|stickball\ ticket\ benefit\ for\ all\ employees|stickball\ ticket\ benefits\ for\ all\ employees|stickball\-ticket\ benefit\ program|stickball\-ticket\ benefit\ plan|stickball\-ticket\ benefits\ plan|stickball\ ticket\ benefit\ programs|stickball\ ticket\ benefits\ programs|stickball\ ticket\ benefits\-program|stickball–ticket\ benefit\ program|stickball—ticket\ benefit\ program|a\ stickball\ ticket\ benefit\ program|the\ stickball\ ticket\ benefit\ program|a\ stickball\ ticket\ benefits\ program|stickball–ticket–benefit|stickball–ticket–benefits|stickball—ticket—benefit|stickball\ ticket\ benefit\ for\ team|stickball\ ticket\ benefits\ for\ team|stickball\ ticket\ benefit\ for\ the\ team|stickball\ ticket\ benefits\ for\ the\ team|including\ stickball\ ticket\ benefit|including\ stickball\ ticket\ benefits|includes\ a\ stickball\ ticket\ benefit|includes\ the\ stickball\ ticket\ benefit|including\ a\ stickball\ ticket\ benefit|including\ the\ stickball\ ticket\ benefit|your\ stickball\ ticket\ benefit|stickball\ ticket\ benefit\ packages|stickball\ ticket\ benefit\ plans|stickball\ ticket\ benefits\ packages|stickball\ ticket\ benefits\ plans|stickball\ ticket\ benefit\ for\ everyone|stickball\ ticket\ benefits\ for\ everyone|stickball\ ticket\ benefit\ for\ members|stickball\ ticket\ benefit\ for\ workers|stickball—ticket—benefits|stickball\ ticket\ benefit\ for\ colleagues|stickball\ ticket\ benefits\ for\ colleagues|stickball\ ticket\ benefit\ for\ teammates|stickball\ ticket\ benefits\ for\ teammates|stickball\ ticket\ benefits\ for\ workers|stickball\ ticket\ benefit\ for\ all\ workers|stickball\ ticket\ benefit\ for\ personnel|stickball\ ticket\ benefits\ for\ personnel|stickball\ ticket\ benefit\ for\ all\ members|stickball\ ticket\ benefit\ program\ for\ employees|stickball\ ticket\ benefits\ program\ for\ employees|stickball\ ticket\ benefit\ plan\ for\ staff|stickball\ ticket\ benefits\ plan\ for\ staff|stickball\ ticket\ benefit\ program\ for\ staff|stickball\ ticket\ benefit\ plan\ for\ employees|stickball\ ticket\ benefits\ program\ for\ staff|stickball\ ticket\ benefits\ plan\ for\ employees|stickball\ ticket\ benefit\ for\ our\ staff|stickball\ ticket\ benefits\ for\ our\ staff|stickball\ ticket\ benefit\ for\ our\ team|stickball\ ticket\ benefits\ for\ our\ team|stickball\ ticket\ benefit\ for\ our\ employees|employee\ stickball\ ticket\ benefit\ program|employee\ stickball\ ticket\ benefits\ program|employee\ stickball\ ticket\ benefit\ plan|employees\ stickball\ ticket\ benefit\ program|staff\ stickball\ ticket\ benefit\ program|monthly\ stickball\ ticket\ benefit|monthly\ stickball\ ticket\ benefits|monthly\ stickball\ ticket\ benefit\ program|monthly\ stickball\ ticket\ benefits\ program|monthly\ stickball\ ticket\ benefit\ plan|monthly\ stickball\ ticket\ benefits\ plan|free\ stickball\ ticket\ benefit\ plan|free\ stickball\ ticket\ benefits\ plan|stickball\ ticket\ benefit\ plan\ provided|stickball\ ticket\ benefits\ plan\ provided|stickball\ ticket\ benefit\ program\ provided|stickball\ ticket\ benefit\ package\ provided|our\ stickball\ ticket\ benefits|stickball\-ticket\ benefit\ for\ staff|stickball\-ticket\ benefits\ for\ staff|stickball\-ticket\ benefit\ for\ employees|stickball\-ticket\ benefit\ for\ team|stickball\-ticket\ benefit\ for\ all\ employees|stickball\-ticket\ benefit\ for\ all\ staff|stickball\ ticket\ benefit\ for\ contractors|stickball\ ticket\ benefits\ for\ contractors|stickball\ ticket\ benefit\ scheme|stickball\ ticket\ benefits\ scheme|a\ stickball\-ticket\-benefit|a\ stickball\-ticket\ benefit|a\ stickball\ ticket\-benefit|the\ stickball\-ticket\-benefit|the\ stickball\-ticket\ benefits|the\ stickball\ ticket\-benefits|the\ stickball\-ticket\-benefits|stickball\-ticket\ benefits\ programs|stickball\-ticket\-benefits\ programs|stickball\ ticket\-benefits\ programs|annual\ stickball\ ticket\ benefit|annual\ stickball\ ticket\ benefits|annual\ stickball\ ticket\ benefit\ program|annual\ stickball\ ticket\ benefit\ plan|stickball\ ticket\ benefit\ for\ interns|stickball\ ticket\ benefits\ for\ interns|stickball\ ticket\ benefit\ program\ for\ interns|generous\ stickball\ ticket\ benefit|generous\ stickball\ ticket\ benefits|stickball\ ticket\ benefit\ for\ you|stickball\ ticket\ benefits\ for\ you|with\ a\ stickball\ ticket\ benefit|with\ a\ stickball\ ticket\ benefits|stickball\ ticket\ benefit\ program\ for\ team|stickball\ ticket\ benefits\ program\ for\ team|stickball\ ticket\ benefit\ plan\ for\ team|stickball\ ticket\ benefits\ plan\ for\ team|stickball\ ticket\ benefit\ program\ for\ the\ team|stickball\ ticket\ benefit\ plan\ for\ the\ team|stickball\ ticket\ benefit\ program\ for\ our\ team|stickball\ ticket\ benefit\ plan\ for\ our\ team|stickball\ ticket\ benefit\ package\ for\ team|stickball\ ticket\ benefits\ package\ for\ team|stickball\ ticket\ benefit\ programs\ for\ team|stickball\ ticket\ benefit\ plans\ for\ team|stickball\ ticket\ benefit\ for\ new\ hires|stickball\ ticket\ benefits\ for\ new\ hires|stickball\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ stickball\ ticket\ benefit|quarterly\ stickball\ ticket\ benefits|quarterly\ stickball\ ticket\ benefit\ program|quarterly\ stickball\ ticket\ benefit\ plan|stickball\ tickets\ benefit|stickball\ tickets\ benefits|stickball\ ticket\ benefit\ monthly|stickball\ ticket\ benefits\ monthly|wellness\ stickball\ ticket\ benefit|stickball\ ticket\ benefit\.\.\.|stickball\ ticket\ benefit\ program\ for\ all\ employees|stickball\ ticket\ benefit\ plan\ for\ all\ staff|stickball\ ticket\ benefit\ package\ for\ employees|stickball\ ticket\ benefit\ program\ for\ contractors|stickball\ ticket\ benefit\ scheme\ for\ employees|stickball\ ticket\ benefit\ for\ all\ team\ members|stickball\ ticket\ benefit\ available\ for\ employees|stickball\ ticket\ benefit\ included\ for\ staff|stickball\ ticket\ benefit\ stipend|stickball\ ticket\ benefit\ of\ \$100|stickball\ ticket\ benefits\ program\ for\ all\ employees|stickball\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ stickball\ ticket\ benefit|free\ monthly\ stickball\ ticket\ benefits|monthly\ free\ stickball\ ticket\ benefit|free\ weekly\ stickball\ ticket\ benefit|free\ annual\ stickball\ ticket\ benefit|free\ quarterly\ stickball\ ticket\ benefit|weekly\ stickball\ ticket\ benefit|weekly\ stickball\ ticket\ benefits|daily\ stickball\ ticket\ benefit|daily\ stickball\ ticket\ benefits|generous\ stickball\ ticket\ benefit\ program|generous\ stickball\ ticket\ benefits\ program|generous\ stickball\ ticket\ benefit\ plan|generous\ stickball\ ticket\ benefit\ package|monthly\ stickball\ ticket\ benefit\ package|monthly\ stickball\ ticket\ benefits\ package|annual\ stickball\ ticket\ benefit\ package|quarterly\ stickball\ ticket\ benefit\ package|weekly\ stickball\ ticket\ benefit\ package|monthly\ stickball\ ticket\ stipend\ benefit|stickball\ ticket\ benefit\ entitlement|stickball\ ticket\ benefits\ entitlement|stickball\ ticket\ benefit\ offer|stickball\ ticket\ benefits\ offer|stickball\ ticket\ benefit\ perk|stickball\ ticket\ benefits\ perk|stickball\ ticket\ benefit\ available\ for\ staff|stickball\ ticket\ benefit\ \(included\)|stickball\ ticket\ benefits\ \(included\)|free\ stickball\ ticket\ benefit\ for\ staff|free\ stickball\ ticket\ benefits\ for\ staff|free\ stickball\ ticket\ benefit\ for\ employees|free\ stickball\ ticket\ benefits\ for\ employees|free\ stickball\ ticket\ benefit\ for\ team|free\ stickball\ ticket\ benefit\ for\ all\ staff|free\ stickball\ ticket\ benefit\ for\ our\ staff|free\ stickball\ ticket\ benefit\ for\ our\ team|our\ stickball\ ticket\ benefit\ program|our\ stickball\ ticket\ benefits\ program|our\ stickball\ ticket\ benefit\ plan|our\ stickball\ ticket\ benefits\ plan|our\ stickball\ ticket\ benefit\ package|our\ stickball\ ticket\ benefits\ package|your\ stickball\ ticket\ benefit\ program|your\ stickball\ ticket\ benefit\ plan|stickball\ ticket\ benefit\ for\ remote\ staff|stickball\ ticket\ benefits\ for\ remote\ staff|stickball\ ticket\ benefit\ for\ remote\ employees|stickball\ ticket\ benefits\ for\ remote\ employees|stickball\ ticket\ benefit\ for\ remote\ team|stickball\ ticket\ benefit\ for\ remote\ workers|stickball\ ticket\ benefit\ for\ remote\ team\ members|remote\ stickball\ ticket\ benefit|remote\ stickball\ ticket\ benefits|remote\ stickball\ ticket\ benefit\ program|stickball\ ticket\ benefit\ for\ hybrid\ staff|stickball\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ stickball\ ticket\ benefit|stickball\ ticket\ benefit\ for\ on\-site\ staff|staff\ stickball\ ticket\ benefit|staff\ stickball\ ticket\ benefits|stickball\ ticket\ benefit\ schemes|stickball\ ticket\ benefits\ schemes|stickball\ ticket\ benefit\ of\ \$50|stickball\ ticket\ benefits\ of\ \$50|stickball\ ticket\ benefit\ of\ \$25|stickball\ ticket\ benefit\ of\ \$200|monthly\ free\ stickball\ ticket\ benefits|free\ monthly\ stickball\ ticket\ benefit\ program|with\ stickball\ ticket\ benefits|with\ the\ stickball\ ticket\ benefit|with\ the\ stickball\ ticket\ benefits|our\ stickball\ ticket\ benefit\ for\ staff|our\ stickball\ ticket\ benefits\ for\ staff|our\ stickball\ ticket\ benefit\ for\ employees|our\ stickball\ ticket\ benefit\ for\ team|your\ stickball\ ticket\ benefit\ for\ staff|stickball\ ticket\ benefits\ provided|stickball\ ticket\ benefit\ provided\ for\ staff|weekly\ stickball\ ticket\ benefit\ program|weekly\ stickball\ ticket\ benefits\ program|weekly\ stickball\ ticket\ benefit\ plan|daily\ stickball\ ticket\ benefit\ program|stickball\ ticket\ benefit\ for\ part\-timers|stickball\ ticket\ benefits\ for\ part\-timers|stickball\ ticket\ benefit\ for\ part\-time\ staff|stickball\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ stickball\ ticket\ benefit|complimentary\ stickball\ ticket\ benefits|stickball\ ticket\ benefit\ for\ vendors|stickball\ ticket\ benefits\ for\ vendors|stickball\ ticket\ benefit\ onsite|stickball\ ticket\ benefits\ onsite|stickball\ ticket\ benefit\ on\-site|stickball\ ticket\ benefit\ for\ seasonal\ staff|stickball\ ticket\ benefits\ for\ seasonal\ staff|stickball\ ticket\ benefit\ for\ temporary\ staff|stickball\ ticket\ benefits\ for\ temporary\ staff|stickball\ ticket\ benefit\ for\ contract\ staff|stickball\ ticket\ benefits\ for\ contract\ staff|stickball\ ticket\ benefits\ for\ on\-site\ staff|stickball\ ticket\ benefits\ for\ on\-site\ employees|stickball\ ticket\ benefits\ for\ hybrid\ staff|stickball\ ticket\ benefits\ for\ hybrid\ employees|stickball\ ticket\ benefit\ for\ hybrid\ team|stickball\ ticket\ benefits\ for\ hybrid\ team|stickball\ ticket\ benefits\ for\ remote\ workers|stickball\ ticket\ benefit\ for\ on\-site\ team|stickball\ ticket\ benefits\ for\ on\-site\ team|stickball\ ticket\ benefit\ for\ on\-site\ workers|stickball\ ticket\ benefits\ for\ on\-site\ workers|stickball\ ticket\ benefit\ included\ for\ everyone|stickball\ ticket\ benefits\ included\ for\ everyone|stickball\ ticket\ benefit\ \(free\)|stickball\ ticket\ benefits\ \(free\)|stickball\ ticket\ benefit\ for\ seasonal\ employees|stickball\ ticket\ benefit\ for\ temporary\ employees|seasonal\ stickball\ ticket\ benefit|temporary\ stickball\ ticket\ benefit|stickball\ ticket\ benefit\ for\ seasonal\ workers|stickball\ ticket\ benefits\ for\ seasonal\ workers|stickball\ ticket\ benefit\ for\ contract\ workers|stickball\ ticket\ benefits\ for\ contract\ workers|stickball\ ticket\ benefit\ for\ hybrid\ workers|stickball\ ticket\ benefits\ for\ hybrid\ workers|stickball\ ticket\ benefits\ for\ all\ workers|stickball\ ticket\ benefit\ options|stickball\ ticket\ benefits\ options|stickball\ ticket\ benefit\ option|stickball\ ticket\ benefit\ for\ volunteers|stickball\ ticket\ benefits\ for\ volunteers|stickball\ ticket\ benefits\?|stickball\ ticket\ benefits:|stickball\ ticket\ benefits\.|stickball\ ticket\ benefits!|stickball\ ticket\ benefits\)|stickball\ ticket\ benefit\ included\ for\ all|employees\ stickball\ ticket\ benefit|employees\ stickball\ ticket\ benefits|a\ stickball\ ticket\ benefit\ for\ employees|a\ stickball\ ticket\ benefit\ for\ staff|the\ stickball\ ticket\ benefit\ for\ employees|the\ stickball\ ticket\ benefit\ for\ staff|stickball\ ticket\ benefit\ for\ the\ whole\ team|stickball\ ticket\ benefits\ for\ the\ whole\ team|stickball\ ticket\ benefit\ for\ everybody|stickball\ ticket\ benefits\ for\ everybody|paid\ stickball\ ticket\ benefit|paid\ stickball\ ticket\ benefits|stickball\ ticket\ benefit\ reimbursement|stickball\ ticket\ benefits\ reimbursement|stickball\ ticket\ benefit\ for\ new\ staff|stickball\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ stickball\ ticket\ benefit|includes\ generous\ stickball\ ticket\ benefit|stickball\ ticket\ benefit\ for\ new\ employees|stickball\ ticket\ benefits\ for\ new\ employees|stickball\ ticket\ benefit\ for\ all|stickball\ ticket\ benefits\ for\ all|stickball\ ticket\ benefit\ for\ the\ staff|stickball\ ticket\ benefits\ for\ the\ staff|stickball\ ticket\ benefit\ for\ the\ employees|stickball\ ticket\ benefits\ for\ the\ employees|stickball\ ticket\ benefit\ for\ people|stickball\ ticket\ benefits\ for\ people|stickball\ ticket\ benefit\ for\ the\ office|stickball\ ticket\ benefits\ for\ the\ office|offers\ stickball\ ticket\ benefit|offers\ stickball\ ticket\ benefits|stickball\ ticket\ benefit\ at\ no\ cost|stickball\ ticket\ benefits\ at\ no\ cost|stickball\ ticket\ benefit\ annually|stickball\ ticket\ benefits\ annually|stickball\ ticket\ benefit\ yearly|stickball\ ticket\ benefits\ yearly|stickball\ ticket\ benefit\ for\ staff\ members|stickball\ ticket\ benefits\ for\ staff\ members|stickball\ ticket\ benefit\ of\ \$75|stickball\ ticket\ benefit\ of\ \$150|stickball\ ticket\ benefit\ of\ \$1000|yearly\ stickball\ ticket\ benefit|yearly\ stickball\ ticket\ benefits|we\ offer\ a\ stickball\ ticket\ benefit|we\ offer\ stickball\ ticket\ benefit|stickball\ ticket\ benefit\ applies|stickball\ ticket\ benefits\ apply|stickball\ ticket\ benefit\ eligibility|stickball\ ticket\ benefits\ eligibility|stickball\ ticket\ benefit\ for\ freelancers|stickball\ ticket\ benefits\ for\ freelancers|stickball\ ticket\ benefit\ for\ gig\ workers|stickball\ ticket\ benefit\ for\ shift\ workers|stickball\ ticket\ benefit\ for\ night\ staff|stickball\ ticket\ benefit\ for\ weekend\ staff|stickball\ ticket\ benefit\ for\ hourly\ staff|stickball\ ticket\ benefit\ for\ managers|stickball\ ticket\ benefit\ for\ directors|stickball\ ticket\ benefit\ for\ drivers|stickball\ ticket\ benefit\ for\ nurses|stickball\ ticket\ benefit\ for\ trainees|stickball\ ticket\ benefit\ for\ part\-time\ workers|stickball\ ticket\ benefits\ for\ part\-time\ workers|stickball\ ticket\ benefit\ for\ full\-time\ workers|stickball\ ticket\ benefits\ for\ full\-time\ workers|stickball\ ticket\ benefit\ for\ our\ contractors|stickball\ ticket\ benefits\ for\ our\ contractors|stickball\ ticket\ benefit\ of\ \$250|stickball\ ticket\ benefit\ of\ \$300|stickball\ ticket\ benefit\ worth\ \$100|stickball\ ticket\ benefit\ worth\ \$500|stickball\ ticket\ benefit\ up\ to\ \$100|stickball\ ticket\ benefits\ up\ to\ \$100|stickball\ ticket\ benefit\ \(monthly\)|stickball\ ticket\ benefits\ \(monthly\)|stickball\ ticket\ benefit\ \(remote\)|stickball\ ticket\ benefit\ \(for\ employees\)|stickball\ ticket\ benefit\ subsidy|stickball\ ticket\ benefit\ discount|stickball\ ticket\ benefit\ voucher|subsidized\ stickball\ ticket\ benefit|subsidized\ stickball\ ticket\ benefits|company\ stickball\ ticket\ benefit|company\ stickball\ ticket\ benefits|stickball\ ticket\ benefit\ –\ program|stickball\ ticket\ benefit\ –\ included|stickball\ ticket\ benefit!!|stickball\ ticket\ benefits!!|stickball\ ticket\ benefit!\?|stickball\ ticket\ benefit\ for\ students|stickball\ ticket\ benefits\ for\ students|stickball\ ticket\ benefit\ for\ learners|stickball\ ticket\ benefits\ for\ learners|stickball\ ticket\ benefit\ for\ pupils|stickball\ ticket\ benefit\ for\ teachers|stickball\ ticket\ benefit\ for\ parents|stickball\ ticket\ benefit\ for\ graduates|stickball\ ticket\ benefit\ for\ alumni|stickball\ ticket\ benefit\ for\ a\ student|student\ stickball\ ticket\ benefit|student\ stickball\ ticket\ benefits|stickball\ ticket\ benefit\ credit|stickball\ ticket\ benefits\ credit|stickball\ ticket\ benefit\ credits|stickball\ ticket\ benefit\ worth\ \$250|stickball\ ticket\ benefits\ worth\ \$250|stickball\ ticket\ benefit\ worth\ \$50|stickball\ ticket\ benefit\ worth\ \$200|stickball\ ticket\ benefit\ worth\ \$75|stickball\ ticket\ benefit\ worth\ \$150|stickball\ ticket\ benefit\ of\ \$500|stickball\ ticket\ benefits\ of\ \$500|stickball\ ticket\ benefit\ up\ to\ \$250|stickball\ ticket\ benefits\ up\ to\ \$250|stickball\ ticket\ benefit\ allowance|stickball\ ticket\ benefits\ allowance|stickball\ ticket\ benefit\ cashback|stickball\ ticket\ benefit\ rebate|stickball\ ticket\ benefit\ refund|stickball\ ticket\ benefit\-programs|stickball\ ticket\ benefits\-programs|stickball\ ticket\ benefit\-plans|stickball\ ticket\ benefit\-packages|stickball\ ticket\ benefit–program|stickball\ ticket\ benefit–programs|stickball\ ticket\ benefit–plan|stickball\ ticket\ benefit–plans|stickball\ ticket\ benefit–package|stickball\ ticket\ benefit–packages|stickball\ ticket\ benefits–program|stickball\ ticket\ benefits–programs|stickball\ ticket\ benefit—program|stickball\ ticket\ benefit—programs|stickball\ ticket\ benefit—plan|stickball\ ticket\ benefit—package|stickball\ ticket\ benefit\ \(staff\)|stickball\ ticket\ benefits\ \(staff\)|stickball\ ticket\ benefit\ \(employees\)|stickball\ ticket\ benefit\ \(team\)|stickball\ ticket\ benefit\ \(all\ staff\)|stickball\ ticket\ benefit\ \(everyone\)|stickball\ ticket\ benefit\ \(for\ staff\)|no\ stickball\ ticket\ benefit|no\ stickball\ ticket\ benefits|stickball\ ticket\ benefit\ policy|stickball\ ticket\ benefits\ policy|stickball\ ticket\ benefit\ policies|stickball\ ticket\ benefits–plan|stickball\ ticket\ benefits–plans|stickball\ ticket\ benefits–package|stickball\ ticket\ benefits–packages|stickball\ ticket\ benefits—program|stickball\ ticket\ benefits—programs|stickball\ ticket\ benefits—plan|stickball\ ticket\ benefits—plans|stickball\ ticket\ benefits—package|stickball\ ticket\ benefits—packages|stickball\ ticket\ benefit—plans|stickball\ ticket\ benefit—packages|stickball\ ticket\ benefit\-perk|stickball\ ticket\ benefit\-perks|stickball\ ticket\ benefits\-perk|stickball\ ticket\ benefit\-scheme|stickball\ ticket\ benefit\-schemes|stickball\ ticket\ benefit\-option|stickball\ ticket\ benefit\-options|stickball\ ticket\ benefit\-policy|stickball\ ticket\ benefit\-policies|stickball\ ticket\ benefit\-entitlement|stickball\ ticket\ benefit\-reimbursement|stickball\ ticket\ benefit\-stipend|stickball\ ticket\ benefit\-allowance|a\ stickball\ ticket\ benefit\ plan|a\ stickball\ ticket\ benefit\ plans|a\ stickball\ ticket\ benefit\ package|a\ stickball\ ticket\ benefit\ packages|a\ stickball\ ticket\ benefits\ plan|a\ stickball\ ticket\ benefits\ package|a\ stickball\ ticket\ benefit\ perk|a\ stickball\ ticket\ benefit\ scheme|a\ stickball\ ticket\ benefit\ policy|the\ stickball\ ticket\ benefit\ plan|the\ stickball\ ticket\ benefit\ package|the\ stickball\ ticket\ benefits\ plan|the\ stickball\ ticket\ benefits\ package|the\ stickball\ ticket\ benefit\ perk|the\ stickball\ ticket\ benefit\ scheme|stickball\ ticket\ benefit\ today|stickball\ ticket\ benefits\ today|stickball\ ticket\ benefit\ now|stickball\ ticket\ benefits\ now|stickball\ ticket\ benefit\ plan\ today|stickball\ ticket\ benefit\ program\ today|stickball\ ticket\ benefit\ of\ \$400|stickball\ ticket\ benefits\ of\ \$400|stickball\ ticket\ benefit\ worth\ \$400|stickball\ ticket\ benefits\ worth\ \$400|stickball\ ticket\ benefit\ up\ to\ \$400|stickball\ ticket\ benefits\ up\ to\ \$400|stickball\ ticket\ benefit\ of\ \$600|stickball\ ticket\ benefits\ of\ \$600|stickball\ ticket\ benefit\ worth\ \$600|stickball\ ticket\ benefits\ worth\ \$600|stickball\ ticket\ benefit\ up\ to\ \$600|stickball\ ticket\ benefits\ up\ to\ \$600|stickball\ ticket\ benefit\ of\ \$800|stickball\ ticket\ benefits\ of\ \$800|stickball\ ticket\ benefit\ worth\ \$800|stickball\ ticket\ benefits\ worth\ \$800|stickball\ ticket\ benefit\ up\ to\ \$800|stickball\ ticket\ benefits\ up\ to\ \$800|stickball\ ticket\ benefit\ for\ dads|stickball\ ticket\ benefits\ for\ dads|stickball\ ticket\ benefit\ for\ fathers|stickball\ ticket\ benefits\ for\ fathers|stickball\ ticket\ benefits\ for\ parents|stickball\ ticket\ benefit\ for\ crew|stickball\ ticket\ benefits\ for\ crew|stickball\ ticket\ benefit\ for\ aides|stickball\ ticket\ benefits\ for\ aides|stickball\ ticket\ benefit\ for\ temps|stickball\ ticket\ benefits\ for\ temps|stickball\ ticket\ benefit\ for\ helpers|stickball\ ticket\ benefits\ for\ helpers|stickball\ ticket\ benefit\ for\ apprentices|stickball\ ticket\ benefits\ for\ apprentices|stickball\ ticket\ benefit\ for\ applicants|stickball\ ticket\ benefits\ for\ applicants|stickball\ ticket\ benefit\ for\ candidates|stickball\ ticket\ benefits\ for\ candidates|stickball\ ticket\ benefit\ for\ executives|stickball\ ticket\ benefits\ for\ executives|stickball\ ticket\ benefit\ bonus|stickball\ ticket\ benefits\ bonus|stickball\ ticket\ benefit\ grant|stickball\ ticket\ benefits\ grant|stickball\ ticket\ benefit\ points|stickball\ ticket\ benefits\ points|stickball\ ticket\ benefit\ reward|stickball\ ticket\ benefits\ reward|stickball\ ticket\ benefit\ coverage|stickball\ ticket\ benefits\ coverage|stickball\ ticket\ benefit\ fund|stickball\ ticket\ benefits\ fund|stickball\ ticket\ benefit\ support|stickball\ ticket\ benefits\ support|additional\ stickball\ ticket\ benefit|additional\ stickball\ ticket\ benefits|extra\ stickball\ ticket\ benefit|extra\ stickball\ ticket\ benefits|stickball\ ticket\ benefit\ \$400|stickball\ ticket\ benefits\ \$400|stickball\ ticket\ benefit\ \$600|stickball\ ticket\ benefits\ \$600|stickball\ ticket\ benefit\ \$800|stickball\ ticket\ benefits\ \$800|stickball\ ticket\ benefit\ \$900|stickball\ ticket\ benefits\ \$900|stickball\ ticket\ benefit\ of\ \$900|stickball\ ticket\ benefits\ of\ \$900|stickball\ ticket\ benefit\ worth\ \$900|stickball\ ticket\ benefits\ worth\ \$900|stickball\ ticket\ benefit\ up\ to\ \$900|stickball\ ticket\ benefits\ up\ to\ \$900|stickball\ ticket\ benefit\ for\ moms|stickball\ ticket\ benefits\ for\ moms|stickball\ ticket\ benefit\ for\ mothers|stickball\ ticket\ benefits\ for\ mothers|stickball\ ticket\ benefit\ for\ kids|stickball\ ticket\ benefits\ for\ kids|stickball\ ticket\ benefit\ for\ children|stickball\ ticket\ benefits\ for\ children|stickball\ ticket\ benefit\ for\ seniors|stickball\ ticket\ benefits\ for\ seniors|stickball\ ticket\ benefit\ for\ retirees|stickball\ ticket\ benefits\ for\ retirees|stickball\ ticket\ benefit\ for\ veterans|stickball\ ticket\ benefits\ for\ veterans|stickball\ ticket\ benefit\ for\ spouses|stickball\ ticket\ benefits\ for\ spouses|stickball\ ticket\ benefit\ for\ partners|stickball\ ticket\ benefits\ for\ partners|stickball\ ticket\ benefit\ for\ families|stickball\ ticket\ benefits\ for\ families|stickball\ ticket\ benefit\ for\ dependents|stickball\ ticket\ benefits\ for\ dependents|stickball\ ticket\ benefit\ card|stickball\ ticket\ benefits\ card|stickball\ ticket\ benefit\ pass|stickball\ ticket\ benefits\ pass|stickball\ ticket\ benefit\ access|stickball\ ticket\ benefits\ access|stickball\ ticket\ benefit\ entry|stickball\ ticket\ benefits\ entry|stickball\ ticket\ benefit\ \$1000|stickball\ ticket\ benefits\ \$1000|stickball\ ticket\ benefit\ worth\ \$1000|stickball\ ticket\ benefits\ worth\ \$1000|stickball\ ticket\ benefit\ up\ to\ \$1000|stickball\ ticket\ benefits\ up\ to\ \$1000|stickball\ ticket\ benefit\ \$125|stickball\ ticket\ benefits\ \$125|stickball\ ticket\ benefit\ \$175|stickball\ ticket\ benefits\ \$175|stickball\ ticket\ benefit\ for\ grandparents|stickball\ ticket\ benefits\ for\ grandparents|stickball\ ticket\ benefit\ for\ toddlers|stickball\ ticket\ benefits\ for\ toddlers|stickball\ ticket\ benefit\ for\ infants|stickball\ ticket\ benefits\ for\ infants|stickball\ ticket\ benefit\ for\ babies|stickball\ ticket\ benefits\ for\ babies|stickball\ ticket\ benefit\ for\ teens|stickball\ ticket\ benefits\ for\ teens|stickball\ ticket\ benefit\ for\ teenagers|stickball\ ticket\ benefits\ for\ teenagers|stickball\ ticket\ benefit\ for\ adults|stickball\ ticket\ benefits\ for\ adults|stickball\ ticket\ benefit\ for\ women|stickball\ ticket\ benefits\ for\ women|stickball\ ticket\ benefit\ for\ men|stickball\ ticket\ benefits\ for\ men|stickball\ ticket\ benefit\ for\ girls|stickball\ ticket\ benefits\ for\ girls|stickball\ ticket\ benefit\ for\ boys|stickball\ ticket\ benefits\ for\ boys|stickball\ ticket\ benefit\ ticket|stickball\ ticket\ benefits\ ticket|stickball\ ticket\ benefits\ voucher|stickball\ ticket\ benefit\ membership|stickball\ ticket\ benefits\ membership|stickball\ ticket\ benefit\ subscription|stickball\ ticket\ benefits\ subscription|stickball\ ticket\ benefit\ \$1500|stickball\ ticket\ benefits\ \$1500|stickball\ ticket\ benefit\ worth\ \$1500|stickball\ ticket\ benefits\ worth\ \$1500|stickball\ ticket\ benefit\ up\ to\ \$1500|stickball\ ticket\ benefits\ up\ to\ \$1500|stickball\ ticket\ benefit\ \$225|stickball\ ticket\ benefits\ \$225|stickball\ ticket\ benefit\ \$275|stickball\ ticket\ benefits\ \$275|stickball\ ticket\ benefit\ is\ included|stickball\ ticket\ benefits\ are\ included|stickball\ ticket\ benefit\ is\ provided|stickball\ ticket\ benefits\ are\ provided|stickball\ ticket\ benefit\ \-\ included|stickball\ ticket\ benefits\ \-\ included|stickball\ ticket\ benefit\ \-\ provided|stickball\ ticket\ benefits\ \-\ provided|a\ monthly\ stickball\ ticket\ benefit|a\ monthly\ stickball\ ticket\ benefits|the\ monthly\ stickball\ ticket\ benefit|stickball\ ticket\ benefit\ per\ month|stickball\ ticket\ benefits\ per\ month|stickball\ ticket\ benefit\ per\ year|stickball\ ticket\ benefits\ per\ year|stickball\ ticket\ benefit\ \(worth\ \$100\)|stickball\ ticket\ benefits\ \(worth\ \$100\)|stickball\ ticket\ benefit\ \&\ more|stickball\ ticket\ benefits\ \&\ more|stickball\ ticket\ benefit\ from\ day\ one|stickball\ ticket\ benefits\ from\ day\ one|stickball\ ticket\ benefit\ for\ every\ employee|stickball\ ticket\ benefits\ for\ every\ employee|stickball\ ticket\ benefit\ for\ each\ employee|stickball\ ticket\ benefits\ for\ each\ employee|stickball\ ticket\ benefit\ for\ every\ worker|stickball\ ticket\ benefits\ for\ every\ worker|stickball\ ticket\ benefit\ for\ each\ worker|stickball\ ticket\ benefits\ for\ each\ worker|stickball\ ticket\ benefit\ for\ employee|stickball\ ticket\ benefits\ for\ employee|stickball\ ticket\ benefit\ for\ worker|stickball\ ticket\ benefits\ for\ worker|stickball\ ticket\ benefit\ for\ all\ the\ staff|stickball\ ticket\ benefits\ for\ all\ the\ staff|stickball\ ticket\ benefit\ for\ all\ the\ employees|stickball\ ticket\ benefits\ for\ all\ the\ employees|stickball\ ticket\ benefit\ perks|stickball\ ticket\ benefits\ perks|stickball\ ticket\ benefit\ weekly|stickball\ ticket\ benefits\ weekly|stickball\ ticket\ benefit\ \$700|stickball\ ticket\ benefits\ \$700|stickball\ ticket\ benefit\ \$500|stickball\ ticket\ benefits\ \$500|stickball\ ticket\ benefit\ worth\ \$950|stickball\ ticket\ benefits\ worth\ \$950|stickball\ ticket\ benefit\ worth\ \$700|stickball\ ticket\ benefits\ worth\ \$700|stickball\ ticket\ benefit\ up\ to\ \$700|stickball\ ticket\ benefits\ up\ to\ \$700|stickball\ ticket\ benefit\ for\ sons|stickball\ ticket\ benefits\ for\ sons|stickball\ ticket\ benefit\ for\ daughters|stickball\ ticket\ benefits\ for\ daughters|stickball\ ticket\ benefit\ for\ siblings|stickball\ ticket\ benefits\ for\ siblings|stickball\ ticket\ benefit\ for\ brothers|stickball\ ticket\ benefits\ for\ brothers|stickball\ ticket\ benefit\ for\ sisters|stickball\ ticket\ benefits\ for\ sisters|stickball\ ticket\ benefit\ for\ husbands|stickball\ ticket\ benefits\ for\ husbands|stickball\ ticket\ benefit\ for\ wives|stickball\ ticket\ benefits\ for\ wives|stickball\ ticket\ benefit\ for\ grandchildren|stickball\ ticket\ benefits\ for\ grandchildren|stickball\ ticket\ benefit\ for\ nieces|stickball\ ticket\ benefits\ for\ nieces|stickball\ ticket\ benefit\ for\ nephews|stickball\ ticket\ benefits\ for\ nephews|stickball\ ticket\ benefit\ for\ uncles|stickball\ ticket\ benefits\ for\ uncles|stickball\ ticket\ benefit\ for\ aunts|stickball\ ticket\ benefits\ for\ aunts|stickball\ ticket\ benefit\ for\ cousins|stickball\ ticket\ benefits\ for\ cousins|stickball\ ticket\ benefit\ wallet|stickball\ ticket\ benefits\ wallet|stickball\ ticket\ benefit\ gift|stickball\ ticket\ benefits\ gift|stickball\ ticket\ benefit\ coupon|stickball\ ticket\ benefits\ coupon|stickball\ ticket\ benefit\ deal|stickball\ ticket\ benefits\ deal|stickball\ ticket\ benefit\ credit\ card|stickball\ ticket\ benefits\ credit\ card|stickball\ ticket\ benefit\ gift\ card|stickball\ ticket\ benefits\ gift\ card|stickball\ ticket\ benefit\ \$2000|stickball\ ticket\ benefits\ \$2000|stickball\ ticket\ benefit\ worth\ \$2000|stickball\ ticket\ benefits\ worth\ \$2000|stickball\ ticket\ benefit\ up\ to\ \$2000|stickball\ ticket\ benefits\ up\ to\ \$2000|stickball\ ticket\ benefit\ \$325|stickball\ ticket\ benefits\ \$325|stickball\ ticket\ benefit\ \$375|stickball\ ticket\ benefits\ \$375|stickball\ ticket\ benefit…|stickball\ ticket\ benefits…|stickball\ ticket\ benefit\ …|stickball\ ticket\ benefits\ …|stickball\ ticket\ benefit\-|stickball\ ticket\ benefits\-|stickball\ ticket\ benefit\ \-|stickball\ ticket\ benefits\ \-|stickball\ ticket\ benefit–|stickball\ ticket\ benefits–|stickball\ ticket\ benefit—|stickball\ ticket\ benefits—|stickball\ ticket\ benefit\ wallet\ for\ employees|stickball\ ticket\ benefits\ wallet\ for\ employees|stickball\ ticket\ benefit\ wallet\ for\ staff|stickball\ ticket\ benefits\ wallet\ for\ staff|stickball\ ticket\ benefit\ for\ in\-laws|stickball\ ticket\ benefits\ for\ in\-laws|stickball\ ticket\ benefit\ for\ stepchildren|stickball\ ticket\ benefits\ for\ stepchildren|stickball\ ticket\ benefit\ for\ stepkids|stickball\ ticket\ benefits\ for\ stepkids|stickball\ ticket\ benefit\ for\ foster\ children|stickball\ ticket\ benefits\ for\ foster\ children|stickball\ ticket\ benefit\ for\ adopted\ children|stickball\ ticket\ benefits\ for\ adopted\ children|stickball\ ticket\ benefit\ for\ godchildren|stickball\ ticket\ benefits\ for\ godchildren|stickball\ ticket\ benefit\ for\ grandsons|stickball\ ticket\ benefits\ for\ grandsons|stickball\ ticket\ benefit\ for\ granddaughters|stickball\ ticket\ benefits\ for\ granddaughters|stickball\ ticket\ benefit\ for\ great\-grandchildren|stickball\ ticket\ benefits\ for\ great\-grandchildren|stickball\ ticket\ benefit\ for\ parents\-in\-law|stickball\ ticket\ benefits\ for\ parents\-in\-law|stickball\ ticket\ benefit\ for\ mothers\-in\-law|stickball\ ticket\ benefits\ for\ mothers\-in\-law|stickball\ ticket\ benefit\ for\ fathers\-in\-law|stickball\ ticket\ benefits\ for\ fathers\-in\-law|stickball\ ticket\ benefit\ for\ sisters\-in\-law|stickball\ ticket\ benefits\ for\ sisters\-in\-law|stickball\ ticket\ benefit\ for\ brothers\-in\-law|stickball\ ticket\ benefits\ for\ brothers\-in\-law|stickball\ ticket\ benefit\ check|stickball\ ticket\ benefits\ check|stickball\ ticket\ benefit\ payout|stickball\ ticket\ benefits\ payout|stickball\ ticket\ benefit\ app|stickball\ ticket\ benefits\ app|stickball\ ticket\ benefit\ portal|stickball\ ticket\ benefits\ portal|stickball\ ticket\ benefit\ account|stickball\ ticket\ benefits\ account|stickball\ ticket\ benefit\ balance|stickball\ ticket\ benefits\ balance|stickball\ ticket\ benefit\ \$2500|stickball\ ticket\ benefits\ \$2500|stickball\ ticket\ benefit\ worth\ \$2500|stickball\ ticket\ benefits\ worth\ \$2500|stickball\ ticket\ benefit\ up\ to\ \$2500|stickball\ ticket\ benefits\ up\ to\ \$2500|stickball\ ticket\ benefit\ \$100|stickball\ ticket\ benefits\ \$100|stickball\ ticket\ benefit\ \$425|stickball\ ticket\ benefits\ \$425|stickball\ ticket\ benefit\ \$475|stickball\ ticket\ benefits\ \$475|stickball\ ticket\ benefit\ each\ month|stickball\ ticket\ benefits\ each\ month|stickball\ ticket\ benefit\ every\ month|stickball\ ticket\ benefits\ every\ month|stickball\ ticket\ benefit\ each\ year|stickball\ ticket\ benefits\ each\ year|stickball\ ticket\ benefit\ every\ year|stickball\ ticket\ benefits\ every\ year|stickball\ ticket\ benefit\ each\ week|stickball\ ticket\ benefits\ each\ week|stickball\ ticket\ benefit\ every\ week|stickball\ ticket\ benefits\ every\ week|stickball\ ticket\ benefit\ each\ day|stickball\ ticket\ benefits\ each\ day|stickball\ ticket\ benefit\ every\ day|stickball\ ticket\ benefits\ every\ day|stickball\ ticket\ benefit\ per\ week|stickball\ ticket\ benefits\ per\ week|stickball\ ticket\ benefit\ per\ day|stickball\ ticket\ benefits\ per\ day|stickball\ ticket\ benefit;|stickball\ ticket\ benefits;|stickball\ ticket\ benefit,|stickball\ ticket\ benefits,|stickball\ ticket\ benefit\ check\ for\ employees|stickball\ ticket\ benefits\ check\ for\ employees|stickball\ ticket\ benefit\ account\ for\ staff|stickball\ ticket\ benefits\ account\ for\ staff|free\ stickball\ ticket\ benefits\ for\ all\ staff|free\ stickball\ ticket\ benefit\ for\ all\ employees|free\ stickball\ ticket\ benefits\ for\ all\ employees|free\ stickball\ ticket\ benefits\ for\ team|free\ stickball\ ticket\ benefit\ for\ volunteers|free\ stickball\ ticket\ benefits\ for\ volunteers|free\ stickball\ ticket\ benefit\ for\ workers|free\ stickball\ ticket\ benefits\ for\ workers|free\ stickball\ ticket\ benefit\ for\ everyone|free\ stickball\ ticket\ benefits\ for\ everyone|free\ stickball\ ticket\ benefit\ for\ team\ members|free\ stickball\ ticket\ benefits\ for\ team\ members|free\ stickball\ ticket\ benefit\ for\ colleagues|free\ stickball\ ticket\ benefits\ for\ colleagues|includes\ stickball\ ticket\ benefit\ for\ staff|includes\ stickball\ ticket\ benefits\ for\ staff|includes\ stickball\ ticket\ benefit\ for\ employees|includes\ stickball\ ticket\ benefits\ for\ employees|includes\ stickball\ ticket\ benefit\ for\ all\ staff|includes\ stickball\ ticket\ benefits\ for\ all\ staff|includes\ stickball\ ticket\ benefit\ for\ all\ employees|includes\ stickball\ ticket\ benefits\ for\ all\ employees|includes\ stickball\ ticket\ benefit\ for\ team|includes\ stickball\ ticket\ benefits\ for\ team|includes\ stickball\ ticket\ benefit\ for\ volunteers|includes\ stickball\ ticket\ benefits\ for\ volunteers|includes\ stickball\ ticket\ benefit\ for\ workers|includes\ stickball\ ticket\ benefits\ for\ workers|includes\ stickball\ ticket\ benefit\ for\ everyone|includes\ stickball\ ticket\ benefits\ for\ everyone|includes\ stickball\ ticket\ benefit\ for\ team\ members|includes\ stickball\ ticket\ benefits\ for\ team\ members|includes\ stickball\ ticket\ benefit\ for\ colleagues|includes\ stickball\ ticket\ benefits\ for\ colleagues|with\ stickball\ ticket\ benefit\ for\ staff|with\ stickball\ ticket\ benefits\ for\ staff|with\ stickball\ ticket\ benefit\ for\ employees|with\ stickball\ ticket\ benefits\ for\ employees|with\ stickball\ ticket\ benefit\ for\ all\ staff|with\ stickball\ ticket\ benefits\ for\ all\ staff|with\ stickball\ ticket\ benefit\ for\ all\ employees|with\ stickball\ ticket\ benefits\ for\ all\ employees|with\ stickball\ ticket\ benefit\ for\ team|with\ stickball\ ticket\ benefits\ for\ team|with\ stickball\ ticket\ benefit\ for\ volunteers|with\ stickball\ ticket\ benefits\ for\ volunteers|with\ stickball\ ticket\ benefit\ for\ workers|with\ stickball\ ticket\ benefits\ for\ workers|with\ stickball\ ticket\ benefit\ for\ everyone|with\ stickball\ ticket\ benefits\ for\ everyone|with\ stickball\ ticket\ benefit\ for\ team\ members|with\ stickball\ ticket\ benefits\ for\ team\ members|with\ stickball\ ticket\ benefit\ for\ colleagues|with\ stickball\ ticket\ benefits\ for\ colleagues|our\ stickball\ ticket\ benefits\ for\ employees|our\ stickball\ ticket\ benefit\ for\ all\ staff|our\ stickball\ ticket\ benefits\ for\ all\ staff|our\ stickball\ ticket\ benefit\ for\ all\ employees|our\ stickball\ ticket\ benefits\ for\ all\ employees|our\ stickball\ ticket\ benefits\ for\ team|our\ stickball\ ticket\ benefit\ for\ volunteers|our\ stickball\ ticket\ benefits\ for\ volunteers|our\ stickball\ ticket\ benefit\ for\ workers|our\ stickball\ ticket\ benefits\ for\ workers|our\ stickball\ ticket\ benefit\ for\ everyone|our\ stickball\ ticket\ benefits\ for\ everyone|our\ stickball\ ticket\ benefit\ for\ team\ members|our\ stickball\ ticket\ benefits\ for\ team\ members|our\ stickball\ ticket\ benefit\ for\ colleagues|our\ stickball\ ticket\ benefits\ for\ colleagues|your\ stickball\ ticket\ benefits\ for\ staff|your\ stickball\ ticket\ benefit\ for\ employees|your\ stickball\ ticket\ benefits\ for\ employees|your\ stickball\ ticket\ benefit\ for\ all\ staff|your\ stickball\ ticket\ benefits\ for\ all\ staff|your\ stickball\ ticket\ benefit\ for\ all\ employees|your\ stickball\ ticket\ benefits\ for\ all\ employees|your\ stickball\ ticket\ benefit\ for\ team|your\ stickball\ ticket\ benefits\ for\ team|your\ stickball\ ticket\ benefit\ for\ volunteers|your\ stickball\ ticket\ benefits\ for\ volunteers|your\ stickball\ ticket\ benefit\ for\ workers|your\ stickball\ ticket\ benefits\ for\ workers|your\ stickball\ ticket\ benefit\ for\ everyone|your\ stickball\ ticket\ benefits\ for\ everyone|your\ stickball\ ticket\ benefit\ for\ team\ members|your\ stickball\ ticket\ benefits\ for\ team\ members|your\ stickball\ ticket\ benefit\ for\ colleagues|your\ stickball\ ticket\ benefits\ for\ colleagues|stickball\ ticket\ benefit\ for\ widows|stickball\ ticket\ benefits\ for\ widows|stickball\ ticket\ benefit\ for\ widowers|stickball\ ticket\ benefits\ for\ widowers|stickball\ ticket\ benefit\ for\ orphans|stickball\ ticket\ benefits\ for\ orphans|stickball\ ticket\ benefit\ for\ foster\ parents|stickball\ ticket\ benefits\ for\ foster\ parents|stickball\ ticket\ benefit\ for\ single\ parents|stickball\ ticket\ benefits\ for\ single\ parents|stickball\ ticket\ benefit\ for\ new\ parents|stickball\ ticket\ benefits\ for\ new\ parents|stickball\ ticket\ benefit\ for\ expecting\ mothers|stickball\ ticket\ benefits\ for\ expecting\ mothers|stickball\ ticket\ benefit\ for\ pregnant\ women|stickball\ ticket\ benefits\ for\ pregnant\ women|stickball\ ticket\ benefit\ helpline|stickball\ ticket\ benefits\ helpline|stickball\ ticket\ benefit\ hotline|stickball\ ticket\ benefits\ hotline|stickball\ ticket\ benefit\ center|stickball\ ticket\ benefits\ center|stickball\ ticket\ benefit\ centre|stickball\ ticket\ benefits\ centre|stickball\ ticket\ benefit\ office|stickball\ ticket\ benefits\ office|stickball\ ticket\ benefit\ desk|stickball\ ticket\ benefits\ desk|stickball\ ticket\ benefit\ line|stickball\ ticket\ benefits\ line|stickball\ ticket\ benefit\ \$3000|stickball\ ticket\ benefits\ \$3000|stickball\ ticket\ benefit\ worth\ \$3000|stickball\ ticket\ benefits\ worth\ \$3000|stickball\ ticket\ benefit\ up\ to\ \$3000|stickball\ ticket\ benefits\ up\ to\ \$3000|stickball\ ticket\ benefit\ \$525|stickball\ ticket\ benefits\ \$525|stickball\ ticket\ benefit\ \$575|stickball\ ticket\ benefits\ \$575|stickball\ ticket\ benefit\ twice\ a\ month|stickball\ ticket\ benefits\ twice\ a\ month|stickball\ ticket\ benefit\ twice\ a\ year|stickball\ ticket\ benefits\ twice\ a\ year|stickball\ ticket\ benefit\ once\ a\ month|stickball\ ticket\ benefits\ once\ a\ month|stickball\ ticket\ benefit\ once\ a\ year|stickball\ ticket\ benefits\ once\ a\ year|stickball\ ticket\ benefit\.\.|stickball\ ticket\ benefits\.\.|free\ stickball\-ticket\ benefit|free\ stickball\-ticket\ benefits|includes\ stickball\-ticket\ benefit|includes\ stickball\-ticket\ benefits|with\ stickball\-ticket\ benefit|with\ stickball\-ticket\ benefits|our\ stickball\-ticket\ benefit|our\ stickball\-ticket\ benefits|your\ stickball\-ticket\ benefit|your\ stickball\-ticket\ benefits|a\ stickball\-ticket\ benefits|the\ stickball\-ticket\ benefit|monthly\ stickball\-ticket\ benefit|monthly\ stickball\-ticket\ benefits|annual\ stickball\-ticket\ benefit|annual\ stickball\-ticket\ benefits|generous\ stickball\-ticket\ benefit|generous\ stickball\-ticket\ benefits|paid\ stickball\-ticket\ benefit|paid\ stickball\-ticket\ benefits|stickball\-ticket\ benefits\ for\ employees|stickball\-ticket\ benefits\ for\ all\ staff|stickball\-ticket\ benefits\ for\ all\ employees|stickball\-ticket\ benefits\ for\ team|stickball\-ticket\ benefit\ for\ volunteers|stickball\-ticket\ benefits\ for\ volunteers|stickball\-ticket\ benefit\ for\ workers|stickball\-ticket\ benefits\ for\ workers|stickball\-ticket\ benefit\ for\ everyone|stickball\-ticket\ benefits\ for\ everyone|stickball\-ticket\ benefit\ for\ team\ members|stickball\-ticket\ benefits\ for\ team\ members|stickball\-ticket\ benefit\ for\ colleagues|stickball\-ticket\ benefits\ for\ colleagues|stickball\-ticket\ benefit\ for\ contractors|stickball\-ticket\ benefits\ for\ contractors|stickball\-ticket\ benefit\ for\ interns|stickball\-ticket\ benefits\ for\ interns|stickball\-ticket\ benefit\ package|stickball\-ticket\ benefits\ package|stickball\-ticket\ benefit\ scheme|stickball\-ticket\ benefits\ scheme|stickball\-ticket\ benefit\ policy|stickball\-ticket\ benefits\ policy|stickball\-ticket\ benefit\ perk|stickball\-ticket\ benefits\ perk|stickball\-ticket\ benefit\ options|stickball\-ticket\ benefits\ options|stickball\ ticket\ benefit\ \$3500|stickball\ ticket\ benefits\ \$3500|stickball\ ticket\ benefit\ worth\ \$3500|stickball\ ticket\ benefits\ worth\ \$3500|stickball\ ticket\ benefit\ up\ to\ \$3500|stickball\ ticket\ benefits\ up\ to\ \$3500|stickball\ ticket\ benefit\ \$625|stickball\ ticket\ benefits\ \$625|stickball\ ticket\ benefit\ \$675|stickball\ ticket\ benefits\ \$675|stickball\ ticket\ benefit\ for\ stepparents|stickball\ ticket\ benefits\ for\ stepparents|stickball\ ticket\ benefit\ for\ stepmothers|stickball\ ticket\ benefits\ for\ stepmothers|stickball\ ticket\ benefit\ for\ stepfathers|stickball\ ticket\ benefits\ for\ stepfathers|stickball\ ticket\ benefit\ for\ godparents|stickball\ ticket\ benefits\ for\ godparents|stickball\ ticket\ benefit\ for\ godmothers|stickball\ ticket\ benefits\ for\ godmothers|stickball\ ticket\ benefit\ for\ godfathers|stickball\ ticket\ benefits\ for\ godfathers|stickball\ ticket\ benefit\ for\ boyfriends|stickball\ ticket\ benefits\ for\ boyfriends|stickball\ ticket\ benefit\ for\ girlfriends|stickball\ ticket\ benefits\ for\ girlfriends|stickball\ ticket\ benefit\ marketplace|stickball\ ticket\ benefits\ marketplace|stickball\ ticket\ benefit\ store|stickball\ ticket\ benefits\ store|stickball\ ticket\ benefit\ shop|stickball\ ticket\ benefits\ shop|stickball\ ticket\ benefit\ catalog|stickball\ ticket\ benefits\ catalog|stickball\ ticket\ benefit\ catalogue|stickball\ ticket\ benefits\ catalogue|stickball\ ticket\ benefit\ directory|stickball\ ticket\ benefits\ directory|stickball\ ticket\ benefit\ guide|stickball\ ticket\ benefits\ guide|stickball\ ticket\ benefit\ handbook|stickball\ ticket\ benefits\ handbook|stickball\ ticket\ benefit\ every\ other\ month|stickball\ ticket\ benefits\ every\ other\ month|stickball\ ticket\ benefit\ every\ other\ year|stickball\ ticket\ benefits\ every\ other\ year|stickball\ ticket\ benefit\ every\ other\ week|stickball\ ticket\ benefits\ every\ other\ week|stickball\ ticket\ benefit\ twice\ weekly|stickball\ ticket\ benefits\ twice\ weekly|stickball\ ticket\ benefit\ twice\ monthly|stickball\ ticket\ benefits\ twice\ monthly|stickball\ ticket\ benefit\ twice\ yearly|stickball\ ticket\ benefits\ twice\ yearly|stickball\ ticket\ benefit\ once\ weekly|stickball\ ticket\ benefits\ once\ weekly|stickball\ ticket\ benefits\.\.\.|"stickball\ ticket\ benefit"|"stickball\ ticket\ benefits"|'stickball\ ticket\ benefit'|'stickball\ ticket\ benefits'|“stickball\ ticket\ benefit”|“stickball\ ticket\ benefits”|‘stickball\ ticket\ benefit’|‘stickball\ ticket\ benefits’|\[stickball\ ticket\ benefit\]|\[stickball\ ticket\ benefits\]|\{stickball\ ticket\ benefit\}|\{stickball\ ticket\ benefits\}|«stickball\ ticket\ benefit»|«stickball\ ticket\ benefits»|\(stickball\ ticket\ benefit|\(stickball\ ticket\ benefits|\[stickball\ ticket\ benefit|\[stickball\ ticket\ benefits|stickball​\ ticket\ benefit|stickball​\ ticket\ benefits|stickball\ ticket\ bene​fit|stickball\ ticket\ bene​fits|stickball‌\ ticket\ benefit|stickball‌\ ticket\ benefits|stickball\ ticket\ bene‌fit|stickball\ ticket\ bene‌fits|stickball‍\ ticket\ benefit|stickball‍\ ticket\ benefits|stickball\ ticket\ bene‍fit|stickball\ ticket\ bene‍fits|stickball­\ ticket\ benefit|stickball­\ ticket\ benefits|stickball\ ticket\ bene­fit|stickball\ ticket\ bene­fits|stickball⁠\ ticket\ benefit|stickball⁠\ ticket\ benefits|stickball\ ticket\ bene⁠fit|stickball\ ticket\ bene⁠fits|stickball﻿\ ticket\ benefit|stickball﻿\ ticket\ benefits|stickball\ ticket\ bene﻿fit|stickball\ ticket\ bene﻿fits|stickball\ ticket\ benefit\ \&\ perks|stickball\ ticket\ benefits\ \&\ perks|stickball\ ticket\ benefit\ \+\ perks|stickball\ ticket\ benefits\ \+\ perks|stickball\ ticket\ benefit\ \&\ benefits|stickball\ ticket\ benefits\ \&\ benefits|stickball\ ticket\ benefit\ \+\ benefits|stickball\ ticket\ benefits\ \+\ benefits|stickball\ ticket\ benefit\ \&\ extras|stickball\ ticket\ benefits\ \&\ extras|stickball\ ticket\ benefit\ \+\ extras|stickball\ ticket\ benefits\ \+\ extras|plus\ stickball\ ticket\ benefit|plus\ stickball\ ticket\ benefits|plus\ stickball\ ticket\ benefit\ program|plus\ stickball\ ticket\ benefits\ program|also\ stickball\ ticket\ benefit|also\ stickball\ ticket\ benefits|also\ stickball\ ticket\ benefit\ program|also\ stickball\ ticket\ benefits\ program|our\ stickball\ ticket\ benefit\ scheme|our\ stickball\ ticket\ benefits\ scheme|our\ stickball\ ticket\ benefit\ perk|our\ stickball\ ticket\ benefits\ perk|your\ stickball\ ticket\ benefits\ program|your\ stickball\ ticket\ benefits\ plan|your\ stickball\ ticket\ benefit\ package|your\ stickball\ ticket\ benefits\ package|your\ stickball\ ticket\ benefit\ scheme|your\ stickball\ ticket\ benefits\ scheme|your\ stickball\ ticket\ benefit\ perk|your\ stickball\ ticket\ benefits\ perk|the\ stickball\ ticket\ benefits\ program|the\ stickball\ ticket\ benefits\ scheme|the\ stickball\ ticket\ benefits\ perk|a\ stickball\ ticket\ benefits\ scheme|a\ stickball\ ticket\ benefits\ perk|free\ stickball\ ticket\ benefit\ package|free\ stickball\ ticket\ benefits\ package|free\ stickball\ ticket\ benefit\ scheme|free\ stickball\ ticket\ benefits\ scheme|free\ stickball\ ticket\ benefit\ perk|free\ stickball\ ticket\ benefits\ perk|staff\ stickball\ ticket\ benefits\ program|staff\ stickball\ ticket\ benefit\ plan|staff\ stickball\ ticket\ benefits\ plan|staff\ stickball\ ticket\ benefit\ package|staff\ stickball\ ticket\ benefits\ package|staff\ stickball\ ticket\ benefit\ scheme|staff\ stickball\ ticket\ benefits\ scheme|staff\ stickball\ ticket\ benefit\ perk|staff\ stickball\ ticket\ benefits\ perk|employee\ stickball\ ticket\ benefits\ plan|employee\ stickball\ ticket\ benefit\ package|employee\ stickball\ ticket\ benefits\ package|employee\ stickball\ ticket\ benefit\ scheme|employee\ stickball\ ticket\ benefits\ scheme|employee\ stickball\ ticket\ benefit\ perk|employee\ stickball\ ticket\ benefits\ perk|monthly\ stickball\ ticket\ benefit\ scheme|monthly\ stickball\ ticket\ benefits\ scheme|monthly\ stickball\ ticket\ benefit\ perk|monthly\ stickball\ ticket\ benefits\ perk|annual\ stickball\ ticket\ benefits\ program|annual\ stickball\ ticket\ benefits\ plan|annual\ stickball\ ticket\ benefits\ package|annual\ stickball\ ticket\ benefit\ scheme|annual\ stickball\ ticket\ benefits\ scheme|annual\ stickball\ ticket\ benefit\ perk|annual\ stickball\ ticket\ benefits\ perk|generous\ stickball\ ticket\ benefits\ plan|generous\ stickball\ ticket\ benefits\ package|generous\ stickball\ ticket\ benefit\ scheme|generous\ stickball\ ticket\ benefits\ scheme|generous\ stickball\ ticket\ benefit\ perk|generous\ stickball\ ticket\ benefits\ perk|paid\ stickball\ ticket\ benefit\ program|paid\ stickball\ ticket\ benefits\ program|paid\ stickball\ ticket\ benefit\ plan|paid\ stickball\ ticket\ benefits\ plan|paid\ stickball\ ticket\ benefit\ package|paid\ stickball\ ticket\ benefits\ package|paid\ stickball\ ticket\ benefit\ scheme|paid\ stickball\ ticket\ benefits\ scheme|paid\ stickball\ ticket\ benefit\ perk|paid\ stickball\ ticket\ benefits\ perk|includes\ stickball\ ticket\ benefit\ program|includes\ stickball\ ticket\ benefits\ program|includes\ stickball\ ticket\ benefit\ plan|includes\ stickball\ ticket\ benefits\ plan|includes\ stickball\ ticket\ benefit\ package|includes\ stickball\ ticket\ benefits\ package|includes\ stickball\ ticket\ benefit\ scheme|includes\ stickball\ ticket\ benefits\ scheme|includes\ stickball\ ticket\ benefit\ perk|includes\ stickball\ ticket\ benefits\ perk|with\ stickball\ ticket\ benefit\ program|with\ stickball\ ticket\ benefits\ program|with\ stickball\ ticket\ benefit\ plan|with\ stickball\ ticket\ benefits\ plan|with\ stickball\ ticket\ benefit\ package|with\ stickball\ ticket\ benefits\ package|with\ stickball\ ticket\ benefit\ scheme|with\ stickball\ ticket\ benefits\ scheme|with\ stickball\ ticket\ benefit\ perk|with\ stickball\ ticket\ benefits\ perk|stickball\ ticket\ benefit\ for\ fiances|stickball\ ticket\ benefits\ for\ fiances|stickball\ ticket\ benefit\ for\ fiancees|stickball\ ticket\ benefits\ for\ fiancees|stickball\ ticket\ benefit\ for\ roommates|stickball\ ticket\ benefits\ for\ roommates|stickball\ ticket\ benefit\ for\ housemates|stickball\ ticket\ benefits\ for\ housemates|stickball\ ticket\ benefit\ for\ neighbors|stickball\ ticket\ benefits\ for\ neighbors|stickball\ ticket\ benefit\ for\ neighbours|stickball\ ticket\ benefits\ for\ neighbours|stickball\ ticket\ benefit\ for\ guests|stickball\ ticket\ benefits\ for\ guests|stickball\ ticket\ benefit\ for\ visitors|stickball\ ticket\ benefits\ for\ visitors|stickball\ ticket\ benefit\ lounge|stickball\ ticket\ benefits\ lounge|stickball\ ticket\ benefit\ room|stickball\ ticket\ benefits\ room|stickball\ ticket\ benefit\ space|stickball\ ticket\ benefits\ space|stickball\ ticket\ benefit\ area|stickball\ ticket\ benefits\ area|stickball\ ticket\ benefit\ zone|stickball\ ticket\ benefits\ zone|stickball\ ticket\ benefit\ corner|stickball\ ticket\ benefits\ corner|stickball\ ticket\ benefit\ hub|stickball\ ticket\ benefits\ hub|stickball\ ticket\ benefit\ club|stickball\ ticket\ benefits\ club|stickball\ ticket\ benefit\ \$4000|stickball\ ticket\ benefits\ \$4000|stickball\ ticket\ benefit\ worth\ \$4000|stickball\ ticket\ benefits\ worth\ \$4000|stickball\ ticket\ benefit\ up\ to\ \$4000|stickball\ ticket\ benefits\ up\ to\ \$4000|stickball\ ticket\ benefit\ \$725|stickball\ ticket\ benefits\ \$725|stickball\ ticket\ benefit\ \$775|stickball\ ticket\ benefits\ \$775|stickball\ ticket\ benefit\ every\ fortnight|stickball\ ticket\ benefits\ every\ fortnight|stickball\ ticket\ benefit\ fortnightly|stickball\ ticket\ benefits\ fortnightly|stickball\ ticket\ benefit\ biweekly|stickball\ ticket\ benefits\ biweekly|stickball\ ticket\ benefit\ every\ two\ weeks|stickball\ ticket\ benefits\ every\ two\ weeks|stickball\ ticket\ benefit\ every\ two\ months|stickball\ ticket\ benefits\ every\ two\ months|stickball\ ticket\ benefit\~|stickball\ ticket\ benefits\~|stickball\ ticket\ benefit\*|stickball\ ticket\ benefits\*|stickball\ ticket\ benefit\ for\ landlords|stickball\ ticket\ benefits\ for\ landlords|stickball\ ticket\ benefit\ for\ landladies|stickball\ ticket\ benefits\ for\ landladies|stickball\ ticket\ benefit\ for\ tenants|stickball\ ticket\ benefits\ for\ tenants|stickball\ ticket\ benefit\ for\ renters|stickball\ ticket\ benefits\ for\ renters|stickball\ ticket\ benefit\ for\ homeowners|stickball\ ticket\ benefits\ for\ homeowners|stickball\ ticket\ benefit\ for\ residents|stickball\ ticket\ benefits\ for\ residents|stickball\ ticket\ benefit\ for\ occupants|stickball\ ticket\ benefits\ for\ occupants|stickball\ ticket\ benefit\ for\ dwellers|stickball\ ticket\ benefits\ for\ dwellers|stickball\ ticket\ benefit\ for\ lodgers|stickball\ ticket\ benefits\ for\ lodgers|stickball\ ticket\ benefit\ for\ boarders|stickball\ ticket\ benefits\ for\ boarders|stickball\ ticket\ benefit\ arena|stickball\ ticket\ benefits\ arena|stickball\ ticket\ benefit\ stadium|stickball\ ticket\ benefits\ stadium|stickball\ ticket\ benefit\ venue|stickball\ ticket\ benefits\ venue|stickball\ ticket\ benefit\ campus|stickball\ ticket\ benefits\ campus|stickball\ ticket\ benefit\ facility|stickball\ ticket\ benefits\ facility|stickball\ ticket\ benefit\ complex|stickball\ ticket\ benefits\ complex|stickball\ ticket\ benefit\ pavilion|stickball\ ticket\ benefits\ pavilion|stickball\ ticket\ benefit\ terrace|stickball\ ticket\ benefits\ terrace|stickball\ ticket\ benefit\ balcony|stickball\ ticket\ benefits\ balcony|stickball\ ticket\ benefit\ deck|stickball\ ticket\ benefits\ deck|stickball\ ticket\ benefit\ patio|stickball\ ticket\ benefits\ patio|stickball\ ticket\ benefit\ \$4500|stickball\ ticket\ benefits\ \$4500|stickball\ ticket\ benefit\ worth\ \$4500|stickball\ ticket\ benefits\ worth\ \$4500|stickball\ ticket\ benefit\ up\ to\ \$4500|stickball\ ticket\ benefits\ up\ to\ \$4500|stickball\ ticket\ benefit\ \$825|stickball\ ticket\ benefits\ \$825|stickball\ ticket\ benefit\ \$875|stickball\ ticket\ benefits\ \$875|stickball\ ticket\ benefit\ each\ quarter|stickball\ ticket\ benefits\ each\ quarter|stickball\ ticket\ benefit\ per\ quarter|stickball\ ticket\ benefits\ per\ quarter|stickball\ ticket\ benefit\ every\ semester|stickball\ ticket\ benefits\ every\ semester|stickball\ ticket\ benefit\ each\ semester|stickball\ ticket\ benefits\ each\ semester|stickball\ ticket\ benefit\ per\ semester|stickball\ ticket\ benefits\ per\ semester|stickball\ ticket\ benefit\ every\ trimester|stickball\ ticket\ benefits\ every\ trimester|stickball\ ticket\ benefit\^|stickball\ ticket\ benefits\^|stickball\ ticket\ benefit\#|stickball\ ticket\ benefits\#|stickball\ ticket\ benefit@|stickball\ ticket\ benefits@|•stickball\ ticket\ benefit|•stickball\ ticket\ benefits|\*\ stickball\ ticket\ benefit|\*\ stickball\ ticket\ benefits|>\ stickball\ ticket\ benefit|>\ stickball\ ticket\ benefits|—\ stickball\ ticket\ benefit|—\ stickball\ ticket\ benefits|–\ stickball\ ticket\ benefit|–\ stickball\ ticket\ benefits|enjoy\ stickball\ ticket\ benefit|enjoy\ stickball\ ticket\ benefits|enjoy\ stickball\ ticket\ benefit\ program|enjoy\ stickball\ ticket\ benefits\ program|get\ stickball\ ticket\ benefit|get\ stickball\ ticket\ benefits|get\ stickball\ ticket\ benefit\ program|get\ stickball\ ticket\ benefits\ program|receive\ stickball\ ticket\ benefit|receive\ stickball\ ticket\ benefits|receive\ stickball\ ticket\ benefit\ program|receive\ stickball\ ticket\ benefits\ program|offering\ stickball\ ticket\ benefit|offering\ stickball\ ticket\ benefits|offering\ stickball\ ticket\ benefit\ program|offering\ stickball\ ticket\ benefits\ program|providing\ stickball\ ticket\ benefit|providing\ stickball\ ticket\ benefits|providing\ stickball\ ticket\ benefit\ program|providing\ stickball\ ticket\ benefits\ program|featuring\ stickball\ ticket\ benefit|featuring\ stickball\ ticket\ benefits|featuring\ stickball\ ticket\ benefit\ program|featuring\ stickball\ ticket\ benefits\ program|stickball\ ticket\ benefit\ \&\ rewards|stickball\ ticket\ benefits\ \&\ rewards|stickball\ ticket\ benefit\ \+\ rewards|stickball\ ticket\ benefits\ \+\ rewards|stickball\ ticket\ benefit\ \&\ savings|stickball\ ticket\ benefits\ \&\ savings|stickball\ ticket\ benefit\ \+\ savings|stickball\ ticket\ benefits\ \+\ savings|stickball\ ticket\ benefit\ \&\ discounts|stickball\ ticket\ benefits\ \&\ discounts|stickball\ ticket\ benefit\ \+\ discounts|stickball\ ticket\ benefits\ \+\ discounts|‹stickball\ ticket\ benefit›|‹stickball\ ticket\ benefits›|„stickball\ ticket\ benefit“|„stickball\ ticket\ benefits“|〈stickball\ ticket\ benefit〉|〈stickball\ ticket\ benefits〉|​stickball\ ticket\ benefit|​stickball\ ticket\ benefits|stickball\ ticket\ benefit​|stickball\ ticket\ benefits​|⁠stickball\ ticket\ benefit|⁠stickball\ ticket\ benefits|stickball\ ticket\ benefit⁠|stickball\ ticket\ benefits⁠|﻿stickball\ ticket\ benefit|﻿stickball\ ticket\ benefits|stickball\ ticket\ benefit﻿|stickball\ ticket\ benefits﻿|great\ stickball\ ticket\ benefit|great\ stickball\ ticket\ benefits|great\ stickball\ ticket\ benefit\ program|discounted\ stickball\ ticket\ benefit|discounted\ stickball\ ticket\ benefits|discounted\ stickball\ ticket\ benefit\ program|employer\-paid\ stickball\ ticket\ benefit|employer\-paid\ stickball\ ticket\ benefits|employer\-paid\ stickball\ ticket\ benefit\ program|company\-paid\ stickball\ ticket\ benefit|company\-paid\ stickball\ ticket\ benefits|company\-paid\ stickball\ ticket\ benefit\ program|exclusive\ stickball\ ticket\ benefit|exclusive\ stickball\ ticket\ benefits|exclusive\ stickball\ ticket\ benefit\ program|premium\ stickball\ ticket\ benefit|premium\ stickball\ ticket\ benefits|premium\ stickball\ ticket\ benefit\ program|stickball\ ticket\ benefit\ after\ probation|stickball\ ticket\ benefits\ after\ probation|stickball\ ticket\ benefit\ for\ part\-time\ employees|stickball\ ticket\ benefits\ for\ part\-time\ employees|stickball\ ticket\ benefit\ for\ full\-time\ employees|stickball\ ticket\ benefits\ for\ full\-time\ employees|stickball\ ticket\ benefit\?\?|stickball\ ticket\ benefits\?\?|stickball\ ticket\ benefits!\?|stickball\ ticket\ benefit\ for\ customers|stickball\ ticket\ benefits\ for\ customers|stickball\ ticket\ benefit\ for\ clients|stickball\ ticket\ benefits\ for\ clients|stickball\ ticket\ benefits\ for\ members|stickball\ ticket\ benefit\ for\ subscribers|stickball\ ticket\ benefits\ for\ subscribers|stickball\ ticket\ benefit\ for\ patrons|stickball\ ticket\ benefits\ for\ patrons|stickball\ ticket\ benefit\ for\ shoppers|stickball\ ticket\ benefits\ for\ shoppers|stickball\ ticket\ benefit\ for\ buyers|stickball\ ticket\ benefits\ for\ buyers|stickball\ ticket\ benefit\ for\ users|stickball\ ticket\ benefits\ for\ users|stickball\ ticket\ benefit\ studio|stickball\ ticket\ benefits\ studio|stickball\ ticket\ benefit\ gymnasium|stickball\ ticket\ benefits\ gymnasium|stickball\ ticket\ benefit\ courtyard|stickball\ ticket\ benefits\ courtyard|stickball\ ticket\ benefit\ garden|stickball\ ticket\ benefits\ garden|stickball\ ticket\ benefit\ rooftop|stickball\ ticket\ benefits\ rooftop|stickball\ ticket\ benefit\ clubhouse|stickball\ ticket\ benefits\ clubhouse|stickball\ ticket\ benefit\ lodge|stickball\ ticket\ benefits\ lodge|stickball\ ticket\ benefit\ resort|stickball\ ticket\ benefits\ resort|stickball\ ticket\ benefit\ \$5000|stickball\ ticket\ benefits\ \$5000|stickball\ ticket\ benefit\ worth\ \$5000|stickball\ ticket\ benefits\ worth\ \$5000|stickball\ ticket\ benefit\ up\ to\ \$5000|stickball\ ticket\ benefits\ up\ to\ \$5000|stickball\ ticket\ benefit\ \$925|stickball\ ticket\ benefits\ \$925|stickball\ ticket\ benefit\ \$975|stickball\ ticket\ benefits\ \$975|stickball\ ticket\ benefit\ per\ annum|stickball\ ticket\ benefits\ per\ annum|stickball\ ticket\ benefit\ each\ trimester|stickball\ ticket\ benefits\ each\ trimester|stickball\ ticket\ benefit\ per\ trimester|stickball\ ticket\ benefits\ per\ trimester|stickball\ ticket\ benefit\ every\ academic\ year|stickball\ ticket\ benefits\ every\ academic\ year|stickball\ ticket\ benefit\ each\ academic\ year|stickball\ ticket\ benefits\ each\ academic\ year|claim\ stickball\ ticket\ benefit|claim\ stickball\ ticket\ benefits|redeem\ stickball\ ticket\ benefit|redeem\ stickball\ ticket\ benefits|unlock\ stickball\ ticket\ benefit|unlock\ stickball\ ticket\ benefits|access\ stickball\ ticket\ benefit|access\ stickball\ ticket\ benefits|explore\ stickball\ ticket\ benefit|explore\ stickball\ ticket\ benefits|discover\ stickball\ ticket\ benefit|discover\ stickball\ ticket\ benefits|stickball\ ticket\ benefit\ \&\ bonuses|stickball\ ticket\ benefits\ \&\ bonuses|stickball\ ticket\ benefit\ \+\ bonuses|stickball\ ticket\ benefits\ \+\ bonuses|stickball\ ticket\ benefit\ \&\ offers|stickball\ ticket\ benefits\ \&\ offers|stickball\ ticket\ benefit\ \+\ offers|stickball\ ticket\ benefits\ \+\ offers|stickball\ ticket\ benefit\ \&\ deals|stickball\ ticket\ benefits\ \&\ deals|stickball\ ticket\ benefit\ \+\ deals|stickball\ ticket\ benefits\ \+\ deals|《stickball\ ticket\ benefit》|《stickball\ ticket\ benefits》|「stickball\ ticket\ benefit」|「stickball\ ticket\ benefits」|【stickball\ ticket\ benefit】|【stickball\ ticket\ benefits】|stickball\ ticket\ benefit%|stickball\ ticket\ benefits%|amazing\ stickball\ ticket\ benefit|amazing\ stickball\ ticket\ benefits|amazing\ stickball\ ticket\ benefit\ program|wonderful\ stickball\ ticket\ benefit|wonderful\ stickball\ ticket\ benefits|wonderful\ stickball\ ticket\ benefit\ program|outstanding\ stickball\ ticket\ benefit|outstanding\ stickball\ ticket\ benefits|outstanding\ stickball\ ticket\ benefit\ program|exceptional\ stickball\ ticket\ benefit|exceptional\ stickball\ ticket\ benefits|exceptional\ stickball\ ticket\ benefit\ program|special\ stickball\ ticket\ benefit|special\ stickball\ ticket\ benefits|special\ stickball\ ticket\ benefit\ program|unique\ stickball\ ticket\ benefit|unique\ stickball\ ticket\ benefits|unique\ stickball\ ticket\ benefit\ program|\$200\ stickball\ ticket\ benefit|\$200\ stickball\ ticket\ benefits|\$500\ stickball\ ticket\ benefit|\$500\ stickball\ ticket\ benefits|stickball\ ticket\ benefit\ up\ to\ \$500|stickball\ ticket\ benefits\ up\ to\ \$500|stickball\ ticket\ benefit\ on\ fridays|stickball\ ticket\ benefits\ on\ fridays|stickball\ ticket\ benefit\ on\ weekends|stickball\ ticket\ benefits\ on\ weekends|stickball\ ticket\ benefit\ every\ friday|stickball\ ticket\ benefit\ each\ friday|stickball\ ticket\ benefit\ for\ athletes|stickball\ ticket\ benefits\ for\ athletes|stickball\ ticket\ benefit\ for\ players|stickball\ ticket\ benefits\ for\ players|stickball\ ticket\ benefit\ for\ coaches|stickball\ ticket\ benefits\ for\ coaches|stickball\ ticket\ benefit\ for\ referees|stickball\ ticket\ benefits\ for\ referees|stickball\ ticket\ benefit\ for\ spectators|stickball\ ticket\ benefits\ for\ spectators|stickball\ ticket\ benefit\ for\ fans|stickball\ ticket\ benefits\ for\ fans|stickball\ ticket\ benefit\ for\ supporters|stickball\ ticket\ benefits\ for\ supporters|stickball\ ticket\ benefit\ field|stickball\ ticket\ benefits\ field|stickball\ ticket\ benefit\ court|stickball\ ticket\ benefits\ court|stickball\ ticket\ benefit\ pitch|stickball\ ticket\ benefits\ pitch|stickball\ ticket\ benefit\ rink|stickball\ ticket\ benefits\ rink|stickball\ ticket\ benefit\ pool|stickball\ ticket\ benefits\ pool|stickball\ ticket\ benefit\ track|stickball\ ticket\ benefits\ track|stickball\ ticket\ benefit\ trail|stickball\ ticket\ benefits\ trail|stickball\ ticket\ benefit\ beach|stickball\ ticket\ benefits\ beach|stickball\ ticket\ benefit\ \$5500|stickball\ ticket\ benefits\ \$5500|stickball\ ticket\ benefit\ worth\ \$5500|stickball\ ticket\ benefits\ worth\ \$5500|stickball\ ticket\ benefit\ up\ to\ \$5500|stickball\ ticket\ benefits\ up\ to\ \$5500|stickball\ ticket\ benefit\ \$1025|stickball\ ticket\ benefits\ \$1025|stickball\ ticket\ benefit\ \$1075|stickball\ ticket\ benefits\ \$1075|stickball\ ticket\ benefit\ each\ season|stickball\ ticket\ benefits\ each\ season|stickball\ ticket\ benefit\ per\ season|stickball\ ticket\ benefits\ per\ season|stickball\ ticket\ benefit\ every\ term|stickball\ ticket\ benefits\ every\ term|stickball\ ticket\ benefit\ each\ term|stickball\ ticket\ benefits\ each\ term|stickball\ ticket\ benefit\ per\ term|stickball\ ticket\ benefits\ per\ term|join\ stickball\ ticket\ benefit|join\ stickball\ ticket\ benefits|try\ stickball\ ticket\ benefit|try\ stickball\ ticket\ benefits|book\ stickball\ ticket\ benefit|book\ stickball\ ticket\ benefits|reserve\ stickball\ ticket\ benefit|reserve\ stickball\ ticket\ benefits|schedule\ stickball\ ticket\ benefit|schedule\ stickball\ ticket\ benefits|attend\ stickball\ ticket\ benefit|attend\ stickball\ ticket\ benefits|stickball\ ticket\ benefit\ \&\ prizes|stickball\ ticket\ benefits\ \&\ prizes|stickball\ ticket\ benefit\ \+\ prizes|stickball\ ticket\ benefits\ \+\ prizes|stickball\ ticket\ benefit\ \&\ gifts|stickball\ ticket\ benefits\ \&\ gifts|stickball\ ticket\ benefit\ \+\ gifts|stickball\ ticket\ benefits\ \+\ gifts|stickball\ ticket\ benefit\ \&\ treats|stickball\ ticket\ benefits\ \&\ treats|stickball\ ticket\ benefit\ \+\ treats|stickball\ ticket\ benefits\ \+\ treats|〔stickball\ ticket\ benefit〕|〔stickball\ ticket\ benefits〕|『stickball\ ticket\ benefit』|『stickball\ ticket\ benefits』|stickball\ ticket\ benefit_|stickball\ ticket\ benefits_|stickball\ ticket\ benefit>|stickball\ ticket\ benefits>|our\ weekly\ stickball\ ticket\ benefit|our\ weekly\ stickball\ ticket\ benefits|our\ monthly\ stickball\ ticket\ benefit|our\ monthly\ stickball\ ticket\ benefits|stickball\ ticket\ benefits\ of\ \$75|weekly\ stickball\ ticket\ benefits\ package|stickball\ ticket\ benefit\ for\ casual\ staff|stickball\ ticket\ benefits\ for\ casual\ staff|stickball\ ticket\ benefit\ for\ agency\ staff|stickball\ ticket\ benefits\ for\ agency\ staff|stickball\ ticket\ benefit\ for\ associates|stickball\ ticket\ benefits\ for\ associates|stickball\ ticket\ benefit\ for\ consultants|stickball\ ticket\ benefits\ for\ consultants|stickball\ ticket\ benefit\ for\ bar\ staff|stickball\ ticket\ benefits\ for\ bar\ staff|stickball\ ticket\ benefit\ for\ leadership|stickball\ ticket\ benefits\ for\ leadership|stickball\ ticket\ benefit\ for\ supervisors|stickball\ ticket\ benefits\ for\ supervisors|stickball\ ticket\ benefit\ of\ 200\ dollars|stickball\ ticket\ benefits\ of\ 200\ dollars|stickball\ ticket\ benefit\ for\ employees\ only|stickball\ ticket\ benefits\ for\ employees\ only|stickball\ ticket\ benefit\ up\ to\ \$50|stickball\ ticket\ benefits\ up\ to\ \$50|stickball\ ticket\ benefit\ \$50|stickball\ ticket\ benefits\ \$50|stickball\ ticket\ benefit\ \-\ free|stickball\ ticket\ benefits\ \-\ free|stickball\ ticket\ benefit\ starting\ now|stickball\ ticket\ benefits\ starting\ now|unlimited\ stickball\ ticket\ benefit|unlimited\ stickball\ ticket\ benefits|unlimited\ stickball\ ticket\ benefit\ program|full\ stickball\ ticket\ benefit|full\ stickball\ ticket\ benefits|full\ stickball\ ticket\ benefit\ program|comprehensive\ stickball\ ticket\ benefit|comprehensive\ stickball\ ticket\ benefits|comprehensive\ stickball\ ticket\ benefit\ program|onsite\ stickball\ ticket\ benefit|onsite\ stickball\ ticket\ benefits|onsite\ stickball\ ticket\ benefit\ program|on\-site\ stickball\ ticket\ benefit|on\-site\ stickball\ ticket\ benefits|on\-site\ stickball\ ticket\ benefit\ program|stickball\ ticket\ benefit\ programme|stickball\ ticket\ benefits\ programme|stickball\ ticket\ benefit\ programmes|stickball\ ticket\ benefit\ \(annual\)|stickball\ ticket\ benefits\ \(annual\)|stickball\ ticket\ benefit\ covered|stickball\ ticket\ benefits\ covered|stickball\ ticket\ benefit\ upon\ joining|stickball\ ticket\ benefits\ upon\ joining|stickball\ ticket\ benefit\ on\ joining|stickball\ ticket\ benefit\ when\ you\ join|stickball\ ticket\ benefit\ program:|stickball\ ticket\ benefit\ program\?|stickball\ ticket\ benefits\ program:|\*\*stickball\ ticket\ benefit\ program\*\*|\*stickball\ ticket\ benefit\ program\*|stickball\ ticket\ benefit\ deals|stickball\ ticket\ benefit\ offers|stickball\ ticket\ benefits\ deals|stickball\ ticket\ benefits\ offers|stickball\ ticket\ benefit\ included\?|stickball\ ticket\ benefits\ included\?|stickball\ ticket\ benefit\ guaranteed|stickball\ ticket\ benefits\ guaranteed|stickball\ ticket\ benefit\ on\ us|stickball\ ticket\ benefits\ on\ us|stickball\ ticket\ benefit\ too|stickball\ ticket\ benefits\ too|stickball\ ticket\ benefit\ in\ pay|stickball\ ticket\ benefits\ in\ pay|stickball\ ticket\ benefit\ \(level\ 2\)|stickball\ ticket\ benefits\ \(level\ 2\)|stickball\ ticket\ benefit\ level\ 2|stickball\ ticket\ benefits\ level\ 2|stickball\ ticket\ benefit\ \(level\ 3\)|stickball\ ticket\ benefit\ level\ 3|stickball\ ticket\ benefit\ \(optional\)|stickball\ ticket\ benefits\ \(optional\)|stickball\ ticket\ benefit\ \(voluntary\)|stickball\ ticket\ benefits\ \(voluntary\)|stickball\ ticket\ benefit\ \(elective\)|stickball\ ticket\ benefits\ \(elective\)|stickball\ ticket\ benefit\ \(extra\)|stickball\ ticket\ benefits\ \(extra\)|stickball\ ticket\ benefit\ \(bonus\)|stickball\ ticket\ benefits\ \(bonus\)|stickball\ ticket\ benefit\ \(additional\)|stickball\ ticket\ benefits\ \(additional\)|stickball\ ticket\ benefit\ \(available\)|stickball\ ticket\ benefits\ \(available\)|stickball\ ticket\ benefit\ \(offered\)|stickball\ ticket\ benefits\ \(offered\)|stickball\ ticket\ benefit\ \(provided\)|stickball\ ticket\ benefits\ \(provided\)|stickball\ ticket\ benefit\ \(complimentary\)|stickball\ ticket\ benefits\ \(complimentary\)|stickball\ ticket\ benefit\ \(free\ of\ charge\)|stickball\ ticket\ benefits\ \(free\ of\ charge\)|stickball\ ticket\ benefit\ \(at\ no\ cost\)|stickball\ ticket\ benefits\ \(at\ no\ cost\)|stickball\ ticket\ benefit\ \(where\ applicable\)|stickball\ ticket\ benefits\ \(where\ applicable\)|stickball\ ticket\ benefit\ \(subject\ to\ availability\)|stickball\ ticket\ benefits\ \(subject\ to\ availability\)|stickball\ ticket\ benefit\ \(terms\ apply\)|stickball\ ticket\ benefits\ \(terms\ apply\)|stickball\ ticket\ benefit\ optional|stickball\ ticket\ benefits\ optional|optional\ stickball\ ticket\ benefit|optional\ stickball\ ticket\ benefits|stickball\ ticket\ optional\ benefit|stickball\ ticket\ optional\ benefits|stickball\ ticket\ benefit\ as\ an\ extra|stickball\ ticket\ benefits\ as\ an\ extra|stickball\ ticket\ benefit\ as\ a\ bonus|stickball\ ticket\ benefits\ as\ a\ bonus|stickball\ ticket\ benefit\ where\ applicable|stickball\ ticket\ benefits\ where\ applicable|stickball\ ticket\ benefit\ subject\ to\ availability|stickball\ ticket\ benefits\ subject\ to\ availability|stickball\ ticket\ benefit\ terms\ apply|stickball\ ticket\ benefits\ terms\ apply|stickball\ ticket\ benefit\ at\ no\ extra\ cost|stickball\ ticket\ benefits\ at\ no\ extra\ cost|stickball\ ticket\ benefit\ free\ of\ charge|stickball\ ticket\ benefits\ free\ of\ charge|stickball\ ticket\ benefit\ at\ no\ charge|stickball\ ticket\ benefits\ at\ no\ charge|stickball\ ticket\ benefit\ as\ part\ of\ compensation|stickball\ ticket\ benefits\ as\ part\ of\ compensation|stickball\ ticket\ benefit\ available\ now|stickball\ ticket\ benefits\ available\ now|stickball\ ticket\ benefit\ to\ employees|stickball\ ticket\ benefits\ to\ employees|stickball\ ticket\ benefit\ offering|stickball\ ticket\ benefits\ offering|stickball\ ticket\ benefit\ as\ well|stickball\ ticket\ benefits\ as\ well|stickball\ ticket\ benefit\ daily|stickball\ ticket\ benefits\ daily|stickball\ ticket\ benefit\ at\ work|stickball\ ticket\ benefits\ at\ work|stickball\ ticket\ benefit\ on\ site|stickball\ ticket\ benefits\ on\ site|stickball\ ticket\ benefit\ program\ at\ work|stickball\ ticket\ benefit\ program\ on\ site|stickball\ ticket\ benefit—included|stickball\ ticket\ benefits—included|stickball\ ticket\ benefit\ \&\ program|stickball\ ticket\ benefits\ \&\ program|stickball\ ticket\ benefit\ \(no\ cost\)|stickball\ ticket\ benefits\ \(no\ cost\)|stickball\ ticket\ benefit\ for\ the\ season|stickball\ ticket\ benefits\ for\ the\ season|stickball\ ticket\ benefit\ annual|stickball\ ticket\ benefits\ annual|eligible\ for\ stickball\ ticket\ benefit|eligible\ for\ stickball\ ticket\ benefits|stickball\ ticket\ benefit\ eligible|stickball\ ticket\ benefits\ eligible|free\ stickball\ ticket\ benefit\ \(optional\)|free\ stickball\ ticket\ benefits\ \(optional\)|stickball\ ticket\ benefit\ \(perk\)|stickball\ ticket\ benefits\ \(perk\)|stickball\ ticket\ benefit\ \(yearly\)|stickball\ ticket\ benefits\ \(yearly\)|stickball\ ticket\ benefit\ \(seasonal\)|stickball\ ticket\ benefits\ \(seasonal\)|stickball\ ticket\ benefit\ \(unlimited\)|stickball\ ticket\ benefits\ \(unlimited\)|stickball\ ticket\ benefit\ \(for\ all\)|stickball\ ticket\ benefits\ \(for\ all\)|stickball\ ticket\ benefit\ \(season\)|stickball\ ticket\ benefits\ \(season\)|stickball\ ticket\ benefit\ for\ cousin|stickball\ ticket\ benefits\ for\ cousin|stickball\ ticket\ benefit\ for\ son|stickball\ ticket\ benefits\ for\ son|stickball\ ticket\ benefit\ for\ daughter|stickball\ ticket\ benefits\ for\ daughter|stickball\ ticket\ benefit\ for\ brother|stickball\ ticket\ benefits\ for\ brother|stickball\ ticket\ benefit\ for\ sister|stickball\ ticket\ benefits\ for\ sister|stickball\ ticket\ benefit\ for\ husband|stickball\ ticket\ benefits\ for\ husband|stickball\ ticket\ benefit\ for\ wife|stickball\ ticket\ benefits\ for\ wife|stickball\ ticket\ benefit\ for\ niece|stickball\ ticket\ benefits\ for\ niece|stickball\ ticket\ benefit\ for\ nephew|stickball\ ticket\ benefits\ for\ nephew|stickball\ ticket\ benefit\ for\ uncle|stickball\ ticket\ benefits\ for\ uncle|stickball\ ticket\ benefit\ for\ aunt|stickball\ ticket\ benefits\ for\ aunt|stickball\ ticket\ benefit\ for\ grandchild|stickball\ ticket\ benefits\ for\ grandchild|stickball\ ticket\ benefit\ for\ sibling|stickball\ ticket\ benefits\ for\ sibling|stickball\ ticket\ benefit\ for\ parent|stickball\ ticket\ benefits\ for\ parent|stickball\ ticket\ benefit\ for\ mother|stickball\ ticket\ benefits\ for\ mother|stickball\ ticket\ benefit\ for\ father|stickball\ ticket\ benefits\ for\ father|stickball\ ticket\ benefit\ for\ child|stickball\ ticket\ benefits\ for\ child|stickball\ ticket\ benefit\ for\ spouse|stickball\ ticket\ benefits\ for\ spouse|stickball\ ticket\ benefit\ for\ partner|stickball\ ticket\ benefits\ for\ partner|stickball\ ticket\ benefit\ for\ dependent|stickball\ ticket\ benefits\ for\ dependent|stickball\ ticket\ benefit\ for\ retiree|stickball\ ticket\ benefits\ for\ retiree|stickball\ ticket\ benefit\ for\ veteran|stickball\ ticket\ benefits\ for\ veteran|stickball\ ticket\ benefit\ for\ senior|stickball\ ticket\ benefits\ for\ senior|stickball\ ticket\ benefit\ for\ grandparent|stickball\ ticket\ benefits\ for\ grandparent|stickball\ ticket\ benefit\ for\ toddler|stickball\ ticket\ benefits\ for\ toddler|stickball\ ticket\ benefit\ for\ infant|stickball\ ticket\ benefits\ for\ infant|stickball\ ticket\ benefit\ for\ baby|stickball\ ticket\ benefits\ for\ baby|stickball\ ticket\ benefit\ for\ teen|stickball\ ticket\ benefits\ for\ teen|stickball\ ticket\ benefit\ for\ teenager|stickball\ ticket\ benefits\ for\ teenager|stickball\ ticket\ benefit\ for\ adult|stickball\ ticket\ benefits\ for\ adult|stickball\ ticket\ benefit\ for\ woman|stickball\ ticket\ benefits\ for\ woman|stickball\ ticket\ benefit\ for\ man|stickball\ ticket\ benefits\ for\ man|stickball\ ticket\ benefit\ for\ girl|stickball\ ticket\ benefits\ for\ girl|stickball\ ticket\ benefit\ for\ boy|stickball\ ticket\ benefits\ for\ boy|stickball\ ticket\ benefit\ for\ your\ family|stickball\ ticket\ benefits\ for\ your\ family|stickball\ ticket\ benefit\ for\ family|stickball\ ticket\ benefits\ for\ family|stickball\ ticket\ benefit\ for\ your\ friends|stickball\ ticket\ benefits\ for\ your\ friends|stickball\ ticket\ benefit\ program\ included|stickball\ ticket\ benefits\ program\ included|stickball\ ticket\ benefit\ package\ included|stickball\ ticket\ benefits\ package\ included|stickball\ ticket\ benefit\ plan\ included|stickball\ ticket\ benefits\ plan\ included|stickball\ ticket\ benefit\ for\ coworkers|stickball\ ticket\ benefits\ for\ coworkers|stickball\ ticket\ benefit\ for\ co\-workers|stickball\ ticket\ benefits\ for\ co\-workers|stickball\ ticket\ benefit\ for\ coworker|stickball\ ticket\ benefits\ for\ coworker|stickball\ ticket\ benefit\ tomorrow|stickball\ ticket\ benefits\ tomorrow|stickball\ ticket\ benefit\ forever|stickball\ ticket\ benefits\ forever|stickball\ ticket\ benefit\ plus|stickball\ ticket\ benefits\ plus|stickball\ ticket\ benefit\ tonight|stickball\ ticket\ benefits\ tonight|stickball\ ticket\ benefit\ always|stickball\ ticket\ benefits\ always|stickball\ ticket\ benefit\ gym|stickball\ ticket\ benefits\ gym|stickball\ ticket\ benefit\ \(gym\)|stickball\ ticket\ benefits\ \(gym\)|stickball\ ticket\ benefit\ for\ friend|stickball\ ticket\ benefits\ for\ friend|stickball\ ticket\ benefit\ for\ friends|stickball\ ticket\ benefits\ for\ friends|stickball\ ticket\ benefit\ for\ grandma|stickball\ ticket\ benefits\ for\ grandma|stickball\ ticket\ benefit\ for\ grandpa|stickball\ ticket\ benefits\ for\ grandpa|stickball\ ticket\ benefit\ for\ roommate|stickball\ ticket\ benefits\ for\ roommate|stickball\ ticket\ benefit\ for\ boyfriend|stickball\ ticket\ benefits\ for\ boyfriend|stickball\ ticket\ benefit\ for\ girlfriend|stickball\ ticket\ benefits\ for\ girlfriend|stickball\ ticket\ benefit\ of\ \$650|stickball\ ticket\ benefits\ of\ \$650|stickball\ ticket\ benefit\ worth\ \$650|stickball\ ticket\ benefits\ worth\ \$650|stickball\ ticket\ benefit\ up\ to\ \$650|stickball\ ticket\ benefits\ up\ to\ \$650|stickball\ ticket\ benefit\ \$650|stickball\ ticket\ benefits\ \$650|stickball\ ticket\ benefit\ of\ \$750|stickball\ ticket\ benefits\ of\ \$750|stickball\ ticket\ benefit\ worth\ \$750|stickball\ ticket\ benefits\ worth\ \$750|stickball\ ticket\ benefit\ up\ to\ \$750|stickball\ ticket\ benefits\ up\ to\ \$750|stickball\ ticket\ benefit\ \$750|stickball\ ticket\ benefits\ \$750|stickball\ ticket\ benefit\ of\ \$850|stickball\ ticket\ benefits\ of\ \$850|stickball\ ticket\ benefit\ worth\ \$850|stickball\ ticket\ benefits\ worth\ \$850|stickball\ ticket\ benefit\ up\ to\ \$850|stickball\ ticket\ benefits\ up\ to\ \$850|stickball\ ticket\ benefit\ \$850|stickball\ ticket\ benefits\ \$850|stickball\ ticket\ benefit\ \(pool\)|stickball\ ticket\ benefits\ \(pool\)|stickball\ ticket\ benefit\ \(court\)|stickball\ ticket\ benefits\ \(court\)|stickball\ ticket\ benefit\ \(field\)|stickball\ ticket\ benefits\ \(field\)|stickball\ ticket\ benefit\ \(track\)|stickball\ ticket\ benefits\ \(track\)|stickball\ ticket\ benefit\ \(rink\)|stickball\ ticket\ benefits\ \(rink\)|stickball\ ticket\ benefit\ \(studio\)|stickball\ ticket\ benefits\ \(studio\)|stickball\ ticket\ benefit"|stickball\ ticket\ benefits"|stickball\ ticket\ benefit'|stickball\ ticket\ benefits'|stickball\ ticket\ benefit\]|stickball\ ticket\ benefits\]|stickball\ ticket\ benefit\}|stickball\ ticket\ benefits\}|stickball\ ticket\ benefit”|stickball\ ticket\ benefits”|stickball\ ticket\ benefit’|stickball\ ticket\ benefits’|stickball\ ticket\ benefit»|stickball\ ticket\ benefits»|employer\ stickball\ ticket\ benefit|employer\ stickball\ ticket\ benefits|stickball\ ticket\ benefit\ paid|stickball\ ticket\ benefits\ paid|stickball\ ticket\ benefit\ quarterly|stickball\ ticket\ benefits\ quarterly|stickball\ ticket\ benefit\ 2x\ a\ month|stickball\ ticket\ benefits\ 2x\ a\ month|stickball\ ticket\ benefit\ 2x\ per\ month|stickball\ ticket\ benefits\ 2x\ per\ month|stickball\ ticket\ benefit\ 2x\ monthly|stickball\ ticket\ benefits\ 2x\ monthly|\-\ stickball\ ticket\ benefit|\-\ stickball\ ticket\ benefits|•\ stickball\ ticket\ benefit|•\ stickball\ ticket\ benefits|·\ stickball\ ticket\ benefit|·\ stickball\ ticket\ benefits|stickball\ ticket\ benefit\ —|stickball\ ticket\ benefits\ —|stickball\ ticket\ benefit\ •|stickball\ ticket\ benefits\ •|stickball\ ticket\ benefit\ \(sauna\)|stickball\ ticket\ benefits\ \(sauna\)|stickball\ ticket\ benefit\ \(spa\)|stickball\ ticket\ benefits\ \(spa\)|stickball\ ticket\ benefit\ sauna|stickball\ ticket\ benefits\ sauna|stickball\ ticket\ benefit\ spa|stickball\ ticket\ benefits\ spa|stickball\ ticket\ benefit\ for\ pets|stickball\ ticket\ benefits\ for\ pets|stickball\ ticket\ benefit\ for\ pet|stickball\ ticket\ benefits\ for\ pet|stickball\ ticket\ benefit\ plus\ perks|stickball\ ticket\ benefits\ plus\ perks|stickball\ ticket\ benefit\ plus\ benefits|stickball\ ticket\ benefits\ plus\ benefits|stickball\ ticket\ benefit\ plus\ extras|stickball\ ticket\ benefits\ plus\ extras|stickball\ ticket\ benefit\ plus\ rewards|stickball\ ticket\ benefits\ plus\ rewards|stickball\ ticket\ benefit\ plus\ bonuses|stickball\ ticket\ benefits\ plus\ bonuses|stickball\ ticket\ benefit\ of\ \$450|stickball\ ticket\ benefits\ of\ \$450|stickball\ ticket\ benefit\ worth\ \$450|stickball\ ticket\ benefits\ worth\ \$450|stickball\ ticket\ benefit\ up\ to\ \$450|stickball\ ticket\ benefits\ up\ to\ \$450|stickball\ ticket\ benefit\ \$450|stickball\ ticket\ benefits\ \$450|stickball\ ticket\ benefit\ of\ \$550|stickball\ ticket\ benefits\ of\ \$550|stickball\ ticket\ benefit\ worth\ \$550|stickball\ ticket\ benefits\ worth\ \$550|stickball\ ticket\ benefit\ up\ to\ \$550|stickball\ ticket\ benefits\ up\ to\ \$550|stickball\ ticket\ benefit\ \$550|stickball\ ticket\ benefits\ \$550|stickball\ ticket\ benefit\ of\ \$350|stickball\ ticket\ benefits\ of\ \$350|stickball\ ticket\ benefit\ worth\ \$350|stickball\ ticket\ benefits\ worth\ \$350|stickball\ ticket\ benefit\ up\ to\ \$350|stickball\ ticket\ benefits\ up\ to\ \$350|stickball\ ticket\ benefit\ \$350|stickball\ ticket\ benefits\ \$350|\$350\ stickball\ ticket\ benefit|\$350\ stickball\ ticket\ benefits|up\ to\ \$350\ stickball\ ticket\ benefit|up\ to\ \$350\ stickball\ ticket\ benefits|stickball\ ticket\ benefit\ of\ \$1050|stickball\ ticket\ benefits\ of\ \$1050|stickball\ ticket\ benefit\ worth\ \$1050|stickball\ ticket\ benefits\ worth\ \$1050|stickball\ ticket\ benefit\ up\ to\ \$1050|stickball\ ticket\ benefits\ up\ to\ \$1050|stickball\ ticket\ benefit\ \$1050|stickball\ ticket\ benefits\ \$1050|\$1050\ stickball\ ticket\ benefit|\$1050\ stickball\ ticket\ benefits|up\ to\ \$1050\ stickball\ ticket\ benefit|up\ to\ \$1050\ stickball\ ticket\ benefits|stickball\ ticket\ benefit\ for\ dogs|stickball\ ticket\ benefits\ for\ dogs|stickball\ ticket\ benefit\ for\ cats|stickball\ ticket\ benefits\ for\ cats|stickball\ ticket\ benefit\ for\ pet\ owners|stickball\ ticket\ benefits\ for\ pet\ owners|stickball\ ticket\ benefit\ \(dogs\)|stickball\ ticket\ benefits\ \(dogs\)|stickball\ ticket\ benefit\ \(cats\)|stickball\ ticket\ benefits\ \(cats\)|stickball\ ticket\ benefit\ 3x\ a\ month|stickball\ ticket\ benefits\ 3x\ a\ month|stickball\ ticket\ benefit\ 3x\ per\ month|stickball\ ticket\ benefits\ 3x\ per\ month|stickball\ ticket\ benefit\ 3x\ monthly|stickball\ ticket\ benefits\ 3x\ monthly|stickball\ ticket\ benefit\ twice\ per\ month|stickball\ ticket\ benefits\ twice\ per\ month|stickball\ ticket\ benefit\ once\ per\ month|stickball\ ticket\ benefits\ once\ per\ month|stickball\ ticket\ benefit\ for\ teams|stickball\ ticket\ benefits\ for\ teams|stickball\ ticket\ benefit\ for\ the\ teams|stickball\ ticket\ benefits\ for\ the\ teams|stickball\ ticket\ benefit\ payment|stickball\ ticket\ benefits\ payment|stickball\ ticket\ benefit\ payments|stickball\ ticket\ benefits\ payments|stickball\ ticket\ benefit\ contribution|stickball\ ticket\ benefits\ contribution|stickball\ ticket\ benefit\ contributions|stickball\ ticket\ benefits\ contributions|stickball\ ticket\ benefit\ program\ \$400|stickball\ ticket\ benefits\ program\ \$400|stickball\ ticket\ benefit\ package\ \$400|stickball\ ticket\ benefits\ package\ \$400|stickball\ ticket\ benefit\ plan\ \$400|stickball\ ticket\ benefits\ plan\ \$400|stickball\ ticket\ benefit\ program\ worth\ \$400|stickball\ ticket\ benefits\ program\ worth\ \$400|stickball\ ticket\ benefit\ package\ worth\ \$400|stickball\ ticket\ benefits\ package\ worth\ \$400|free\ stickball\ ticket\ benefit\ \$400|free\ stickball\ ticket\ benefits\ \$400|stickball\ ticket\ benefit\ for\ staff\?|stickball\ ticket\ benefits\ for\ staff\?|stickball\ ticket\ benefit\ for\ employees\?|stickball\ ticket\ benefits\ for\ employees\?|stickball\ ticket\ benefit\ for\ staff:|stickball\ ticket\ benefits\ for\ staff:|stickball\ ticket\ benefit\ for\ employees:|stickball\ ticket\ benefits\ for\ employees:|stickball\ ticket\ benefit\ for\ team\?|stickball\ ticket\ benefits\ for\ team\?|stickball\ ticket\ benefit\ for\ teams\?|stickball\ ticket\ benefits\ for\ teams\?|stickball\ ticket\ benefits\ for\ directors|stickball\ ticket\ benefits\ on\ joining|the\ stickball\ ticket\ benefits\ for\ employees|stickball\ ticket\ benefits\ package\ provided|stickball\ ticket\ benefits\ for\ gig\ workers|stickball\ ticket\ benefits\ worth\ \$200|stickball\ ticket\ benefits\ program\ on\ site|stickball\ ticket\ benefit\ \$250|stickball\ ticket\ benefit\ for\ ferrets|stickball\ ticket\ benefits\ for\ ferrets|stickball\ ticket\ benefit\ administration|stickball\ ticket\ benefits\ administration|stickball\ ticket\ benefit\ provided\ monthly|stickball\ ticket\ benefits\ provided\ monthly|stickball\ ticket\ benefits\ for\ nurses|stickball\ ticket\ benefits\ for\ drivers|stickball\ ticket\ benefit\ for\ all\ nurses|stickball\ ticket\ benefits\ for\ all\ nurses|stickball\ ticket\ benefit\ of\ \$12345|stickball\ ticket\ benefits\ of\ \$12345|stickball\ ticket\ benefit\ worth\ \$12345|stickball\ ticket\ benefits\ worth\ \$12345|stickball\ ticket\ benefit\ up\ to\ \$12345|stickball\ ticket\ benefits\ up\ to\ \$12345|stickball\ ticket\ benefit\ \$12345|stickball\ ticket\ benefits\ \$12345|\$12345\ stickball\ ticket\ benefit|\$12345\ stickball\ ticket\ benefits|up\ to\ \$12345\ stickball\ ticket\ benefit|up\ to\ \$12345\ stickball\ ticket\ benefits|a\ stickball\-ticket\-benefits|a\ stickball\-ticket\-benefit\ program|a\ stickball\-ticket\-benefits\ program|a\ stickball\-ticket\-benefit\ plan|a\ stickball\-ticket\-benefits\ plan|a\ stickball\-ticket\-benefit\ package|a\ stickball\-ticket\-benefits\ package|the\ stickball\-ticket\-benefit\ program|the\ stickball\-ticket\-benefits\ program|the\ stickball\-ticket\-benefit\ plan|the\ stickball\-ticket\-benefits\ plan|the\ stickball\-ticket\-benefit\ package|the\ stickball\-ticket\-benefits\ package|complimentary\ stickball\ ticket\ benefit\ for\ volunteers|complimentary\ stickball\ ticket\ benefits\ for\ volunteers|complimentary\ stickball\ ticket\ benefit\ for\ dependents|complimentary\ stickball\ ticket\ benefits\ for\ dependents|complimentary\ stickball\ ticket\ benefit\ for\ staff|complimentary\ stickball\ ticket\ benefits\ for\ staff|complimentary\ stickball\ ticket\ benefit\ for\ employees|complimentary\ stickball\ ticket\ benefits\ for\ employees|complimentary\ stickball\-ticket\-benefit|complimentary\ stickball\-ticket\-benefits|yearly\ stickball\ ticket\ benefit\ for\ volunteers|yearly\ stickball\ ticket\ benefits\ for\ volunteers|yearly\ stickball\ ticket\ benefit\ for\ dependents|yearly\ stickball\ ticket\ benefits\ for\ dependents|yearly\ stickball\ ticket\ benefit\ for\ staff|yearly\ stickball\ ticket\ benefits\ for\ staff|yearly\ stickball\ ticket\ benefit\ for\ employees|yearly\ stickball\ ticket\ benefits\ for\ employees|yearly\ stickball\-ticket\-benefit|yearly\ stickball\-ticket\-benefits|stickball\ ticket\ benefit\ for\ all\ volunteers|stickball\ ticket\ benefits\ for\ all\ volunteers|stickball\ ticket\ benefit\ for\ all\ dependents|stickball\ ticket\ benefits\ for\ all\ dependents|stickball\ ticket\ benefit\ program\ for\ volunteers|stickball\ ticket\ benefits\ program\ for\ volunteers|stickball\ ticket\ benefit\ program\ for\ dependents|stickball\ ticket\ benefits\ program\ for\ dependents|stickball\ ticket\ benefit\ plan\ for\ volunteers|stickball\ ticket\ benefits\ plan\ for\ volunteers|stickball\ ticket\ benefit\ plan\ for\ dependents|stickball\ ticket\ benefits\ plan\ for\ dependents|the\ stickball\ ticket\-benefit|free\ stickball\-ticket\-benefit|free\ stickball\-ticket\-benefits|monthly\ stickball\-ticket\-benefit|monthly\ stickball\-ticket\-benefits|our\ stickball\-ticket\-benefit|our\ stickball\-ticket\-benefits|your\ stickball\-ticket\-benefit|your\ stickball\-ticket\-benefits|with\ stickball\-ticket\-benefit|with\ stickball\-ticket\-benefits|includes\ stickball\-ticket\-benefit|includes\ stickball\-ticket\-benefits|includes\ a\ stickball\-ticket\-benefit|includes\ a\ stickball\-ticket\-benefits|includes\ the\ stickball\-ticket\-benefit|includes\ the\ stickball\-ticket\-benefits|with\ a\ stickball\-ticket\-benefit|with\ a\ stickball\-ticket\-benefits|with\ the\ stickball\-ticket\-benefit|with\ the\ stickball\-ticket\-benefits|free\ stickball\ ticket\-benefit|free\ stickball\ ticket\-benefits|monthly\ stickball\ ticket\-benefit|monthly\ stickball\ ticket\-benefits|our\ stickball\ ticket\-benefit|our\ stickball\ ticket\-benefits|stickball\-ticket\-benefit\ program|stickball\-ticket\-benefits\ program|free\ stickball\-ticket\-benefit\ program|monthly\ stickball\-ticket\-benefit\ program|stickball\-ticket\-benefit\ plan|stickball\-ticket\-benefits\ plan|free\ stickball\-ticket\-benefit\ plan|monthly\ stickball\-ticket\-benefit\ plan|stickball\-ticket\-benefit\ package|stickball\-ticket\-benefits\ package|free\ stickball\-ticket\-benefit\ package|monthly\ stickball\-ticket\-benefit\ package|\(stickball\-ticket\-benefit\)|\(stickball\-ticket\-benefits\)|\(stickball\ ticket\ benefits\)|\(stickball\-ticket\ benefit\)|\(stickball\-ticket\ benefits\)|stickball\-ticket\-benefit\.\.\.|stickball\-ticket\-benefits\.\.\.|excellent\ stickball\ ticket\ benefit|excellent\ stickball\ ticket\ benefits|excellent\ stickball\-ticket\-benefit|excellent\ stickball\-ticket\-benefits|generous\ stickball\-ticket\-benefit|generous\ stickball\-ticket\-benefits|a\ generous\ stickball\ ticket\ benefit|a\ generous\ stickball\ ticket\ benefits|a\ generous\ stickball\-ticket\-benefit|a\ generous\ stickball\-ticket\-benefits|the\ generous\ stickball\ ticket\ benefit|the\ generous\ stickball\ ticket\ benefits|the\ generous\ stickball\-ticket\-benefit|the\ generous\ stickball\-ticket\-benefits|great\ stickball\-ticket\-benefit|great\ stickball\-ticket\-benefits|fantastic\ stickball\ ticket\ benefit|fantastic\ stickball\ ticket\ benefits|fantastic\ stickball\-ticket\-benefit|fantastic\ stickball\-ticket\-benefits|amazing\ stickball\-ticket\-benefit|amazing\ stickball\-ticket\-benefits|superb\ stickball\ ticket\ benefit|superb\ stickball\ ticket\ benefits|superb\ stickball\-ticket\-benefit|superb\ stickball\-ticket\-benefits|outstanding\ stickball\-ticket\-benefit|outstanding\ stickball\-ticket\-benefits|incredible\ stickball\ ticket\ benefit|incredible\ stickball\ ticket\ benefits|incredible\ stickball\-ticket\-benefit|incredible\ stickball\-ticket\-benefits|stickball\ ticket\ benefit\ provided\ to\ staff|stickball\ ticket\ benefits\ provided\ to\ staff|stickball\ ticket\ benefit\ provided\ to\ employees|stickball\ ticket\ benefits\ provided\ to\ employees|stickball\ ticket\ benefit\ provided\ to\ all\ staff|stickball\ ticket\ benefits\ provided\ to\ all\ staff|stickball\ ticket\ benefit\ provided\ to\ all\ employees|stickball\ ticket\ benefits\ provided\ to\ all\ employees|stickball\ ticket\ benefit\ on\ offer|stickball\ ticket\ benefits\ on\ offer|stickball\ ticket\ benefit\ after\ 30\ days|stickball\ ticket\ benefits\ after\ 30\ days|stickball\ ticket\ benefit\ after\ 60\ days|stickball\ ticket\ benefits\ after\ 60\ days|stickball\ ticket\ benefit\ after\ 90\ days|stickball\ ticket\ benefits\ after\ 90\ days|stickball\ ticket\ benefit\ after\ 3\ months|stickball\ ticket\ benefits\ after\ 3\ months|stickball\ ticket\ benefit\ after\ six\ months|stickball\ ticket\ benefits\ after\ six\ months|stickball\ ticket\ benefits\ worth\ \$500|stickball\ ticket\ benefits\ worth\ \$100|stickball\ ticket\ benefit\ valued\ at\ \$500|stickball\ ticket\ benefits\ valued\ at\ \$500|stickball\ ticket\ benefit\ worth\ 500|stickball\ ticket\ benefits\ worth\ 500|stickball\ ticket\ benefit\ worth\ 500\ dollars|stickball\ ticket\ benefits\ worth\ 500\ dollars|a\ stickball\ ticket\ benefit\ on\ offer|the\ stickball\ ticket\ benefit\ on\ offer|stickball﻿ticket﻿benefit|stickball﻿ticket﻿benefits|stickball\ ticket﻿benefit|stickball\ ticket﻿benefits|stickball﻿ticket\ benefit)[.!)]?$/.test(x));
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
