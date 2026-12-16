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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:tumbling\ ticket\ benefit|tumbling\ ticket\ benefit\ program|tumbling\ ticket\ provided\ benefit|tumbling\ ticket\ allowance\ benefit|tumbling\ ticket\ stipend\ benefit|tumbling\ ticket\ coverage\ benefit|tumbling\ ticket\ perk\ benefit\ program|tumbling\ ticket\ access\ benefit\ program|tumbling\ ticket\ benefit\ provided|employee\ tumbling\ ticket\ benefit|tumbling\ ticket\ benefit\ program\ provided|tumbling\ ticket\ benefits|tumbling\ ticket\ benefit\ included|tumbling\ ticket\ benefit\ package|includes\ tumbling\ ticket\ benefit|free\ tumbling\ ticket\ benefit|tumbling\ ticket\ benefit\-program|tumbling\-ticket\ benefit\-program|tumbling\ ticket\ benefit\ plan|tumbling\ ticket\ benefit\ offered|tumbling\ ticket\ benefits\ program|tumbling\ ticket\-benefit|tumbling\-ticket\ benefit|tumbling\-ticket\-benefit|tumbling\ ticket\-benefit\ program|tumbling\ ticket\ benefits\ package|employee\ tumbling\ ticket\ benefits|tumbling\ ticket\ benefits\ included|tumbling\-ticket\ benefits|tumbling\ ticket\ benefits\ plan|tumbling\ ticket\ benefits\ offered|includes\ tumbling\ ticket\ benefits|free\ tumbling\ ticket\ benefits|a\ tumbling\ ticket\ benefit|the\ tumbling\ ticket\ benefit|\(tumbling\ ticket\ benefit\)|tumbling\ ticket\ benefit\?|tumbling\ ticket\ benefit:|tumbling–ticket\ benefit|a\ tumbling\ ticket\ benefits|the\ tumbling\ ticket\ benefits|free\ tumbling\ ticket\ benefits\ program|includes\ tumbling\ ticket\ benefit\ program|free\ tumbling\ ticket\ benefit\ program|tumbling\ ticket\ benefit\ available|tumbling\ ticket\ benefits\ available|our\ tumbling\ ticket\ benefit|with\ tumbling\ ticket\ benefit|tumbling\ ticket–benefit|tumbling\ ticket\ benefit\ for\ employees|tumbling\ ticket\ benefits\ for\ employees|tumbling\ ticket\ benefit\ for\ staff|tumbling\ ticket\ benefits\ for\ staff|tumbling\ ticket\ benefit\ for\ all\ staff|tumbling\ ticket\ benefits\ for\ all\ staff|tumbling—ticket\ benefit|tumbling\ ticket—benefit|tumbling—ticket\ benefits|tumbling\ ticket—benefits|tumbling–ticket\ benefits|tumbling\ ticket–benefits|tumbling\ ticket\-benefits|tumbling\-ticket\-benefits|tumbling\ ticket\-benefits\ program|tumbling\-ticket\ benefits\ program|tumbling\ ticket\ benefit\ for\ all\ employees|tumbling\ ticket\ benefits\ for\ all\ employees|tumbling\-ticket\ benefit\ program|tumbling\-ticket\ benefit\ plan|tumbling\-ticket\ benefits\ plan|tumbling\ ticket\ benefit\ programs|tumbling\ ticket\ benefits\ programs|tumbling\ ticket\ benefits\-program|tumbling–ticket\ benefit\ program|tumbling—ticket\ benefit\ program|a\ tumbling\ ticket\ benefit\ program|the\ tumbling\ ticket\ benefit\ program|a\ tumbling\ ticket\ benefits\ program|tumbling–ticket–benefit|tumbling–ticket–benefits|tumbling—ticket—benefit|tumbling\ ticket\ benefit\ for\ team|tumbling\ ticket\ benefits\ for\ team|tumbling\ ticket\ benefit\ for\ the\ team|tumbling\ ticket\ benefits\ for\ the\ team|including\ tumbling\ ticket\ benefit|including\ tumbling\ ticket\ benefits|includes\ a\ tumbling\ ticket\ benefit|includes\ the\ tumbling\ ticket\ benefit|including\ a\ tumbling\ ticket\ benefit|including\ the\ tumbling\ ticket\ benefit|your\ tumbling\ ticket\ benefit|tumbling\ ticket\ benefit\ packages|tumbling\ ticket\ benefit\ plans|tumbling\ ticket\ benefits\ packages|tumbling\ ticket\ benefits\ plans|tumbling\ ticket\ benefit\ for\ everyone|tumbling\ ticket\ benefits\ for\ everyone|tumbling\ ticket\ benefit\ for\ members|tumbling\ ticket\ benefit\ for\ workers|tumbling—ticket—benefits|tumbling\ ticket\ benefit\ for\ team\ members|tumbling\ ticket\ benefit\ for\ colleagues|tumbling\ ticket\ benefits\ for\ colleagues|tumbling\ ticket\ benefit\ for\ teammates|tumbling\ ticket\ benefits\ for\ teammates|tumbling\ ticket\ benefits\ for\ workers|tumbling\ ticket\ benefit\ for\ all\ workers|tumbling\ ticket\ benefit\ for\ personnel|tumbling\ ticket\ benefits\ for\ personnel|tumbling\ ticket\ benefits\ for\ all\ workers|tumbling\ ticket\ benefits\ for\ all\ members|tumbling\ ticket\ benefit\ for\ all\ members|tumbling\ ticket\ benefit\ program\ for\ employees|tumbling\ ticket\ benefits\ program\ for\ employees|tumbling\ ticket\ benefit\ plan\ for\ staff|tumbling\ ticket\ benefits\ plan\ for\ staff|tumbling\ ticket\ benefit\ program\ for\ staff|tumbling\ ticket\ benefit\ plan\ for\ employees|tumbling\ ticket\ benefits\ program\ for\ staff|tumbling\ ticket\ benefits\ plan\ for\ employees|tumbling\ ticket\ benefit\ for\ our\ staff|tumbling\ ticket\ benefits\ for\ our\ staff|tumbling\ ticket\ benefit\ for\ our\ team|tumbling\ ticket\ benefits\ for\ our\ team|tumbling\ ticket\ benefit\ for\ our\ employees|employee\ tumbling\ ticket\ benefit\ program|employee\ tumbling\ ticket\ benefits\ program|employee\ tumbling\ ticket\ benefit\ plan|employees\ tumbling\ ticket\ benefit\ program|staff\ tumbling\ ticket\ benefit\ program|monthly\ tumbling\ ticket\ benefit|monthly\ tumbling\ ticket\ benefits|monthly\ tumbling\ ticket\ benefit\ program|monthly\ tumbling\ ticket\ benefits\ program|monthly\ tumbling\ ticket\ benefit\ plan|monthly\ tumbling\ ticket\ benefits\ plan|free\ tumbling\ ticket\ benefit\ plan|free\ tumbling\ ticket\ benefits\ plan|tumbling\ ticket\ benefit\ plan\ provided|tumbling\ ticket\ benefits\ plan\ provided|tumbling\ ticket\ benefit\ package\ provided|our\ tumbling\ ticket\ benefits|tumbling\-ticket\ benefit\ for\ staff|tumbling\-ticket\ benefits\ for\ staff|tumbling\-ticket\ benefit\ for\ employees|tumbling\-ticket\ benefit\ for\ team|tumbling\-ticket\ benefit\ for\ all\ employees|tumbling\-ticket\ benefit\ for\ all\ staff|tumbling\ ticket\ benefit\ for\ contractors|tumbling\ ticket\ benefits\ for\ contractors|tumbling\ ticket\ benefit\ scheme|tumbling\ ticket\ benefits\ scheme|a\ tumbling\-ticket\-benefit|a\ tumbling\-ticket\ benefit|a\ tumbling\ ticket\-benefit|the\ tumbling\-ticket\-benefit|the\ tumbling\-ticket\ benefits|the\ tumbling\ ticket\-benefits|the\ tumbling\-ticket\-benefits|tumbling\-ticket\ benefits\ programs|tumbling\-ticket\-benefits\ programs|tumbling\ ticket\-benefits\ programs|annual\ tumbling\ ticket\ benefit|annual\ tumbling\ ticket\ benefits|annual\ tumbling\ ticket\ benefit\ program|annual\ tumbling\ ticket\ benefit\ plan|tumbling\ ticket\ benefit\ for\ interns|tumbling\ ticket\ benefits\ for\ interns|tumbling\ ticket\ benefit\ program\ for\ interns|generous\ tumbling\ ticket\ benefit|generous\ tumbling\ ticket\ benefits|tumbling\ ticket\ benefit\ for\ you|tumbling\ ticket\ benefits\ for\ you|with\ a\ tumbling\ ticket\ benefit|with\ a\ tumbling\ ticket\ benefits|tumbling\ ticket\ benefit\ program\ for\ team|tumbling\ ticket\ benefits\ program\ for\ team|tumbling\ ticket\ benefit\ plan\ for\ team|tumbling\ ticket\ benefits\ plan\ for\ team|tumbling\ ticket\ benefit\ program\ for\ the\ team|tumbling\ ticket\ benefit\ plan\ for\ the\ team|tumbling\ ticket\ benefit\ program\ for\ our\ team|tumbling\ ticket\ benefit\ plan\ for\ our\ team|tumbling\ ticket\ benefit\ package\ for\ team|tumbling\ ticket\ benefits\ package\ for\ team|tumbling\ ticket\ benefit\ programs\ for\ team|tumbling\ ticket\ benefit\ plans\ for\ team|tumbling\ ticket\ benefit\ for\ new\ hires|tumbling\ ticket\ benefits\ for\ new\ hires|tumbling\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ tumbling\ ticket\ benefit|quarterly\ tumbling\ ticket\ benefits|quarterly\ tumbling\ ticket\ benefit\ program|quarterly\ tumbling\ ticket\ benefit\ plan|tumbling\ tickets\ benefit|tumbling\ tickets\ benefits|tumbling\ ticket\ benefit\ monthly|tumbling\ ticket\ benefits\ monthly|wellness\ tumbling\ ticket\ benefit|tumbling\ ticket\ benefit\.\.\.|tumbling\ ticket\ benefit\ program\ for\ all\ employees|tumbling\ ticket\ benefit\ plan\ for\ all\ staff|tumbling\ ticket\ benefit\ package\ for\ employees|tumbling\ ticket\ benefit\ program\ for\ contractors|tumbling\ ticket\ benefit\ scheme\ for\ employees|tumbling\ ticket\ benefit\ for\ all\ team\ members|tumbling\ ticket\ benefit\ available\ for\ employees|tumbling\ ticket\ benefit\ included\ for\ staff|tumbling\ ticket\ benefit\ stipend|tumbling\ ticket\ benefit\ of\ \$100|tumbling\ ticket\ benefits\ program\ for\ all\ employees|tumbling\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ tumbling\ ticket\ benefit|free\ monthly\ tumbling\ ticket\ benefits|monthly\ free\ tumbling\ ticket\ benefit|free\ weekly\ tumbling\ ticket\ benefit|free\ annual\ tumbling\ ticket\ benefit|free\ quarterly\ tumbling\ ticket\ benefit|weekly\ tumbling\ ticket\ benefit|weekly\ tumbling\ ticket\ benefits|daily\ tumbling\ ticket\ benefit|daily\ tumbling\ ticket\ benefits|generous\ tumbling\ ticket\ benefit\ program|generous\ tumbling\ ticket\ benefits\ program|generous\ tumbling\ ticket\ benefit\ plan|generous\ tumbling\ ticket\ benefit\ package|monthly\ tumbling\ ticket\ benefit\ package|monthly\ tumbling\ ticket\ benefits\ package|annual\ tumbling\ ticket\ benefit\ package|quarterly\ tumbling\ ticket\ benefit\ package|weekly\ tumbling\ ticket\ benefit\ package|monthly\ tumbling\ ticket\ stipend\ benefit|tumbling\ ticket\ benefit\ entitlement|tumbling\ ticket\ benefits\ entitlement|tumbling\ ticket\ benefit\ offer|tumbling\ ticket\ benefits\ offer|tumbling\ ticket\ benefit\ perk|tumbling\ ticket\ benefits\ perk|tumbling\ ticket\ benefit\ available\ for\ staff|tumbling\ ticket\ benefit\ \(included\)|tumbling\ ticket\ benefits\ \(included\)|free\ tumbling\ ticket\ benefit\ for\ staff|free\ tumbling\ ticket\ benefits\ for\ staff|free\ tumbling\ ticket\ benefit\ for\ employees|free\ tumbling\ ticket\ benefits\ for\ employees|free\ tumbling\ ticket\ benefit\ for\ team|free\ tumbling\ ticket\ benefit\ for\ all\ staff|free\ tumbling\ ticket\ benefit\ for\ our\ staff|free\ tumbling\ ticket\ benefit\ for\ our\ team|our\ tumbling\ ticket\ benefit\ program|our\ tumbling\ ticket\ benefits\ program|our\ tumbling\ ticket\ benefit\ plan|our\ tumbling\ ticket\ benefits\ plan|our\ tumbling\ ticket\ benefit\ package|our\ tumbling\ ticket\ benefits\ package|your\ tumbling\ ticket\ benefit\ program|your\ tumbling\ ticket\ benefit\ plan|tumbling\ ticket\ benefit\ for\ remote\ staff|tumbling\ ticket\ benefits\ for\ remote\ staff|tumbling\ ticket\ benefit\ for\ remote\ employees|tumbling\ ticket\ benefits\ for\ remote\ employees|tumbling\ ticket\ benefit\ for\ remote\ team|tumbling\ ticket\ benefit\ for\ remote\ workers|tumbling\ ticket\ benefit\ for\ remote\ team\ members|remote\ tumbling\ ticket\ benefit|remote\ tumbling\ ticket\ benefits|remote\ tumbling\ ticket\ benefit\ program|tumbling\ ticket\ benefit\ for\ hybrid\ staff|tumbling\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ tumbling\ ticket\ benefit|tumbling\ ticket\ benefit\ for\ on\-site\ staff|staff\ tumbling\ ticket\ benefit|staff\ tumbling\ ticket\ benefits|tumbling\ ticket\ benefit\ schemes|tumbling\ ticket\ benefits\ schemes|tumbling\ ticket\ benefit\ of\ \$50|tumbling\ ticket\ benefits\ of\ \$50|tumbling\ ticket\ benefit\ of\ \$25|tumbling\ ticket\ benefit\ of\ \$200|monthly\ free\ tumbling\ ticket\ benefits|free\ monthly\ tumbling\ ticket\ benefit\ program|with\ tumbling\ ticket\ benefits|with\ the\ tumbling\ ticket\ benefit|with\ the\ tumbling\ ticket\ benefits|our\ tumbling\ ticket\ benefit\ for\ staff|our\ tumbling\ ticket\ benefits\ for\ staff|our\ tumbling\ ticket\ benefit\ for\ employees|our\ tumbling\ ticket\ benefit\ for\ team|your\ tumbling\ ticket\ benefit\ for\ staff|tumbling\ ticket\ benefits\ provided|tumbling\ ticket\ benefit\ provided\ for\ staff|weekly\ tumbling\ ticket\ benefit\ program|weekly\ tumbling\ ticket\ benefits\ program|weekly\ tumbling\ ticket\ benefit\ plan|daily\ tumbling\ ticket\ benefit\ program|tumbling\ ticket\ benefit\ for\ part\-timers|tumbling\ ticket\ benefits\ for\ part\-timers|tumbling\ ticket\ benefit\ for\ part\-time\ staff|tumbling\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ tumbling\ ticket\ benefit|complimentary\ tumbling\ ticket\ benefits|tumbling\ ticket\ benefit\ for\ vendors|tumbling\ ticket\ benefits\ for\ vendors|tumbling\ ticket\ benefit\ onsite|tumbling\ ticket\ benefits\ onsite|tumbling\ ticket\ benefit\ on\-site|tumbling\ ticket\ benefit\ for\ seasonal\ staff|tumbling\ ticket\ benefits\ for\ seasonal\ staff|tumbling\ ticket\ benefit\ for\ temporary\ staff|tumbling\ ticket\ benefits\ for\ temporary\ staff|tumbling\ ticket\ benefit\ for\ contract\ staff|tumbling\ ticket\ benefits\ for\ contract\ staff|tumbling\ ticket\ benefits\ for\ on\-site\ staff|tumbling\ ticket\ benefits\ for\ on\-site\ employees|tumbling\ ticket\ benefits\ for\ hybrid\ staff|tumbling\ ticket\ benefits\ for\ hybrid\ employees|tumbling\ ticket\ benefit\ for\ hybrid\ team|tumbling\ ticket\ benefits\ for\ hybrid\ team|tumbling\ ticket\ benefits\ for\ remote\ workers|tumbling\ ticket\ benefit\ for\ on\-site\ team|tumbling\ ticket\ benefits\ for\ on\-site\ team|tumbling\ ticket\ benefit\ for\ on\-site\ workers|tumbling\ ticket\ benefits\ for\ on\-site\ workers|tumbling\ ticket\ benefit\ included\ for\ everyone|tumbling\ ticket\ benefits\ included\ for\ everyone|tumbling\ ticket\ benefit\ \(free\)|tumbling\ ticket\ benefits\ \(free\)|tumbling\ ticket\ benefit\ for\ seasonal\ employees|tumbling\ ticket\ benefit\ for\ temporary\ employees|seasonal\ tumbling\ ticket\ benefit|temporary\ tumbling\ ticket\ benefit|tumbling\ ticket\ benefit\ for\ seasonal\ workers|tumbling\ ticket\ benefits\ for\ seasonal\ workers|tumbling\ ticket\ benefit\ for\ contract\ workers|tumbling\ ticket\ benefits\ for\ contract\ workers|tumbling\ ticket\ benefit\ for\ hybrid\ workers|tumbling\ ticket\ benefits\ for\ hybrid\ workers|tumbling\ ticket\ benefit\ options|tumbling\ ticket\ benefits\ options|tumbling\ ticket\ benefit\ option|tumbling\ ticket\ benefit\ for\ volunteers|tumbling\ ticket\ benefits\ for\ volunteers|tumbling\ ticket\ benefits\?|tumbling\ ticket\ benefits:|tumbling\ ticket\ benefits\.|tumbling\ ticket\ benefits!|tumbling\ ticket\ benefits\)|tumbling\ ticket\ benefit\ included\ for\ all|employees\ tumbling\ ticket\ benefit|employees\ tumbling\ ticket\ benefits|a\ tumbling\ ticket\ benefit\ for\ employees|a\ tumbling\ ticket\ benefit\ for\ staff|the\ tumbling\ ticket\ benefit\ for\ employees|the\ tumbling\ ticket\ benefit\ for\ staff|tumbling\ ticket\ benefit\ for\ the\ whole\ team|tumbling\ ticket\ benefits\ for\ the\ whole\ team|tumbling\ ticket\ benefit\ for\ everybody|tumbling\ ticket\ benefits\ for\ everybody|paid\ tumbling\ ticket\ benefit|paid\ tumbling\ ticket\ benefits|tumbling\ ticket\ benefit\ reimbursement|tumbling\ ticket\ benefits\ reimbursement|tumbling\ ticket\ benefit\ for\ new\ staff|tumbling\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ tumbling\ ticket\ benefit|includes\ generous\ tumbling\ ticket\ benefit|tumbling\ ticket\ benefit\ for\ new\ employees|tumbling\ ticket\ benefits\ for\ new\ employees|tumbling\ ticket\ benefit\ for\ all|tumbling\ ticket\ benefits\ for\ all|tumbling\ ticket\ benefit\ for\ the\ staff|tumbling\ ticket\ benefits\ for\ the\ staff|tumbling\ ticket\ benefit\ for\ the\ employees|tumbling\ ticket\ benefits\ for\ the\ employees|tumbling\ ticket\ benefit\ for\ people|tumbling\ ticket\ benefits\ for\ people|tumbling\ ticket\ benefit\ for\ the\ office|tumbling\ ticket\ benefits\ for\ the\ office|offers\ tumbling\ ticket\ benefit|offers\ tumbling\ ticket\ benefits|tumbling\ ticket\ benefit\ at\ no\ cost|tumbling\ ticket\ benefits\ at\ no\ cost|tumbling\ ticket\ benefit\ annually|tumbling\ ticket\ benefits\ annually|tumbling\ ticket\ benefit\ yearly|tumbling\ ticket\ benefits\ yearly|tumbling\ ticket\ benefit\ for\ staff\ members|tumbling\ ticket\ benefits\ for\ staff\ members|tumbling\ ticket\ benefit\ of\ \$75|tumbling\ ticket\ benefit\ of\ \$150|tumbling\ ticket\ benefit\ of\ \$1000|yearly\ tumbling\ ticket\ benefit|yearly\ tumbling\ ticket\ benefits|we\ offer\ a\ tumbling\ ticket\ benefit|we\ offer\ tumbling\ ticket\ benefit|tumbling\ ticket\ benefit\ applies|tumbling\ ticket\ benefits\ apply|tumbling\ ticket\ benefit\ eligibility|tumbling\ ticket\ benefits\ eligibility|tumbling\ ticket\ benefit\ for\ freelancers|tumbling\ ticket\ benefits\ for\ freelancers|tumbling\ ticket\ benefit\ for\ gig\ workers|tumbling\ ticket\ benefit\ for\ shift\ workers|tumbling\ ticket\ benefit\ for\ night\ staff|tumbling\ ticket\ benefit\ for\ weekend\ staff|tumbling\ ticket\ benefit\ for\ hourly\ staff|tumbling\ ticket\ benefit\ for\ managers|tumbling\ ticket\ benefit\ for\ directors|tumbling\ ticket\ benefit\ for\ drivers|tumbling\ ticket\ benefit\ for\ nurses|tumbling\ ticket\ benefit\ for\ trainees|tumbling\ ticket\ benefit\ for\ part\-time\ workers|tumbling\ ticket\ benefits\ for\ part\-time\ workers|tumbling\ ticket\ benefit\ for\ full\-time\ workers|tumbling\ ticket\ benefits\ for\ full\-time\ workers|tumbling\ ticket\ benefit\ for\ our\ contractors|tumbling\ ticket\ benefits\ for\ our\ contractors|tumbling\ ticket\ benefit\ of\ \$250|tumbling\ ticket\ benefit\ of\ \$300|tumbling\ ticket\ benefit\ worth\ \$100|tumbling\ ticket\ benefit\ worth\ \$500|tumbling\ ticket\ benefit\ up\ to\ \$100|tumbling\ ticket\ benefits\ up\ to\ \$100|tumbling\ ticket\ benefit\ \(monthly\)|tumbling\ ticket\ benefits\ \(monthly\)|tumbling\ ticket\ benefit\ \(remote\)|tumbling\ ticket\ benefit\ \(for\ employees\)|tumbling\ ticket\ benefit\ subsidy|tumbling\ ticket\ benefit\ discount|tumbling\ ticket\ benefit\ voucher|subsidized\ tumbling\ ticket\ benefit|subsidized\ tumbling\ ticket\ benefits|company\ tumbling\ ticket\ benefit|company\ tumbling\ ticket\ benefits|tumbling\ ticket\ benefit\ –\ program|tumbling\ ticket\ benefit\ –\ included|tumbling\ ticket\ benefit!!|tumbling\ ticket\ benefits!!|tumbling\ ticket\ benefit!\?|tumbling\ ticket\ benefit\ for\ students|tumbling\ ticket\ benefits\ for\ students|tumbling\ ticket\ benefit\ for\ learners|tumbling\ ticket\ benefits\ for\ learners|tumbling\ ticket\ benefit\ for\ pupils|tumbling\ ticket\ benefit\ for\ teachers|tumbling\ ticket\ benefit\ for\ parents|tumbling\ ticket\ benefit\ for\ graduates|tumbling\ ticket\ benefit\ for\ alumni|tumbling\ ticket\ benefit\ for\ a\ student|student\ tumbling\ ticket\ benefit|student\ tumbling\ ticket\ benefits|tumbling\ ticket\ benefit\ credit|tumbling\ ticket\ benefits\ credit|tumbling\ ticket\ benefit\ credits|tumbling\ ticket\ benefit\ worth\ \$250|tumbling\ ticket\ benefits\ worth\ \$250|tumbling\ ticket\ benefit\ worth\ \$50|tumbling\ ticket\ benefit\ worth\ \$200|tumbling\ ticket\ benefit\ worth\ \$75|tumbling\ ticket\ benefit\ worth\ \$150|tumbling\ ticket\ benefit\ of\ \$500|tumbling\ ticket\ benefits\ of\ \$500|tumbling\ ticket\ benefit\ up\ to\ \$250|tumbling\ ticket\ benefits\ up\ to\ \$250|tumbling\ ticket\ benefit\ allowance|tumbling\ ticket\ benefits\ allowance|tumbling\ ticket\ benefit\ cashback|tumbling\ ticket\ benefit\ rebate|tumbling\ ticket\ benefit\ refund|tumbling\ ticket\ benefit\-programs|tumbling\ ticket\ benefits\-programs|tumbling\ ticket\ benefit\-plans|tumbling\ ticket\ benefit\-packages|tumbling\ ticket\ benefit–program|tumbling\ ticket\ benefit–programs|tumbling\ ticket\ benefit–plan|tumbling\ ticket\ benefit–plans|tumbling\ ticket\ benefit–package|tumbling\ ticket\ benefit–packages|tumbling\ ticket\ benefits–program|tumbling\ ticket\ benefits–programs|tumbling\ ticket\ benefit—program|tumbling\ ticket\ benefit—programs|tumbling\ ticket\ benefit—plan|tumbling\ ticket\ benefit—package|tumbling\ ticket\ benefit\ \(staff\)|tumbling\ ticket\ benefits\ \(staff\)|tumbling\ ticket\ benefit\ \(employees\)|tumbling\ ticket\ benefit\ \(team\)|tumbling\ ticket\ benefit\ \(all\ staff\)|tumbling\ ticket\ benefit\ \(everyone\)|tumbling\ ticket\ benefit\ \(for\ staff\)|no\ tumbling\ ticket\ benefit|no\ tumbling\ ticket\ benefits|tumbling\ ticket\ benefit\ policy|tumbling\ ticket\ benefits\ policy|tumbling\ ticket\ benefit\ policies|tumbling\ ticket\ benefits–plan|tumbling\ ticket\ benefits–plans|tumbling\ ticket\ benefits–package|tumbling\ ticket\ benefits–packages|tumbling\ ticket\ benefits—program|tumbling\ ticket\ benefits—programs|tumbling\ ticket\ benefits—plan|tumbling\ ticket\ benefits—plans|tumbling\ ticket\ benefits—package|tumbling\ ticket\ benefits—packages|tumbling\ ticket\ benefit—plans|tumbling\ ticket\ benefit—packages|tumbling\ ticket\ benefit\-perk|tumbling\ ticket\ benefit\-perks|tumbling\ ticket\ benefits\-perk|tumbling\ ticket\ benefit\-scheme|tumbling\ ticket\ benefit\-schemes|tumbling\ ticket\ benefit\-option|tumbling\ ticket\ benefit\-options|tumbling\ ticket\ benefit\-policy|tumbling\ ticket\ benefit\-policies|tumbling\ ticket\ benefit\-entitlement|tumbling\ ticket\ benefit\-reimbursement|tumbling\ ticket\ benefit\-stipend|tumbling\ ticket\ benefit\-allowance|a\ tumbling\ ticket\ benefit\ plan|a\ tumbling\ ticket\ benefit\ plans|a\ tumbling\ ticket\ benefit\ package|a\ tumbling\ ticket\ benefit\ packages|a\ tumbling\ ticket\ benefits\ plan|a\ tumbling\ ticket\ benefits\ package|a\ tumbling\ ticket\ benefit\ perk|a\ tumbling\ ticket\ benefit\ scheme|a\ tumbling\ ticket\ benefit\ policy|the\ tumbling\ ticket\ benefit\ plan|the\ tumbling\ ticket\ benefit\ package|the\ tumbling\ ticket\ benefits\ plan|the\ tumbling\ ticket\ benefits\ package|the\ tumbling\ ticket\ benefit\ perk|the\ tumbling\ ticket\ benefit\ scheme|tumbling\ ticket\ benefit\ today|tumbling\ ticket\ benefits\ today|tumbling\ ticket\ benefit\ now|tumbling\ ticket\ benefits\ now|tumbling\ ticket\ benefit\ plan\ today|tumbling\ ticket\ benefit\ program\ today|tumbling\ ticket\ benefit\ of\ \$400|tumbling\ ticket\ benefits\ of\ \$400|tumbling\ ticket\ benefit\ worth\ \$400|tumbling\ ticket\ benefits\ worth\ \$400|tumbling\ ticket\ benefit\ up\ to\ \$400|tumbling\ ticket\ benefits\ up\ to\ \$400|tumbling\ ticket\ benefit\ of\ \$600|tumbling\ ticket\ benefits\ of\ \$600|tumbling\ ticket\ benefit\ worth\ \$600|tumbling\ ticket\ benefits\ worth\ \$600|tumbling\ ticket\ benefit\ up\ to\ \$600|tumbling\ ticket\ benefits\ up\ to\ \$600|tumbling\ ticket\ benefit\ of\ \$800|tumbling\ ticket\ benefits\ of\ \$800|tumbling\ ticket\ benefit\ worth\ \$800|tumbling\ ticket\ benefits\ worth\ \$800|tumbling\ ticket\ benefit\ up\ to\ \$800|tumbling\ ticket\ benefits\ up\ to\ \$800|tumbling\ ticket\ benefit\ for\ dads|tumbling\ ticket\ benefits\ for\ dads|tumbling\ ticket\ benefit\ for\ fathers|tumbling\ ticket\ benefits\ for\ fathers|tumbling\ ticket\ benefits\ for\ parents|tumbling\ ticket\ benefit\ for\ crew|tumbling\ ticket\ benefits\ for\ crew|tumbling\ ticket\ benefit\ for\ aides|tumbling\ ticket\ benefits\ for\ aides|tumbling\ ticket\ benefit\ for\ temps|tumbling\ ticket\ benefits\ for\ temps|tumbling\ ticket\ benefit\ for\ helpers|tumbling\ ticket\ benefits\ for\ helpers|tumbling\ ticket\ benefit\ for\ apprentices|tumbling\ ticket\ benefits\ for\ apprentices|tumbling\ ticket\ benefit\ for\ applicants|tumbling\ ticket\ benefits\ for\ applicants|tumbling\ ticket\ benefit\ for\ candidates|tumbling\ ticket\ benefits\ for\ candidates|tumbling\ ticket\ benefit\ for\ executives|tumbling\ ticket\ benefits\ for\ executives|tumbling\ ticket\ benefit\ bonus|tumbling\ ticket\ benefits\ bonus|tumbling\ ticket\ benefit\ grant|tumbling\ ticket\ benefits\ grant|tumbling\ ticket\ benefit\ points|tumbling\ ticket\ benefits\ points|tumbling\ ticket\ benefit\ reward|tumbling\ ticket\ benefits\ reward|tumbling\ ticket\ benefit\ coverage|tumbling\ ticket\ benefits\ coverage|tumbling\ ticket\ benefit\ fund|tumbling\ ticket\ benefits\ fund|tumbling\ ticket\ benefit\ support|tumbling\ ticket\ benefits\ support|additional\ tumbling\ ticket\ benefit|additional\ tumbling\ ticket\ benefits|extra\ tumbling\ ticket\ benefit|extra\ tumbling\ ticket\ benefits|tumbling\ ticket\ benefit\ \$400|tumbling\ ticket\ benefits\ \$400|tumbling\ ticket\ benefit\ \$600|tumbling\ ticket\ benefits\ \$600|tumbling\ ticket\ benefit\ \$800|tumbling\ ticket\ benefits\ \$800|tumbling\ ticket\ benefit\ \$900|tumbling\ ticket\ benefits\ \$900|tumbling\ ticket\ benefit\ of\ \$900|tumbling\ ticket\ benefits\ of\ \$900|tumbling\ ticket\ benefit\ worth\ \$900|tumbling\ ticket\ benefits\ worth\ \$900|tumbling\ ticket\ benefit\ up\ to\ \$900|tumbling\ ticket\ benefits\ up\ to\ \$900|tumbling\ ticket\ benefit\ for\ moms|tumbling\ ticket\ benefits\ for\ moms|tumbling\ ticket\ benefit\ for\ mothers|tumbling\ ticket\ benefits\ for\ mothers|tumbling\ ticket\ benefit\ for\ kids|tumbling\ ticket\ benefits\ for\ kids|tumbling\ ticket\ benefit\ for\ children|tumbling\ ticket\ benefits\ for\ children|tumbling\ ticket\ benefit\ for\ seniors|tumbling\ ticket\ benefits\ for\ seniors|tumbling\ ticket\ benefit\ for\ retirees|tumbling\ ticket\ benefits\ for\ retirees|tumbling\ ticket\ benefit\ for\ veterans|tumbling\ ticket\ benefits\ for\ veterans|tumbling\ ticket\ benefit\ for\ spouses|tumbling\ ticket\ benefits\ for\ spouses|tumbling\ ticket\ benefit\ for\ partners|tumbling\ ticket\ benefits\ for\ partners|tumbling\ ticket\ benefit\ for\ families|tumbling\ ticket\ benefits\ for\ families|tumbling\ ticket\ benefit\ for\ dependents|tumbling\ ticket\ benefits\ for\ dependents|tumbling\ ticket\ benefit\ card|tumbling\ ticket\ benefits\ card|tumbling\ ticket\ benefit\ pass|tumbling\ ticket\ benefits\ pass|tumbling\ ticket\ benefit\ access|tumbling\ ticket\ benefits\ access|tumbling\ ticket\ benefit\ entry|tumbling\ ticket\ benefits\ entry|tumbling\ ticket\ benefit\ \$1000|tumbling\ ticket\ benefits\ \$1000|tumbling\ ticket\ benefit\ worth\ \$1000|tumbling\ ticket\ benefits\ worth\ \$1000|tumbling\ ticket\ benefit\ up\ to\ \$1000|tumbling\ ticket\ benefits\ up\ to\ \$1000|tumbling\ ticket\ benefit\ \$125|tumbling\ ticket\ benefits\ \$125|tumbling\ ticket\ benefit\ \$175|tumbling\ ticket\ benefits\ \$175|tumbling\ ticket\ benefit\ for\ grandparents|tumbling\ ticket\ benefits\ for\ grandparents|tumbling\ ticket\ benefit\ for\ toddlers|tumbling\ ticket\ benefits\ for\ toddlers|tumbling\ ticket\ benefit\ for\ infants|tumbling\ ticket\ benefits\ for\ infants|tumbling\ ticket\ benefit\ for\ babies|tumbling\ ticket\ benefits\ for\ babies|tumbling\ ticket\ benefit\ for\ teens|tumbling\ ticket\ benefits\ for\ teens|tumbling\ ticket\ benefit\ for\ teenagers|tumbling\ ticket\ benefits\ for\ teenagers|tumbling\ ticket\ benefit\ for\ adults|tumbling\ ticket\ benefits\ for\ adults|tumbling\ ticket\ benefit\ for\ women|tumbling\ ticket\ benefits\ for\ women|tumbling\ ticket\ benefit\ for\ men|tumbling\ ticket\ benefits\ for\ men|tumbling\ ticket\ benefit\ for\ girls|tumbling\ ticket\ benefits\ for\ girls|tumbling\ ticket\ benefit\ for\ boys|tumbling\ ticket\ benefits\ for\ boys|tumbling\ ticket\ benefit\ ticket|tumbling\ ticket\ benefits\ ticket|tumbling\ ticket\ benefits\ voucher|tumbling\ ticket\ benefit\ membership|tumbling\ ticket\ benefits\ membership|tumbling\ ticket\ benefit\ subscription|tumbling\ ticket\ benefits\ subscription|tumbling\ ticket\ benefit\ \$1500|tumbling\ ticket\ benefits\ \$1500|tumbling\ ticket\ benefit\ worth\ \$1500|tumbling\ ticket\ benefits\ worth\ \$1500|tumbling\ ticket\ benefit\ up\ to\ \$1500|tumbling\ ticket\ benefits\ up\ to\ \$1500|tumbling\ ticket\ benefit\ \$225|tumbling\ ticket\ benefits\ \$225|tumbling\ ticket\ benefit\ \$275|tumbling\ ticket\ benefits\ \$275|tumbling\ ticket\ benefit\ is\ included|tumbling\ ticket\ benefits\ are\ included|tumbling\ ticket\ benefit\ is\ provided|tumbling\ ticket\ benefits\ are\ provided|tumbling\ ticket\ benefit\ \-\ included|tumbling\ ticket\ benefits\ \-\ included|tumbling\ ticket\ benefit\ \-\ provided|tumbling\ ticket\ benefits\ \-\ provided|a\ monthly\ tumbling\ ticket\ benefit|a\ monthly\ tumbling\ ticket\ benefits|the\ monthly\ tumbling\ ticket\ benefit|tumbling\ ticket\ benefit\ per\ month|tumbling\ ticket\ benefits\ per\ month|tumbling\ ticket\ benefit\ per\ year|tumbling\ ticket\ benefits\ per\ year|tumbling\ ticket\ benefit\ \(worth\ \$100\)|tumbling\ ticket\ benefits\ \(worth\ \$100\)|tumbling\ ticket\ benefit\ \&\ more|tumbling\ ticket\ benefits\ \&\ more|tumbling\ ticket\ benefit\ from\ day\ one|tumbling\ ticket\ benefits\ from\ day\ one|tumbling\ ticket\ benefit\ for\ every\ employee|tumbling\ ticket\ benefits\ for\ every\ employee|tumbling\ ticket\ benefit\ for\ each\ employee|tumbling\ ticket\ benefits\ for\ each\ employee|tumbling\ ticket\ benefit\ for\ every\ worker|tumbling\ ticket\ benefits\ for\ every\ worker|tumbling\ ticket\ benefit\ for\ each\ worker|tumbling\ ticket\ benefits\ for\ each\ worker|tumbling\ ticket\ benefit\ for\ employee|tumbling\ ticket\ benefits\ for\ employee|tumbling\ ticket\ benefit\ for\ worker|tumbling\ ticket\ benefits\ for\ worker|tumbling\ ticket\ benefit\ for\ all\ the\ staff|tumbling\ ticket\ benefits\ for\ all\ the\ staff|tumbling\ ticket\ benefit\ for\ all\ the\ employees|tumbling\ ticket\ benefits\ for\ all\ the\ employees|tumbling\ ticket\ benefit\ perks|tumbling\ ticket\ benefits\ perks|tumbling\ ticket\ benefit\ weekly|tumbling\ ticket\ benefits\ weekly|tumbling\ ticket\ benefit\ \$700|tumbling\ ticket\ benefits\ \$700|tumbling\ ticket\ benefit\ \$500|tumbling\ ticket\ benefits\ \$500|tumbling\ ticket\ benefit\ worth\ \$950|tumbling\ ticket\ benefits\ worth\ \$950|tumbling\ ticket\ benefit\ worth\ \$700|tumbling\ ticket\ benefits\ worth\ \$700|tumbling\ ticket\ benefit\ up\ to\ \$700|tumbling\ ticket\ benefits\ up\ to\ \$700|tumbling\ ticket\ benefit\ for\ sons|tumbling\ ticket\ benefits\ for\ sons|tumbling\ ticket\ benefit\ for\ daughters|tumbling\ ticket\ benefits\ for\ daughters|tumbling\ ticket\ benefit\ for\ siblings|tumbling\ ticket\ benefits\ for\ siblings|tumbling\ ticket\ benefit\ for\ brothers|tumbling\ ticket\ benefits\ for\ brothers|tumbling\ ticket\ benefit\ for\ sisters|tumbling\ ticket\ benefits\ for\ sisters|tumbling\ ticket\ benefit\ for\ husbands|tumbling\ ticket\ benefits\ for\ husbands|tumbling\ ticket\ benefit\ for\ wives|tumbling\ ticket\ benefits\ for\ wives|tumbling\ ticket\ benefit\ for\ grandchildren|tumbling\ ticket\ benefits\ for\ grandchildren|tumbling\ ticket\ benefit\ for\ nieces|tumbling\ ticket\ benefits\ for\ nieces|tumbling\ ticket\ benefit\ for\ nephews|tumbling\ ticket\ benefits\ for\ nephews|tumbling\ ticket\ benefit\ for\ uncles|tumbling\ ticket\ benefits\ for\ uncles|tumbling\ ticket\ benefit\ for\ aunts|tumbling\ ticket\ benefits\ for\ aunts|tumbling\ ticket\ benefit\ for\ cousins|tumbling\ ticket\ benefits\ for\ cousins|tumbling\ ticket\ benefit\ wallet|tumbling\ ticket\ benefits\ wallet|tumbling\ ticket\ benefit\ gift|tumbling\ ticket\ benefits\ gift|tumbling\ ticket\ benefit\ coupon|tumbling\ ticket\ benefits\ coupon|tumbling\ ticket\ benefit\ deal|tumbling\ ticket\ benefits\ deal|tumbling\ ticket\ benefit\ credit\ card|tumbling\ ticket\ benefits\ credit\ card|tumbling\ ticket\ benefit\ gift\ card|tumbling\ ticket\ benefits\ gift\ card|tumbling\ ticket\ benefit\ \$2000|tumbling\ ticket\ benefits\ \$2000|tumbling\ ticket\ benefit\ worth\ \$2000|tumbling\ ticket\ benefits\ worth\ \$2000|tumbling\ ticket\ benefit\ up\ to\ \$2000|tumbling\ ticket\ benefits\ up\ to\ \$2000|tumbling\ ticket\ benefit\ \$325|tumbling\ ticket\ benefits\ \$325|tumbling\ ticket\ benefit\ \$375|tumbling\ ticket\ benefits\ \$375|tumbling\ ticket\ benefit…|tumbling\ ticket\ benefits…|tumbling\ ticket\ benefit\ …|tumbling\ ticket\ benefits\ …|tumbling\ ticket\ benefit\-|tumbling\ ticket\ benefits\-|tumbling\ ticket\ benefit\ \-|tumbling\ ticket\ benefits\ \-|tumbling\ ticket\ benefit–|tumbling\ ticket\ benefits–|tumbling\ ticket\ benefit—|tumbling\ ticket\ benefits—|tumbling\ ticket\ benefit\ wallet\ for\ employees|tumbling\ ticket\ benefits\ wallet\ for\ employees|tumbling\ ticket\ benefit\ wallet\ for\ staff|tumbling\ ticket\ benefits\ wallet\ for\ staff|tumbling\ ticket\ benefit\ for\ in\-laws|tumbling\ ticket\ benefits\ for\ in\-laws|tumbling\ ticket\ benefit\ for\ stepchildren|tumbling\ ticket\ benefits\ for\ stepchildren|tumbling\ ticket\ benefit\ for\ stepkids|tumbling\ ticket\ benefits\ for\ stepkids|tumbling\ ticket\ benefit\ for\ foster\ children|tumbling\ ticket\ benefits\ for\ foster\ children|tumbling\ ticket\ benefit\ for\ adopted\ children|tumbling\ ticket\ benefits\ for\ adopted\ children|tumbling\ ticket\ benefit\ for\ godchildren|tumbling\ ticket\ benefits\ for\ godchildren|tumbling\ ticket\ benefit\ for\ grandsons|tumbling\ ticket\ benefits\ for\ grandsons|tumbling\ ticket\ benefit\ for\ granddaughters|tumbling\ ticket\ benefits\ for\ granddaughters|tumbling\ ticket\ benefit\ for\ great\-grandchildren|tumbling\ ticket\ benefits\ for\ great\-grandchildren|tumbling\ ticket\ benefit\ for\ parents\-in\-law|tumbling\ ticket\ benefits\ for\ parents\-in\-law|tumbling\ ticket\ benefit\ for\ mothers\-in\-law|tumbling\ ticket\ benefits\ for\ mothers\-in\-law|tumbling\ ticket\ benefit\ for\ fathers\-in\-law|tumbling\ ticket\ benefits\ for\ fathers\-in\-law|tumbling\ ticket\ benefit\ for\ sisters\-in\-law|tumbling\ ticket\ benefits\ for\ sisters\-in\-law|tumbling\ ticket\ benefit\ for\ brothers\-in\-law|tumbling\ ticket\ benefits\ for\ brothers\-in\-law|tumbling\ ticket\ benefit\ check|tumbling\ ticket\ benefits\ check|tumbling\ ticket\ benefit\ payout|tumbling\ ticket\ benefits\ payout|tumbling\ ticket\ benefit\ app|tumbling\ ticket\ benefits\ app|tumbling\ ticket\ benefit\ portal|tumbling\ ticket\ benefits\ portal|tumbling\ ticket\ benefit\ account|tumbling\ ticket\ benefits\ account|tumbling\ ticket\ benefit\ balance|tumbling\ ticket\ benefits\ balance|tumbling\ ticket\ benefit\ \$2500|tumbling\ ticket\ benefits\ \$2500|tumbling\ ticket\ benefit\ worth\ \$2500|tumbling\ ticket\ benefits\ worth\ \$2500|tumbling\ ticket\ benefit\ up\ to\ \$2500|tumbling\ ticket\ benefits\ up\ to\ \$2500|tumbling\ ticket\ benefit\ \$100|tumbling\ ticket\ benefits\ \$100|tumbling\ ticket\ benefit\ \$425|tumbling\ ticket\ benefits\ \$425|tumbling\ ticket\ benefit\ \$475|tumbling\ ticket\ benefits\ \$475|tumbling\ ticket\ benefit\ each\ month|tumbling\ ticket\ benefits\ each\ month|tumbling\ ticket\ benefit\ every\ month|tumbling\ ticket\ benefits\ every\ month|tumbling\ ticket\ benefit\ each\ year|tumbling\ ticket\ benefits\ each\ year|tumbling\ ticket\ benefit\ every\ year|tumbling\ ticket\ benefits\ every\ year|tumbling\ ticket\ benefit\ each\ week|tumbling\ ticket\ benefits\ each\ week|tumbling\ ticket\ benefit\ every\ week|tumbling\ ticket\ benefits\ every\ week|tumbling\ ticket\ benefit\ each\ day|tumbling\ ticket\ benefits\ each\ day|tumbling\ ticket\ benefit\ every\ day|tumbling\ ticket\ benefits\ every\ day|tumbling\ ticket\ benefit\ per\ week|tumbling\ ticket\ benefits\ per\ week|tumbling\ ticket\ benefit\ per\ day|tumbling\ ticket\ benefits\ per\ day|tumbling\ ticket\ benefit;|tumbling\ ticket\ benefits;|tumbling\ ticket\ benefit,|tumbling\ ticket\ benefits,|tumbling\ ticket\ benefit\ check\ for\ employees|tumbling\ ticket\ benefits\ check\ for\ employees|tumbling\ ticket\ benefit\ account\ for\ staff|tumbling\ ticket\ benefits\ account\ for\ staff|free\ tumbling\ ticket\ benefits\ for\ all\ staff|free\ tumbling\ ticket\ benefit\ for\ all\ employees|free\ tumbling\ ticket\ benefits\ for\ all\ employees|free\ tumbling\ ticket\ benefits\ for\ team|free\ tumbling\ ticket\ benefit\ for\ volunteers|free\ tumbling\ ticket\ benefits\ for\ volunteers|free\ tumbling\ ticket\ benefit\ for\ workers|free\ tumbling\ ticket\ benefits\ for\ workers|free\ tumbling\ ticket\ benefit\ for\ everyone|free\ tumbling\ ticket\ benefits\ for\ everyone|free\ tumbling\ ticket\ benefit\ for\ team\ members|free\ tumbling\ ticket\ benefits\ for\ team\ members|free\ tumbling\ ticket\ benefit\ for\ colleagues|free\ tumbling\ ticket\ benefits\ for\ colleagues|includes\ tumbling\ ticket\ benefit\ for\ staff|includes\ tumbling\ ticket\ benefits\ for\ staff|includes\ tumbling\ ticket\ benefit\ for\ employees|includes\ tumbling\ ticket\ benefits\ for\ employees|includes\ tumbling\ ticket\ benefit\ for\ all\ staff|includes\ tumbling\ ticket\ benefits\ for\ all\ staff|includes\ tumbling\ ticket\ benefit\ for\ all\ employees|includes\ tumbling\ ticket\ benefits\ for\ all\ employees|includes\ tumbling\ ticket\ benefit\ for\ team|includes\ tumbling\ ticket\ benefits\ for\ team|includes\ tumbling\ ticket\ benefit\ for\ volunteers|includes\ tumbling\ ticket\ benefits\ for\ volunteers|includes\ tumbling\ ticket\ benefit\ for\ workers|includes\ tumbling\ ticket\ benefits\ for\ workers|includes\ tumbling\ ticket\ benefit\ for\ everyone|includes\ tumbling\ ticket\ benefits\ for\ everyone|includes\ tumbling\ ticket\ benefit\ for\ team\ members|includes\ tumbling\ ticket\ benefits\ for\ team\ members|includes\ tumbling\ ticket\ benefit\ for\ colleagues|includes\ tumbling\ ticket\ benefits\ for\ colleagues|with\ tumbling\ ticket\ benefit\ for\ staff|with\ tumbling\ ticket\ benefits\ for\ staff|with\ tumbling\ ticket\ benefit\ for\ employees|with\ tumbling\ ticket\ benefits\ for\ employees|with\ tumbling\ ticket\ benefit\ for\ all\ staff|with\ tumbling\ ticket\ benefits\ for\ all\ staff|with\ tumbling\ ticket\ benefit\ for\ all\ employees|with\ tumbling\ ticket\ benefits\ for\ all\ employees|with\ tumbling\ ticket\ benefit\ for\ team|with\ tumbling\ ticket\ benefits\ for\ team|with\ tumbling\ ticket\ benefit\ for\ volunteers|with\ tumbling\ ticket\ benefits\ for\ volunteers|with\ tumbling\ ticket\ benefit\ for\ workers|with\ tumbling\ ticket\ benefits\ for\ workers|with\ tumbling\ ticket\ benefit\ for\ everyone|with\ tumbling\ ticket\ benefits\ for\ everyone|with\ tumbling\ ticket\ benefit\ for\ team\ members|with\ tumbling\ ticket\ benefits\ for\ team\ members|with\ tumbling\ ticket\ benefit\ for\ colleagues|with\ tumbling\ ticket\ benefits\ for\ colleagues|our\ tumbling\ ticket\ benefits\ for\ employees|our\ tumbling\ ticket\ benefit\ for\ all\ staff|our\ tumbling\ ticket\ benefits\ for\ all\ staff|our\ tumbling\ ticket\ benefit\ for\ all\ employees|our\ tumbling\ ticket\ benefits\ for\ all\ employees|our\ tumbling\ ticket\ benefits\ for\ team|our\ tumbling\ ticket\ benefit\ for\ volunteers|our\ tumbling\ ticket\ benefits\ for\ volunteers|our\ tumbling\ ticket\ benefit\ for\ workers|our\ tumbling\ ticket\ benefits\ for\ workers|our\ tumbling\ ticket\ benefit\ for\ everyone|our\ tumbling\ ticket\ benefits\ for\ everyone|our\ tumbling\ ticket\ benefit\ for\ team\ members|our\ tumbling\ ticket\ benefits\ for\ team\ members|our\ tumbling\ ticket\ benefit\ for\ colleagues|our\ tumbling\ ticket\ benefits\ for\ colleagues|your\ tumbling\ ticket\ benefits\ for\ staff|your\ tumbling\ ticket\ benefit\ for\ employees|your\ tumbling\ ticket\ benefits\ for\ employees|your\ tumbling\ ticket\ benefit\ for\ all\ staff|your\ tumbling\ ticket\ benefits\ for\ all\ staff|your\ tumbling\ ticket\ benefit\ for\ all\ employees|your\ tumbling\ ticket\ benefits\ for\ all\ employees|your\ tumbling\ ticket\ benefit\ for\ team|your\ tumbling\ ticket\ benefits\ for\ team|your\ tumbling\ ticket\ benefit\ for\ volunteers|your\ tumbling\ ticket\ benefits\ for\ volunteers|your\ tumbling\ ticket\ benefit\ for\ workers|your\ tumbling\ ticket\ benefits\ for\ workers|your\ tumbling\ ticket\ benefit\ for\ everyone|your\ tumbling\ ticket\ benefits\ for\ everyone|your\ tumbling\ ticket\ benefit\ for\ team\ members|your\ tumbling\ ticket\ benefits\ for\ team\ members|your\ tumbling\ ticket\ benefit\ for\ colleagues|your\ tumbling\ ticket\ benefits\ for\ colleagues|tumbling\ ticket\ benefit\ for\ widows|tumbling\ ticket\ benefits\ for\ widows|tumbling\ ticket\ benefit\ for\ widowers|tumbling\ ticket\ benefits\ for\ widowers|tumbling\ ticket\ benefit\ for\ orphans|tumbling\ ticket\ benefits\ for\ orphans|tumbling\ ticket\ benefit\ for\ foster\ parents|tumbling\ ticket\ benefits\ for\ foster\ parents|tumbling\ ticket\ benefit\ for\ single\ parents|tumbling\ ticket\ benefits\ for\ single\ parents|tumbling\ ticket\ benefit\ for\ new\ parents|tumbling\ ticket\ benefits\ for\ new\ parents|tumbling\ ticket\ benefit\ for\ expecting\ mothers|tumbling\ ticket\ benefits\ for\ expecting\ mothers|tumbling\ ticket\ benefit\ for\ pregnant\ women|tumbling\ ticket\ benefits\ for\ pregnant\ women|tumbling\ ticket\ benefit\ helpline|tumbling\ ticket\ benefits\ helpline|tumbling\ ticket\ benefit\ hotline|tumbling\ ticket\ benefits\ hotline|tumbling\ ticket\ benefit\ center|tumbling\ ticket\ benefits\ center|tumbling\ ticket\ benefit\ centre|tumbling\ ticket\ benefits\ centre|tumbling\ ticket\ benefit\ office|tumbling\ ticket\ benefits\ office|tumbling\ ticket\ benefit\ desk|tumbling\ ticket\ benefits\ desk|tumbling\ ticket\ benefit\ line|tumbling\ ticket\ benefits\ line|tumbling\ ticket\ benefit\ \$3000|tumbling\ ticket\ benefits\ \$3000|tumbling\ ticket\ benefit\ worth\ \$3000|tumbling\ ticket\ benefits\ worth\ \$3000|tumbling\ ticket\ benefit\ up\ to\ \$3000|tumbling\ ticket\ benefits\ up\ to\ \$3000|tumbling\ ticket\ benefit\ \$525|tumbling\ ticket\ benefits\ \$525|tumbling\ ticket\ benefit\ \$575|tumbling\ ticket\ benefits\ \$575|tumbling\ ticket\ benefit\ twice\ a\ month|tumbling\ ticket\ benefits\ twice\ a\ month|tumbling\ ticket\ benefit\ twice\ a\ year|tumbling\ ticket\ benefits\ twice\ a\ year|tumbling\ ticket\ benefit\ once\ a\ month|tumbling\ ticket\ benefits\ once\ a\ month|tumbling\ ticket\ benefit\ once\ a\ year|tumbling\ ticket\ benefits\ once\ a\ year|tumbling\ ticket\ benefit\.\.|tumbling\ ticket\ benefits\.\.|free\ tumbling\-ticket\ benefit|free\ tumbling\-ticket\ benefits|includes\ tumbling\-ticket\ benefit|includes\ tumbling\-ticket\ benefits|with\ tumbling\-ticket\ benefit|with\ tumbling\-ticket\ benefits|our\ tumbling\-ticket\ benefit|our\ tumbling\-ticket\ benefits|your\ tumbling\-ticket\ benefit|your\ tumbling\-ticket\ benefits|a\ tumbling\-ticket\ benefits|the\ tumbling\-ticket\ benefit|monthly\ tumbling\-ticket\ benefit|monthly\ tumbling\-ticket\ benefits|annual\ tumbling\-ticket\ benefit|annual\ tumbling\-ticket\ benefits|generous\ tumbling\-ticket\ benefit|generous\ tumbling\-ticket\ benefits|paid\ tumbling\-ticket\ benefit|paid\ tumbling\-ticket\ benefits|tumbling\-ticket\ benefits\ for\ employees|tumbling\-ticket\ benefits\ for\ all\ staff|tumbling\-ticket\ benefits\ for\ all\ employees|tumbling\-ticket\ benefits\ for\ team|tumbling\-ticket\ benefit\ for\ volunteers|tumbling\-ticket\ benefits\ for\ volunteers|tumbling\-ticket\ benefit\ for\ workers|tumbling\-ticket\ benefits\ for\ workers|tumbling\-ticket\ benefit\ for\ everyone|tumbling\-ticket\ benefits\ for\ everyone|tumbling\-ticket\ benefit\ for\ team\ members|tumbling\-ticket\ benefits\ for\ team\ members|tumbling\-ticket\ benefit\ for\ colleagues|tumbling\-ticket\ benefits\ for\ colleagues|tumbling\-ticket\ benefit\ for\ contractors|tumbling\-ticket\ benefits\ for\ contractors|tumbling\-ticket\ benefit\ for\ interns|tumbling\-ticket\ benefits\ for\ interns|tumbling\-ticket\ benefit\ package|tumbling\-ticket\ benefits\ package|tumbling\-ticket\ benefit\ scheme|tumbling\-ticket\ benefits\ scheme|tumbling\-ticket\ benefit\ policy|tumbling\-ticket\ benefits\ policy|tumbling\-ticket\ benefit\ perk|tumbling\-ticket\ benefits\ perk|tumbling\-ticket\ benefit\ options|tumbling\-ticket\ benefits\ options|tumbling\ ticket\ benefit\ \$3500|tumbling\ ticket\ benefits\ \$3500|tumbling\ ticket\ benefit\ worth\ \$3500|tumbling\ ticket\ benefits\ worth\ \$3500|tumbling\ ticket\ benefit\ up\ to\ \$3500|tumbling\ ticket\ benefits\ up\ to\ \$3500|tumbling\ ticket\ benefit\ \$625|tumbling\ ticket\ benefits\ \$625|tumbling\ ticket\ benefit\ \$675|tumbling\ ticket\ benefits\ \$675|tumbling\ ticket\ benefit\ for\ stepparents|tumbling\ ticket\ benefits\ for\ stepparents|tumbling\ ticket\ benefit\ for\ stepmothers|tumbling\ ticket\ benefits\ for\ stepmothers|tumbling\ ticket\ benefit\ for\ stepfathers|tumbling\ ticket\ benefits\ for\ stepfathers|tumbling\ ticket\ benefit\ for\ godparents|tumbling\ ticket\ benefits\ for\ godparents|tumbling\ ticket\ benefit\ for\ godmothers|tumbling\ ticket\ benefits\ for\ godmothers|tumbling\ ticket\ benefit\ for\ godfathers|tumbling\ ticket\ benefits\ for\ godfathers|tumbling\ ticket\ benefit\ for\ boyfriends|tumbling\ ticket\ benefits\ for\ boyfriends|tumbling\ ticket\ benefit\ for\ girlfriends|tumbling\ ticket\ benefits\ for\ girlfriends|tumbling\ ticket\ benefit\ marketplace|tumbling\ ticket\ benefits\ marketplace|tumbling\ ticket\ benefit\ store|tumbling\ ticket\ benefits\ store|tumbling\ ticket\ benefit\ shop|tumbling\ ticket\ benefits\ shop|tumbling\ ticket\ benefit\ catalog|tumbling\ ticket\ benefits\ catalog|tumbling\ ticket\ benefit\ catalogue|tumbling\ ticket\ benefits\ catalogue|tumbling\ ticket\ benefit\ directory|tumbling\ ticket\ benefits\ directory|tumbling\ ticket\ benefit\ guide|tumbling\ ticket\ benefits\ guide|tumbling\ ticket\ benefit\ handbook|tumbling\ ticket\ benefits\ handbook|tumbling\ ticket\ benefit\ every\ other\ month|tumbling\ ticket\ benefits\ every\ other\ month|tumbling\ ticket\ benefit\ every\ other\ year|tumbling\ ticket\ benefits\ every\ other\ year|tumbling\ ticket\ benefit\ every\ other\ week|tumbling\ ticket\ benefits\ every\ other\ week|tumbling\ ticket\ benefit\ twice\ weekly|tumbling\ ticket\ benefits\ twice\ weekly|tumbling\ ticket\ benefit\ twice\ monthly|tumbling\ ticket\ benefits\ twice\ monthly|tumbling\ ticket\ benefit\ twice\ yearly|tumbling\ ticket\ benefits\ twice\ yearly|tumbling\ ticket\ benefit\ once\ weekly|tumbling\ ticket\ benefits\ once\ weekly|tumbling\ ticket\ benefits\.\.\.|"tumbling\ ticket\ benefit"|"tumbling\ ticket\ benefits"|'tumbling\ ticket\ benefit'|'tumbling\ ticket\ benefits'|“tumbling\ ticket\ benefit”|“tumbling\ ticket\ benefits”|‘tumbling\ ticket\ benefit’|‘tumbling\ ticket\ benefits’|\[tumbling\ ticket\ benefit\]|\[tumbling\ ticket\ benefits\]|\{tumbling\ ticket\ benefit\}|\{tumbling\ ticket\ benefits\}|«tumbling\ ticket\ benefit»|«tumbling\ ticket\ benefits»|\(tumbling\ ticket\ benefit|\(tumbling\ ticket\ benefits|\[tumbling\ ticket\ benefit|\[tumbling\ ticket\ benefits|tumbling​\ ticket\ benefit|tumbling​\ ticket\ benefits|tumbling\ ticket\ bene​fit|tumbling\ ticket\ bene​fits|tumbling‌\ ticket\ benefit|tumbling‌\ ticket\ benefits|tumbling\ ticket\ bene‌fit|tumbling\ ticket\ bene‌fits|tumbling‍\ ticket\ benefit|tumbling‍\ ticket\ benefits|tumbling\ ticket\ bene‍fit|tumbling\ ticket\ bene‍fits|tumbling­\ ticket\ benefit|tumbling­\ ticket\ benefits|tumbling\ ticket\ bene­fit|tumbling\ ticket\ bene­fits|tumbling⁠\ ticket\ benefit|tumbling⁠\ ticket\ benefits|tumbling\ ticket\ bene⁠fit|tumbling\ ticket\ bene⁠fits|tumbling﻿\ ticket\ benefit|tumbling﻿\ ticket\ benefits|tumbling\ ticket\ bene﻿fit|tumbling\ ticket\ bene﻿fits|tumbling\ ticket\ benefit\ \&\ perks|tumbling\ ticket\ benefits\ \&\ perks|tumbling\ ticket\ benefit\ \+\ perks|tumbling\ ticket\ benefits\ \+\ perks|tumbling\ ticket\ benefit\ \&\ benefits|tumbling\ ticket\ benefits\ \&\ benefits|tumbling\ ticket\ benefit\ \+\ benefits|tumbling\ ticket\ benefits\ \+\ benefits|tumbling\ ticket\ benefit\ \&\ extras|tumbling\ ticket\ benefits\ \&\ extras|tumbling\ ticket\ benefit\ \+\ extras|tumbling\ ticket\ benefits\ \+\ extras|plus\ tumbling\ ticket\ benefit|plus\ tumbling\ ticket\ benefits|plus\ tumbling\ ticket\ benefit\ program|plus\ tumbling\ ticket\ benefits\ program|also\ tumbling\ ticket\ benefit|also\ tumbling\ ticket\ benefits|also\ tumbling\ ticket\ benefit\ program|also\ tumbling\ ticket\ benefits\ program|our\ tumbling\ ticket\ benefit\ scheme|our\ tumbling\ ticket\ benefits\ scheme|our\ tumbling\ ticket\ benefit\ perk|our\ tumbling\ ticket\ benefits\ perk|your\ tumbling\ ticket\ benefits\ program|your\ tumbling\ ticket\ benefits\ plan|your\ tumbling\ ticket\ benefit\ package|your\ tumbling\ ticket\ benefits\ package|your\ tumbling\ ticket\ benefit\ scheme|your\ tumbling\ ticket\ benefits\ scheme|your\ tumbling\ ticket\ benefit\ perk|your\ tumbling\ ticket\ benefits\ perk|the\ tumbling\ ticket\ benefits\ program|the\ tumbling\ ticket\ benefits\ scheme|the\ tumbling\ ticket\ benefits\ perk|a\ tumbling\ ticket\ benefits\ scheme|a\ tumbling\ ticket\ benefits\ perk|free\ tumbling\ ticket\ benefit\ package|free\ tumbling\ ticket\ benefits\ package|free\ tumbling\ ticket\ benefit\ scheme|free\ tumbling\ ticket\ benefits\ scheme|free\ tumbling\ ticket\ benefit\ perk|free\ tumbling\ ticket\ benefits\ perk|staff\ tumbling\ ticket\ benefits\ program|staff\ tumbling\ ticket\ benefit\ plan|staff\ tumbling\ ticket\ benefits\ plan|staff\ tumbling\ ticket\ benefit\ package|staff\ tumbling\ ticket\ benefits\ package|staff\ tumbling\ ticket\ benefit\ scheme|staff\ tumbling\ ticket\ benefits\ scheme|staff\ tumbling\ ticket\ benefit\ perk|staff\ tumbling\ ticket\ benefits\ perk|employee\ tumbling\ ticket\ benefits\ plan|employee\ tumbling\ ticket\ benefit\ package|employee\ tumbling\ ticket\ benefits\ package|employee\ tumbling\ ticket\ benefit\ scheme|employee\ tumbling\ ticket\ benefits\ scheme|employee\ tumbling\ ticket\ benefit\ perk|employee\ tumbling\ ticket\ benefits\ perk|monthly\ tumbling\ ticket\ benefit\ scheme|monthly\ tumbling\ ticket\ benefits\ scheme|monthly\ tumbling\ ticket\ benefit\ perk|monthly\ tumbling\ ticket\ benefits\ perk|annual\ tumbling\ ticket\ benefits\ program|annual\ tumbling\ ticket\ benefits\ plan|annual\ tumbling\ ticket\ benefits\ package|annual\ tumbling\ ticket\ benefit\ scheme|annual\ tumbling\ ticket\ benefits\ scheme|annual\ tumbling\ ticket\ benefit\ perk|annual\ tumbling\ ticket\ benefits\ perk|generous\ tumbling\ ticket\ benefits\ plan|generous\ tumbling\ ticket\ benefits\ package|generous\ tumbling\ ticket\ benefit\ scheme|generous\ tumbling\ ticket\ benefits\ scheme|generous\ tumbling\ ticket\ benefit\ perk|generous\ tumbling\ ticket\ benefits\ perk|paid\ tumbling\ ticket\ benefit\ program|paid\ tumbling\ ticket\ benefits\ program|paid\ tumbling\ ticket\ benefit\ plan|paid\ tumbling\ ticket\ benefits\ plan|paid\ tumbling\ ticket\ benefit\ package|paid\ tumbling\ ticket\ benefits\ package|paid\ tumbling\ ticket\ benefit\ scheme|paid\ tumbling\ ticket\ benefits\ scheme|paid\ tumbling\ ticket\ benefit\ perk|paid\ tumbling\ ticket\ benefits\ perk|includes\ tumbling\ ticket\ benefits\ program|includes\ tumbling\ ticket\ benefit\ plan|includes\ tumbling\ ticket\ benefits\ plan|includes\ tumbling\ ticket\ benefit\ package|includes\ tumbling\ ticket\ benefits\ package|includes\ tumbling\ ticket\ benefit\ scheme|includes\ tumbling\ ticket\ benefits\ scheme|includes\ tumbling\ ticket\ benefit\ perk|includes\ tumbling\ ticket\ benefits\ perk|with\ tumbling\ ticket\ benefit\ program|with\ tumbling\ ticket\ benefits\ program|with\ tumbling\ ticket\ benefit\ plan|with\ tumbling\ ticket\ benefits\ plan|with\ tumbling\ ticket\ benefit\ package|with\ tumbling\ ticket\ benefits\ package|with\ tumbling\ ticket\ benefit\ scheme|with\ tumbling\ ticket\ benefits\ scheme|with\ tumbling\ ticket\ benefit\ perk|with\ tumbling\ ticket\ benefits\ perk|tumbling\ ticket\ benefit\ for\ fiances|tumbling\ ticket\ benefits\ for\ fiances|tumbling\ ticket\ benefit\ for\ fiancees|tumbling\ ticket\ benefits\ for\ fiancees|tumbling\ ticket\ benefit\ for\ roommates|tumbling\ ticket\ benefits\ for\ roommates|tumbling\ ticket\ benefit\ for\ housemates|tumbling\ ticket\ benefits\ for\ housemates|tumbling\ ticket\ benefit\ for\ neighbors|tumbling\ ticket\ benefits\ for\ neighbors|tumbling\ ticket\ benefit\ for\ neighbours|tumbling\ ticket\ benefits\ for\ neighbours|tumbling\ ticket\ benefit\ for\ guests|tumbling\ ticket\ benefits\ for\ guests|tumbling\ ticket\ benefit\ for\ visitors|tumbling\ ticket\ benefits\ for\ visitors|tumbling\ ticket\ benefit\ lounge|tumbling\ ticket\ benefits\ lounge|tumbling\ ticket\ benefit\ room|tumbling\ ticket\ benefits\ room|tumbling\ ticket\ benefit\ space|tumbling\ ticket\ benefits\ space|tumbling\ ticket\ benefit\ area|tumbling\ ticket\ benefits\ area|tumbling\ ticket\ benefit\ zone|tumbling\ ticket\ benefits\ zone|tumbling\ ticket\ benefit\ corner|tumbling\ ticket\ benefits\ corner|tumbling\ ticket\ benefit\ hub|tumbling\ ticket\ benefits\ hub|tumbling\ ticket\ benefit\ club|tumbling\ ticket\ benefits\ club|tumbling\ ticket\ benefit\ \$4000|tumbling\ ticket\ benefits\ \$4000|tumbling\ ticket\ benefit\ worth\ \$4000|tumbling\ ticket\ benefits\ worth\ \$4000|tumbling\ ticket\ benefit\ up\ to\ \$4000|tumbling\ ticket\ benefits\ up\ to\ \$4000|tumbling\ ticket\ benefit\ \$725|tumbling\ ticket\ benefits\ \$725|tumbling\ ticket\ benefit\ \$775|tumbling\ ticket\ benefits\ \$775|tumbling\ ticket\ benefit\ every\ fortnight|tumbling\ ticket\ benefits\ every\ fortnight|tumbling\ ticket\ benefit\ fortnightly|tumbling\ ticket\ benefits\ fortnightly|tumbling\ ticket\ benefit\ biweekly|tumbling\ ticket\ benefits\ biweekly|tumbling\ ticket\ benefit\ every\ two\ weeks|tumbling\ ticket\ benefits\ every\ two\ weeks|tumbling\ ticket\ benefit\ every\ two\ months|tumbling\ ticket\ benefits\ every\ two\ months|tumbling\ ticket\ benefit\~|tumbling\ ticket\ benefits\~|tumbling\ ticket\ benefit\*|tumbling\ ticket\ benefits\*|tumbling\ ticket\ benefit\ for\ landlords|tumbling\ ticket\ benefits\ for\ landlords|tumbling\ ticket\ benefit\ for\ landladies|tumbling\ ticket\ benefits\ for\ landladies|tumbling\ ticket\ benefit\ for\ tenants|tumbling\ ticket\ benefits\ for\ tenants|tumbling\ ticket\ benefit\ for\ renters|tumbling\ ticket\ benefits\ for\ renters|tumbling\ ticket\ benefit\ for\ homeowners|tumbling\ ticket\ benefits\ for\ homeowners|tumbling\ ticket\ benefit\ for\ residents|tumbling\ ticket\ benefits\ for\ residents|tumbling\ ticket\ benefit\ for\ occupants|tumbling\ ticket\ benefits\ for\ occupants|tumbling\ ticket\ benefit\ for\ dwellers|tumbling\ ticket\ benefits\ for\ dwellers|tumbling\ ticket\ benefit\ for\ lodgers|tumbling\ ticket\ benefits\ for\ lodgers|tumbling\ ticket\ benefit\ for\ boarders|tumbling\ ticket\ benefits\ for\ boarders|tumbling\ ticket\ benefit\ arena|tumbling\ ticket\ benefits\ arena|tumbling\ ticket\ benefit\ stadium|tumbling\ ticket\ benefits\ stadium|tumbling\ ticket\ benefit\ venue|tumbling\ ticket\ benefits\ venue|tumbling\ ticket\ benefit\ campus|tumbling\ ticket\ benefits\ campus|tumbling\ ticket\ benefit\ facility|tumbling\ ticket\ benefits\ facility|tumbling\ ticket\ benefit\ complex|tumbling\ ticket\ benefits\ complex|tumbling\ ticket\ benefit\ pavilion|tumbling\ ticket\ benefits\ pavilion|tumbling\ ticket\ benefit\ terrace|tumbling\ ticket\ benefits\ terrace|tumbling\ ticket\ benefit\ balcony|tumbling\ ticket\ benefits\ balcony|tumbling\ ticket\ benefit\ deck|tumbling\ ticket\ benefits\ deck|tumbling\ ticket\ benefit\ patio|tumbling\ ticket\ benefits\ patio|tumbling\ ticket\ benefit\ \$4500|tumbling\ ticket\ benefits\ \$4500|tumbling\ ticket\ benefit\ worth\ \$4500|tumbling\ ticket\ benefits\ worth\ \$4500|tumbling\ ticket\ benefit\ up\ to\ \$4500|tumbling\ ticket\ benefits\ up\ to\ \$4500|tumbling\ ticket\ benefit\ \$825|tumbling\ ticket\ benefits\ \$825|tumbling\ ticket\ benefit\ \$875|tumbling\ ticket\ benefits\ \$875|tumbling\ ticket\ benefit\ each\ quarter|tumbling\ ticket\ benefits\ each\ quarter|tumbling\ ticket\ benefit\ per\ quarter|tumbling\ ticket\ benefits\ per\ quarter|tumbling\ ticket\ benefit\ every\ semester|tumbling\ ticket\ benefits\ every\ semester|tumbling\ ticket\ benefit\ each\ semester|tumbling\ ticket\ benefits\ each\ semester|tumbling\ ticket\ benefit\ per\ semester|tumbling\ ticket\ benefits\ per\ semester|tumbling\ ticket\ benefit\ every\ trimester|tumbling\ ticket\ benefits\ every\ trimester|tumbling\ ticket\ benefit\^|tumbling\ ticket\ benefits\^|tumbling\ ticket\ benefit\#|tumbling\ ticket\ benefits\#|tumbling\ ticket\ benefit@|tumbling\ ticket\ benefits@|•tumbling\ ticket\ benefit|•tumbling\ ticket\ benefits|\*\ tumbling\ ticket\ benefit|\*\ tumbling\ ticket\ benefits|>\ tumbling\ ticket\ benefit|>\ tumbling\ ticket\ benefits|—\ tumbling\ ticket\ benefit|—\ tumbling\ ticket\ benefits|–\ tumbling\ ticket\ benefit|–\ tumbling\ ticket\ benefits|enjoy\ tumbling\ ticket\ benefit|enjoy\ tumbling\ ticket\ benefits|enjoy\ tumbling\ ticket\ benefit\ program|enjoy\ tumbling\ ticket\ benefits\ program|get\ tumbling\ ticket\ benefit|get\ tumbling\ ticket\ benefits|get\ tumbling\ ticket\ benefit\ program|get\ tumbling\ ticket\ benefits\ program|receive\ tumbling\ ticket\ benefit|receive\ tumbling\ ticket\ benefits|receive\ tumbling\ ticket\ benefit\ program|receive\ tumbling\ ticket\ benefits\ program|offering\ tumbling\ ticket\ benefit|offering\ tumbling\ ticket\ benefits|offering\ tumbling\ ticket\ benefit\ program|offering\ tumbling\ ticket\ benefits\ program|providing\ tumbling\ ticket\ benefit|providing\ tumbling\ ticket\ benefits|providing\ tumbling\ ticket\ benefit\ program|providing\ tumbling\ ticket\ benefits\ program|featuring\ tumbling\ ticket\ benefit|featuring\ tumbling\ ticket\ benefits|featuring\ tumbling\ ticket\ benefit\ program|featuring\ tumbling\ ticket\ benefits\ program|tumbling\ ticket\ benefit\ \&\ rewards|tumbling\ ticket\ benefits\ \&\ rewards|tumbling\ ticket\ benefit\ \+\ rewards|tumbling\ ticket\ benefits\ \+\ rewards|tumbling\ ticket\ benefit\ \&\ savings|tumbling\ ticket\ benefits\ \&\ savings|tumbling\ ticket\ benefit\ \+\ savings|tumbling\ ticket\ benefits\ \+\ savings|tumbling\ ticket\ benefit\ \&\ discounts|tumbling\ ticket\ benefits\ \&\ discounts|tumbling\ ticket\ benefit\ \+\ discounts|tumbling\ ticket\ benefits\ \+\ discounts|‹tumbling\ ticket\ benefit›|‹tumbling\ ticket\ benefits›|„tumbling\ ticket\ benefit“|„tumbling\ ticket\ benefits“|〈tumbling\ ticket\ benefit〉|〈tumbling\ ticket\ benefits〉|​tumbling\ ticket\ benefit|​tumbling\ ticket\ benefits|tumbling\ ticket\ benefit​|tumbling\ ticket\ benefits​|⁠tumbling\ ticket\ benefit|⁠tumbling\ ticket\ benefits|tumbling\ ticket\ benefit⁠|tumbling\ ticket\ benefits⁠|﻿tumbling\ ticket\ benefit|﻿tumbling\ ticket\ benefits|tumbling\ ticket\ benefit﻿|tumbling\ ticket\ benefits﻿|great\ tumbling\ ticket\ benefit|great\ tumbling\ ticket\ benefits|great\ tumbling\ ticket\ benefit\ program|discounted\ tumbling\ ticket\ benefit|discounted\ tumbling\ ticket\ benefits|discounted\ tumbling\ ticket\ benefit\ program|employer\-paid\ tumbling\ ticket\ benefit|employer\-paid\ tumbling\ ticket\ benefits|employer\-paid\ tumbling\ ticket\ benefit\ program|company\-paid\ tumbling\ ticket\ benefit|company\-paid\ tumbling\ ticket\ benefits|company\-paid\ tumbling\ ticket\ benefit\ program|exclusive\ tumbling\ ticket\ benefit|exclusive\ tumbling\ ticket\ benefits|exclusive\ tumbling\ ticket\ benefit\ program|premium\ tumbling\ ticket\ benefit|premium\ tumbling\ ticket\ benefits|premium\ tumbling\ ticket\ benefit\ program|tumbling\ ticket\ benefit\ after\ probation|tumbling\ ticket\ benefits\ after\ probation|tumbling\ ticket\ benefit\ for\ part\-time\ employees|tumbling\ ticket\ benefits\ for\ part\-time\ employees|tumbling\ ticket\ benefit\ for\ full\-time\ employees|tumbling\ ticket\ benefits\ for\ full\-time\ employees|tumbling\ ticket\ benefit\?\?|tumbling\ ticket\ benefits\?\?|tumbling\ ticket\ benefits!\?|tumbling\ ticket\ benefit\ for\ customers|tumbling\ ticket\ benefits\ for\ customers|tumbling\ ticket\ benefit\ for\ clients|tumbling\ ticket\ benefits\ for\ clients|tumbling\ ticket\ benefits\ for\ members|tumbling\ ticket\ benefit\ for\ subscribers|tumbling\ ticket\ benefits\ for\ subscribers|tumbling\ ticket\ benefit\ for\ patrons|tumbling\ ticket\ benefits\ for\ patrons|tumbling\ ticket\ benefit\ for\ shoppers|tumbling\ ticket\ benefits\ for\ shoppers|tumbling\ ticket\ benefit\ for\ buyers|tumbling\ ticket\ benefits\ for\ buyers|tumbling\ ticket\ benefit\ for\ users|tumbling\ ticket\ benefits\ for\ users|tumbling\ ticket\ benefit\ studio|tumbling\ ticket\ benefits\ studio|tumbling\ ticket\ benefit\ gymnasium|tumbling\ ticket\ benefits\ gymnasium|tumbling\ ticket\ benefit\ courtyard|tumbling\ ticket\ benefits\ courtyard|tumbling\ ticket\ benefit\ garden|tumbling\ ticket\ benefits\ garden|tumbling\ ticket\ benefit\ rooftop|tumbling\ ticket\ benefits\ rooftop|tumbling\ ticket\ benefit\ clubhouse|tumbling\ ticket\ benefits\ clubhouse|tumbling\ ticket\ benefit\ lodge|tumbling\ ticket\ benefits\ lodge|tumbling\ ticket\ benefit\ resort|tumbling\ ticket\ benefits\ resort|tumbling\ ticket\ benefit\ \$5000|tumbling\ ticket\ benefits\ \$5000|tumbling\ ticket\ benefit\ worth\ \$5000|tumbling\ ticket\ benefits\ worth\ \$5000|tumbling\ ticket\ benefit\ up\ to\ \$5000|tumbling\ ticket\ benefits\ up\ to\ \$5000|tumbling\ ticket\ benefit\ \$925|tumbling\ ticket\ benefits\ \$925|tumbling\ ticket\ benefit\ \$975|tumbling\ ticket\ benefits\ \$975|tumbling\ ticket\ benefit\ per\ annum|tumbling\ ticket\ benefits\ per\ annum|tumbling\ ticket\ benefit\ each\ trimester|tumbling\ ticket\ benefits\ each\ trimester|tumbling\ ticket\ benefit\ per\ trimester|tumbling\ ticket\ benefits\ per\ trimester|tumbling\ ticket\ benefit\ every\ academic\ year|tumbling\ ticket\ benefits\ every\ academic\ year|tumbling\ ticket\ benefit\ each\ academic\ year|tumbling\ ticket\ benefits\ each\ academic\ year|claim\ tumbling\ ticket\ benefit|claim\ tumbling\ ticket\ benefits|redeem\ tumbling\ ticket\ benefit|redeem\ tumbling\ ticket\ benefits|unlock\ tumbling\ ticket\ benefit|unlock\ tumbling\ ticket\ benefits|access\ tumbling\ ticket\ benefit|access\ tumbling\ ticket\ benefits|explore\ tumbling\ ticket\ benefit|explore\ tumbling\ ticket\ benefits|discover\ tumbling\ ticket\ benefit|discover\ tumbling\ ticket\ benefits|tumbling\ ticket\ benefit\ \&\ bonuses|tumbling\ ticket\ benefits\ \&\ bonuses|tumbling\ ticket\ benefit\ \+\ bonuses|tumbling\ ticket\ benefits\ \+\ bonuses|tumbling\ ticket\ benefit\ \&\ offers|tumbling\ ticket\ benefits\ \&\ offers|tumbling\ ticket\ benefit\ \+\ offers|tumbling\ ticket\ benefits\ \+\ offers|tumbling\ ticket\ benefit\ \&\ deals|tumbling\ ticket\ benefits\ \&\ deals|tumbling\ ticket\ benefit\ \+\ deals|tumbling\ ticket\ benefits\ \+\ deals|《tumbling\ ticket\ benefit》|《tumbling\ ticket\ benefits》|「tumbling\ ticket\ benefit」|「tumbling\ ticket\ benefits」|【tumbling\ ticket\ benefit】|【tumbling\ ticket\ benefits】|tumbling\ ticket\ benefit%|tumbling\ ticket\ benefits%|amazing\ tumbling\ ticket\ benefit|amazing\ tumbling\ ticket\ benefits|amazing\ tumbling\ ticket\ benefit\ program|wonderful\ tumbling\ ticket\ benefit|wonderful\ tumbling\ ticket\ benefits|wonderful\ tumbling\ ticket\ benefit\ program|outstanding\ tumbling\ ticket\ benefit|outstanding\ tumbling\ ticket\ benefits|outstanding\ tumbling\ ticket\ benefit\ program|exceptional\ tumbling\ ticket\ benefit|exceptional\ tumbling\ ticket\ benefits|exceptional\ tumbling\ ticket\ benefit\ program|special\ tumbling\ ticket\ benefit|special\ tumbling\ ticket\ benefits|special\ tumbling\ ticket\ benefit\ program|unique\ tumbling\ ticket\ benefit|unique\ tumbling\ ticket\ benefits|unique\ tumbling\ ticket\ benefit\ program|\$200\ tumbling\ ticket\ benefit|\$200\ tumbling\ ticket\ benefits|\$500\ tumbling\ ticket\ benefit|\$500\ tumbling\ ticket\ benefits|tumbling\ ticket\ benefit\ up\ to\ \$500|tumbling\ ticket\ benefits\ up\ to\ \$500|tumbling\ ticket\ benefit\ on\ fridays|tumbling\ ticket\ benefits\ on\ fridays|tumbling\ ticket\ benefit\ on\ weekends|tumbling\ ticket\ benefits\ on\ weekends|tumbling\ ticket\ benefit\ every\ friday|tumbling\ ticket\ benefit\ each\ friday|tumbling\ ticket\ benefit\ for\ athletes|tumbling\ ticket\ benefits\ for\ athletes|tumbling\ ticket\ benefit\ for\ players|tumbling\ ticket\ benefits\ for\ players|tumbling\ ticket\ benefit\ for\ coaches|tumbling\ ticket\ benefits\ for\ coaches|tumbling\ ticket\ benefit\ for\ referees|tumbling\ ticket\ benefits\ for\ referees|tumbling\ ticket\ benefit\ for\ spectators|tumbling\ ticket\ benefits\ for\ spectators|tumbling\ ticket\ benefit\ for\ fans|tumbling\ ticket\ benefits\ for\ fans|tumbling\ ticket\ benefit\ for\ supporters|tumbling\ ticket\ benefits\ for\ supporters|tumbling\ ticket\ benefit\ field|tumbling\ ticket\ benefits\ field|tumbling\ ticket\ benefit\ court|tumbling\ ticket\ benefits\ court|tumbling\ ticket\ benefit\ pitch|tumbling\ ticket\ benefits\ pitch|tumbling\ ticket\ benefit\ rink|tumbling\ ticket\ benefits\ rink|tumbling\ ticket\ benefit\ pool|tumbling\ ticket\ benefits\ pool|tumbling\ ticket\ benefit\ track|tumbling\ ticket\ benefits\ track|tumbling\ ticket\ benefit\ trail|tumbling\ ticket\ benefits\ trail|tumbling\ ticket\ benefit\ beach|tumbling\ ticket\ benefits\ beach|tumbling\ ticket\ benefit\ \$5500|tumbling\ ticket\ benefits\ \$5500|tumbling\ ticket\ benefit\ worth\ \$5500|tumbling\ ticket\ benefits\ worth\ \$5500|tumbling\ ticket\ benefit\ up\ to\ \$5500|tumbling\ ticket\ benefits\ up\ to\ \$5500|tumbling\ ticket\ benefit\ \$1025|tumbling\ ticket\ benefits\ \$1025|tumbling\ ticket\ benefit\ \$1075|tumbling\ ticket\ benefits\ \$1075|tumbling\ ticket\ benefit\ each\ season|tumbling\ ticket\ benefits\ each\ season|tumbling\ ticket\ benefit\ per\ season|tumbling\ ticket\ benefits\ per\ season|tumbling\ ticket\ benefit\ every\ term|tumbling\ ticket\ benefits\ every\ term|tumbling\ ticket\ benefit\ each\ term|tumbling\ ticket\ benefits\ each\ term|tumbling\ ticket\ benefit\ per\ term|tumbling\ ticket\ benefits\ per\ term|join\ tumbling\ ticket\ benefit|join\ tumbling\ ticket\ benefits|try\ tumbling\ ticket\ benefit|try\ tumbling\ ticket\ benefits|book\ tumbling\ ticket\ benefit|book\ tumbling\ ticket\ benefits|reserve\ tumbling\ ticket\ benefit|reserve\ tumbling\ ticket\ benefits|schedule\ tumbling\ ticket\ benefit|schedule\ tumbling\ ticket\ benefits|attend\ tumbling\ ticket\ benefit|attend\ tumbling\ ticket\ benefits|tumbling\ ticket\ benefit\ \&\ prizes|tumbling\ ticket\ benefits\ \&\ prizes|tumbling\ ticket\ benefit\ \+\ prizes|tumbling\ ticket\ benefits\ \+\ prizes|tumbling\ ticket\ benefit\ \&\ gifts|tumbling\ ticket\ benefits\ \&\ gifts|tumbling\ ticket\ benefit\ \+\ gifts|tumbling\ ticket\ benefits\ \+\ gifts|tumbling\ ticket\ benefit\ \&\ treats|tumbling\ ticket\ benefits\ \&\ treats|tumbling\ ticket\ benefit\ \+\ treats|tumbling\ ticket\ benefits\ \+\ treats|〔tumbling\ ticket\ benefit〕|〔tumbling\ ticket\ benefits〕|『tumbling\ ticket\ benefit』|『tumbling\ ticket\ benefits』|tumbling\ ticket\ benefit_|tumbling\ ticket\ benefits_|tumbling\ ticket\ benefit>|tumbling\ ticket\ benefits>|our\ weekly\ tumbling\ ticket\ benefit|our\ weekly\ tumbling\ ticket\ benefits|our\ monthly\ tumbling\ ticket\ benefit|our\ monthly\ tumbling\ ticket\ benefits|tumbling\ ticket\ benefits\ of\ \$75|weekly\ tumbling\ ticket\ benefits\ package|tumbling\ ticket\ benefit\ for\ casual\ staff|tumbling\ ticket\ benefits\ for\ casual\ staff|tumbling\ ticket\ benefit\ for\ agency\ staff|tumbling\ ticket\ benefits\ for\ agency\ staff|tumbling\ ticket\ benefit\ for\ associates|tumbling\ ticket\ benefits\ for\ associates|tumbling\ ticket\ benefit\ for\ consultants|tumbling\ ticket\ benefits\ for\ consultants|tumbling\ ticket\ benefit\ for\ bar\ staff|tumbling\ ticket\ benefits\ for\ bar\ staff|tumbling\ ticket\ benefit\ for\ leadership|tumbling\ ticket\ benefits\ for\ leadership|tumbling\ ticket\ benefit\ for\ supervisors|tumbling\ ticket\ benefits\ for\ supervisors|tumbling\ ticket\ benefit\ of\ 200\ dollars|tumbling\ ticket\ benefits\ of\ 200\ dollars|tumbling\ ticket\ benefit\ for\ employees\ only|tumbling\ ticket\ benefits\ for\ employees\ only|tumbling\ ticket\ benefit\ up\ to\ \$50|tumbling\ ticket\ benefits\ up\ to\ \$50|tumbling\ ticket\ benefit\ \$50|tumbling\ ticket\ benefits\ \$50|tumbling\ ticket\ benefit\ \-\ free|tumbling\ ticket\ benefits\ \-\ free|tumbling\ ticket\ benefit\ starting\ now|tumbling\ ticket\ benefits\ starting\ now|unlimited\ tumbling\ ticket\ benefit|unlimited\ tumbling\ ticket\ benefits|unlimited\ tumbling\ ticket\ benefit\ program|full\ tumbling\ ticket\ benefit|full\ tumbling\ ticket\ benefits|full\ tumbling\ ticket\ benefit\ program|comprehensive\ tumbling\ ticket\ benefit|comprehensive\ tumbling\ ticket\ benefits|comprehensive\ tumbling\ ticket\ benefit\ program|onsite\ tumbling\ ticket\ benefit|onsite\ tumbling\ ticket\ benefits|onsite\ tumbling\ ticket\ benefit\ program|on\-site\ tumbling\ ticket\ benefit|on\-site\ tumbling\ ticket\ benefits|on\-site\ tumbling\ ticket\ benefit\ program|tumbling\ ticket\ benefit\ programme|tumbling\ ticket\ benefits\ programme|tumbling\ ticket\ benefit\ programmes|tumbling\ ticket\ benefit\ \(annual\)|tumbling\ ticket\ benefits\ \(annual\)|tumbling\ ticket\ benefit\ covered|tumbling\ ticket\ benefits\ covered|tumbling\ ticket\ benefit\ upon\ joining|tumbling\ ticket\ benefits\ upon\ joining|tumbling\ ticket\ benefit\ on\ joining|tumbling\ ticket\ benefit\ when\ you\ join|tumbling\ ticket\ benefit\ program:|tumbling\ ticket\ benefit\ program\?|tumbling\ ticket\ benefits\ program:|\*\*tumbling\ ticket\ benefit\ program\*\*|\*tumbling\ ticket\ benefit\ program\*|tumbling\ ticket\ benefit\ deals|tumbling\ ticket\ benefit\ offers|tumbling\ ticket\ benefits\ deals|tumbling\ ticket\ benefits\ offers|tumbling\ ticket\ benefit\ included\?|tumbling\ ticket\ benefits\ included\?|tumbling\ ticket\ benefit\ guaranteed|tumbling\ ticket\ benefits\ guaranteed|tumbling\ ticket\ benefit\ on\ us|tumbling\ ticket\ benefits\ on\ us|tumbling\ ticket\ benefit\ too|tumbling\ ticket\ benefits\ too|tumbling\ ticket\ benefit\ in\ pay|tumbling\ ticket\ benefits\ in\ pay|tumbling\ ticket\ benefit\ \(level\ 2\)|tumbling\ ticket\ benefits\ \(level\ 2\)|tumbling\ ticket\ benefit\ level\ 2|tumbling\ ticket\ benefits\ level\ 2|tumbling\ ticket\ benefit\ \(level\ 3\)|tumbling\ ticket\ benefit\ level\ 3|tumbling\ ticket\ benefit\ \(optional\)|tumbling\ ticket\ benefits\ \(optional\)|tumbling\ ticket\ benefit\ \(voluntary\)|tumbling\ ticket\ benefits\ \(voluntary\)|tumbling\ ticket\ benefit\ \(elective\)|tumbling\ ticket\ benefits\ \(elective\)|tumbling\ ticket\ benefit\ \(extra\)|tumbling\ ticket\ benefits\ \(extra\)|tumbling\ ticket\ benefit\ \(bonus\)|tumbling\ ticket\ benefits\ \(bonus\)|tumbling\ ticket\ benefit\ \(additional\)|tumbling\ ticket\ benefits\ \(additional\)|tumbling\ ticket\ benefit\ \(available\)|tumbling\ ticket\ benefits\ \(available\)|tumbling\ ticket\ benefit\ \(offered\)|tumbling\ ticket\ benefits\ \(offered\)|tumbling\ ticket\ benefit\ \(provided\)|tumbling\ ticket\ benefits\ \(provided\)|tumbling\ ticket\ benefit\ \(complimentary\)|tumbling\ ticket\ benefits\ \(complimentary\)|tumbling\ ticket\ benefit\ \(free\ of\ charge\)|tumbling\ ticket\ benefits\ \(free\ of\ charge\)|tumbling\ ticket\ benefit\ \(at\ no\ cost\)|tumbling\ ticket\ benefits\ \(at\ no\ cost\)|tumbling\ ticket\ benefit\ \(where\ applicable\)|tumbling\ ticket\ benefits\ \(where\ applicable\)|tumbling\ ticket\ benefit\ \(subject\ to\ availability\)|tumbling\ ticket\ benefits\ \(subject\ to\ availability\)|tumbling\ ticket\ benefit\ \(terms\ apply\)|tumbling\ ticket\ benefits\ \(terms\ apply\)|tumbling\ ticket\ benefit\ optional|tumbling\ ticket\ benefits\ optional|optional\ tumbling\ ticket\ benefit|optional\ tumbling\ ticket\ benefits|tumbling\ ticket\ optional\ benefit|tumbling\ ticket\ optional\ benefits|tumbling\ ticket\ benefit\ as\ an\ extra|tumbling\ ticket\ benefits\ as\ an\ extra|tumbling\ ticket\ benefit\ as\ a\ bonus|tumbling\ ticket\ benefits\ as\ a\ bonus|tumbling\ ticket\ benefit\ where\ applicable|tumbling\ ticket\ benefits\ where\ applicable|tumbling\ ticket\ benefit\ subject\ to\ availability|tumbling\ ticket\ benefits\ subject\ to\ availability|tumbling\ ticket\ benefit\ terms\ apply|tumbling\ ticket\ benefits\ terms\ apply|tumbling\ ticket\ benefit\ at\ no\ extra\ cost|tumbling\ ticket\ benefits\ at\ no\ extra\ cost|tumbling\ ticket\ benefit\ free\ of\ charge|tumbling\ ticket\ benefits\ free\ of\ charge|tumbling\ ticket\ benefit\ at\ no\ charge|tumbling\ ticket\ benefits\ at\ no\ charge|tumbling\ ticket\ benefit\ as\ part\ of\ compensation|tumbling\ ticket\ benefits\ as\ part\ of\ compensation|tumbling\ ticket\ benefit\ available\ now|tumbling\ ticket\ benefits\ available\ now|tumbling\ ticket\ benefit\ to\ employees|tumbling\ ticket\ benefits\ to\ employees|tumbling\ ticket\ benefit\ offering|tumbling\ ticket\ benefits\ offering|tumbling\ ticket\ benefit\ as\ well|tumbling\ ticket\ benefits\ as\ well|tumbling\ ticket\ benefit\ daily|tumbling\ ticket\ benefits\ daily|tumbling\ ticket\ benefit\ at\ work|tumbling\ ticket\ benefits\ at\ work|tumbling\ ticket\ benefit\ on\ site|tumbling\ ticket\ benefits\ on\ site|tumbling\ ticket\ benefit\ program\ at\ work|tumbling\ ticket\ benefit\ program\ on\ site|tumbling\ ticket\ benefit—included|tumbling\ ticket\ benefits—included|tumbling\ ticket\ benefit\ \&\ program|tumbling\ ticket\ benefits\ \&\ program|tumbling\ ticket\ benefit\ \(no\ cost\)|tumbling\ ticket\ benefits\ \(no\ cost\)|tumbling\ ticket\ benefit\ for\ the\ season|tumbling\ ticket\ benefits\ for\ the\ season|tumbling\ ticket\ benefit\ annual|tumbling\ ticket\ benefits\ annual|eligible\ for\ tumbling\ ticket\ benefit|eligible\ for\ tumbling\ ticket\ benefits|tumbling\ ticket\ benefit\ eligible|tumbling\ ticket\ benefits\ eligible|free\ tumbling\ ticket\ benefit\ \(optional\)|free\ tumbling\ ticket\ benefits\ \(optional\)|tumbling\ ticket\ benefit\ \(perk\)|tumbling\ ticket\ benefits\ \(perk\)|tumbling\ ticket\ benefit\ \(yearly\)|tumbling\ ticket\ benefits\ \(yearly\)|tumbling\ ticket\ benefit\ \(seasonal\)|tumbling\ ticket\ benefits\ \(seasonal\)|tumbling\ ticket\ benefit\ \(unlimited\)|tumbling\ ticket\ benefits\ \(unlimited\)|tumbling\ ticket\ benefit\ \(for\ all\)|tumbling\ ticket\ benefits\ \(for\ all\)|tumbling\ ticket\ benefit\ \(season\)|tumbling\ ticket\ benefits\ \(season\)|tumbling\ ticket\ benefit\ for\ cousin|tumbling\ ticket\ benefits\ for\ cousin|tumbling\ ticket\ benefit\ for\ son|tumbling\ ticket\ benefits\ for\ son|tumbling\ ticket\ benefit\ for\ daughter|tumbling\ ticket\ benefits\ for\ daughter|tumbling\ ticket\ benefit\ for\ brother|tumbling\ ticket\ benefits\ for\ brother|tumbling\ ticket\ benefit\ for\ sister|tumbling\ ticket\ benefits\ for\ sister|tumbling\ ticket\ benefit\ for\ husband|tumbling\ ticket\ benefits\ for\ husband|tumbling\ ticket\ benefit\ for\ wife|tumbling\ ticket\ benefits\ for\ wife|tumbling\ ticket\ benefit\ for\ niece|tumbling\ ticket\ benefits\ for\ niece|tumbling\ ticket\ benefit\ for\ nephew|tumbling\ ticket\ benefits\ for\ nephew|tumbling\ ticket\ benefit\ for\ uncle|tumbling\ ticket\ benefits\ for\ uncle|tumbling\ ticket\ benefit\ for\ aunt|tumbling\ ticket\ benefits\ for\ aunt|tumbling\ ticket\ benefit\ for\ grandchild|tumbling\ ticket\ benefits\ for\ grandchild|tumbling\ ticket\ benefit\ for\ sibling|tumbling\ ticket\ benefits\ for\ sibling|tumbling\ ticket\ benefit\ for\ parent|tumbling\ ticket\ benefits\ for\ parent|tumbling\ ticket\ benefit\ for\ mother|tumbling\ ticket\ benefits\ for\ mother|tumbling\ ticket\ benefit\ for\ father|tumbling\ ticket\ benefits\ for\ father|tumbling\ ticket\ benefit\ for\ child|tumbling\ ticket\ benefits\ for\ child|tumbling\ ticket\ benefit\ for\ spouse|tumbling\ ticket\ benefits\ for\ spouse|tumbling\ ticket\ benefit\ for\ partner|tumbling\ ticket\ benefits\ for\ partner|tumbling\ ticket\ benefit\ for\ dependent|tumbling\ ticket\ benefits\ for\ dependent|tumbling\ ticket\ benefit\ for\ retiree|tumbling\ ticket\ benefits\ for\ retiree|tumbling\ ticket\ benefit\ for\ veteran|tumbling\ ticket\ benefits\ for\ veteran|tumbling\ ticket\ benefit\ for\ senior|tumbling\ ticket\ benefits\ for\ senior|tumbling\ ticket\ benefit\ for\ grandparent|tumbling\ ticket\ benefits\ for\ grandparent|tumbling\ ticket\ benefit\ for\ toddler|tumbling\ ticket\ benefits\ for\ toddler|tumbling\ ticket\ benefit\ for\ infant|tumbling\ ticket\ benefits\ for\ infant|tumbling\ ticket\ benefit\ for\ baby|tumbling\ ticket\ benefits\ for\ baby|tumbling\ ticket\ benefit\ for\ teen|tumbling\ ticket\ benefits\ for\ teen|tumbling\ ticket\ benefit\ for\ teenager|tumbling\ ticket\ benefits\ for\ teenager|tumbling\ ticket\ benefit\ for\ adult|tumbling\ ticket\ benefits\ for\ adult|tumbling\ ticket\ benefit\ for\ woman|tumbling\ ticket\ benefits\ for\ woman|tumbling\ ticket\ benefit\ for\ man|tumbling\ ticket\ benefits\ for\ man|tumbling\ ticket\ benefit\ for\ girl|tumbling\ ticket\ benefits\ for\ girl|tumbling\ ticket\ benefit\ for\ boy|tumbling\ ticket\ benefits\ for\ boy|tumbling\ ticket\ benefit\ for\ your\ family|tumbling\ ticket\ benefits\ for\ your\ family|tumbling\ ticket\ benefit\ for\ family|tumbling\ ticket\ benefits\ for\ family|tumbling\ ticket\ benefit\ for\ your\ friends|tumbling\ ticket\ benefits\ for\ your\ friends|tumbling\ ticket\ benefit\ program\ included|tumbling\ ticket\ benefits\ program\ included|tumbling\ ticket\ benefit\ package\ included|tumbling\ ticket\ benefits\ package\ included|tumbling\ ticket\ benefit\ plan\ included|tumbling\ ticket\ benefits\ plan\ included|tumbling\ ticket\ benefit\ for\ coworkers|tumbling\ ticket\ benefits\ for\ coworkers|tumbling\ ticket\ benefit\ for\ co\-workers|tumbling\ ticket\ benefits\ for\ co\-workers|tumbling\ ticket\ benefit\ for\ coworker|tumbling\ ticket\ benefits\ for\ coworker|tumbling\ ticket\ benefit\ tomorrow|tumbling\ ticket\ benefits\ tomorrow|tumbling\ ticket\ benefit\ forever|tumbling\ ticket\ benefits\ forever|tumbling\ ticket\ benefit\ plus|tumbling\ ticket\ benefits\ plus|tumbling\ ticket\ benefit\ tonight|tumbling\ ticket\ benefits\ tonight|tumbling\ ticket\ benefit\ always|tumbling\ ticket\ benefits\ always|tumbling\ ticket\ benefit\ gym|tumbling\ ticket\ benefits\ gym|tumbling\ ticket\ benefit\ \(gym\)|tumbling\ ticket\ benefits\ \(gym\)|tumbling\ ticket\ benefit\ for\ friend|tumbling\ ticket\ benefits\ for\ friend|tumbling\ ticket\ benefit\ for\ friends|tumbling\ ticket\ benefits\ for\ friends|tumbling\ ticket\ benefit\ for\ grandma|tumbling\ ticket\ benefits\ for\ grandma|tumbling\ ticket\ benefit\ for\ grandpa|tumbling\ ticket\ benefits\ for\ grandpa|tumbling\ ticket\ benefit\ for\ roommate|tumbling\ ticket\ benefits\ for\ roommate|tumbling\ ticket\ benefit\ for\ boyfriend|tumbling\ ticket\ benefits\ for\ boyfriend|tumbling\ ticket\ benefit\ for\ girlfriend|tumbling\ ticket\ benefits\ for\ girlfriend|tumbling\ ticket\ benefit\ of\ \$650|tumbling\ ticket\ benefits\ of\ \$650|tumbling\ ticket\ benefit\ worth\ \$650|tumbling\ ticket\ benefits\ worth\ \$650|tumbling\ ticket\ benefit\ up\ to\ \$650|tumbling\ ticket\ benefits\ up\ to\ \$650|tumbling\ ticket\ benefit\ \$650|tumbling\ ticket\ benefits\ \$650|tumbling\ ticket\ benefit\ of\ \$750|tumbling\ ticket\ benefits\ of\ \$750|tumbling\ ticket\ benefit\ worth\ \$750|tumbling\ ticket\ benefits\ worth\ \$750|tumbling\ ticket\ benefit\ up\ to\ \$750|tumbling\ ticket\ benefits\ up\ to\ \$750|tumbling\ ticket\ benefit\ \$750|tumbling\ ticket\ benefits\ \$750|tumbling\ ticket\ benefit\ of\ \$850|tumbling\ ticket\ benefits\ of\ \$850|tumbling\ ticket\ benefit\ worth\ \$850|tumbling\ ticket\ benefits\ worth\ \$850|tumbling\ ticket\ benefit\ up\ to\ \$850|tumbling\ ticket\ benefits\ up\ to\ \$850|tumbling\ ticket\ benefit\ \$850|tumbling\ ticket\ benefits\ \$850|tumbling\ ticket\ benefit\ \(pool\)|tumbling\ ticket\ benefits\ \(pool\)|tumbling\ ticket\ benefit\ \(court\)|tumbling\ ticket\ benefits\ \(court\)|tumbling\ ticket\ benefit\ \(field\)|tumbling\ ticket\ benefits\ \(field\)|tumbling\ ticket\ benefit\ \(track\)|tumbling\ ticket\ benefits\ \(track\)|tumbling\ ticket\ benefit\ \(rink\)|tumbling\ ticket\ benefits\ \(rink\)|tumbling\ ticket\ benefit\ \(studio\)|tumbling\ ticket\ benefits\ \(studio\)|tumbling\ ticket\ benefit"|tumbling\ ticket\ benefits"|tumbling\ ticket\ benefit'|tumbling\ ticket\ benefits'|tumbling\ ticket\ benefit\]|tumbling\ ticket\ benefits\]|tumbling\ ticket\ benefit\}|tumbling\ ticket\ benefits\}|tumbling\ ticket\ benefit”|tumbling\ ticket\ benefits”|tumbling\ ticket\ benefit’|tumbling\ ticket\ benefits’|tumbling\ ticket\ benefit»|tumbling\ ticket\ benefits»|employer\ tumbling\ ticket\ benefit|employer\ tumbling\ ticket\ benefits|tumbling\ ticket\ benefit\ paid|tumbling\ ticket\ benefits\ paid|tumbling\ ticket\ benefit\ quarterly|tumbling\ ticket\ benefits\ quarterly|tumbling\ ticket\ benefit\ 2x\ a\ month|tumbling\ ticket\ benefits\ 2x\ a\ month|tumbling\ ticket\ benefit\ 2x\ per\ month|tumbling\ ticket\ benefits\ 2x\ per\ month|tumbling\ ticket\ benefit\ 2x\ monthly|tumbling\ ticket\ benefits\ 2x\ monthly|\-\ tumbling\ ticket\ benefit|\-\ tumbling\ ticket\ benefits|•\ tumbling\ ticket\ benefit|•\ tumbling\ ticket\ benefits|·\ tumbling\ ticket\ benefit|·\ tumbling\ ticket\ benefits|tumbling\ ticket\ benefit\ —|tumbling\ ticket\ benefits\ —|tumbling\ ticket\ benefit\ •|tumbling\ ticket\ benefits\ •|tumbling\ ticket\ benefit\ \(sauna\)|tumbling\ ticket\ benefits\ \(sauna\)|tumbling\ ticket\ benefit\ \(spa\)|tumbling\ ticket\ benefits\ \(spa\)|tumbling\ ticket\ benefit\ sauna|tumbling\ ticket\ benefits\ sauna|tumbling\ ticket\ benefit\ spa|tumbling\ ticket\ benefits\ spa|tumbling\ ticket\ benefit\ for\ pets|tumbling\ ticket\ benefits\ for\ pets|tumbling\ ticket\ benefit\ for\ pet|tumbling\ ticket\ benefits\ for\ pet|tumbling\ ticket\ benefit\ plus\ perks|tumbling\ ticket\ benefits\ plus\ perks|tumbling\ ticket\ benefit\ plus\ benefits|tumbling\ ticket\ benefits\ plus\ benefits|tumbling\ ticket\ benefit\ plus\ extras|tumbling\ ticket\ benefits\ plus\ extras|tumbling\ ticket\ benefit\ plus\ rewards|tumbling\ ticket\ benefits\ plus\ rewards|tumbling\ ticket\ benefit\ plus\ bonuses|tumbling\ ticket\ benefits\ plus\ bonuses|tumbling\ ticket\ benefit\ of\ \$450|tumbling\ ticket\ benefits\ of\ \$450|tumbling\ ticket\ benefit\ worth\ \$450|tumbling\ ticket\ benefits\ worth\ \$450|tumbling\ ticket\ benefit\ up\ to\ \$450|tumbling\ ticket\ benefits\ up\ to\ \$450|tumbling\ ticket\ benefit\ \$450|tumbling\ ticket\ benefits\ \$450|tumbling\ ticket\ benefit\ of\ \$550|tumbling\ ticket\ benefits\ of\ \$550|tumbling\ ticket\ benefit\ worth\ \$550|tumbling\ ticket\ benefits\ worth\ \$550|tumbling\ ticket\ benefit\ up\ to\ \$550|tumbling\ ticket\ benefits\ up\ to\ \$550|tumbling\ ticket\ benefit\ \$550|tumbling\ ticket\ benefits\ \$550|tumbling\ ticket\ benefit\ of\ \$350|tumbling\ ticket\ benefits\ of\ \$350|tumbling\ ticket\ benefit\ worth\ \$350|tumbling\ ticket\ benefits\ worth\ \$350|tumbling\ ticket\ benefit\ up\ to\ \$350|tumbling\ ticket\ benefits\ up\ to\ \$350|tumbling\ ticket\ benefit\ \$350|tumbling\ ticket\ benefits\ \$350|\$350\ tumbling\ ticket\ benefit|\$350\ tumbling\ ticket\ benefits|up\ to\ \$350\ tumbling\ ticket\ benefit|up\ to\ \$350\ tumbling\ ticket\ benefits|tumbling\ ticket\ benefit\ of\ \$1050|tumbling\ ticket\ benefits\ of\ \$1050|tumbling\ ticket\ benefit\ worth\ \$1050|tumbling\ ticket\ benefits\ worth\ \$1050|tumbling\ ticket\ benefit\ up\ to\ \$1050|tumbling\ ticket\ benefits\ up\ to\ \$1050|tumbling\ ticket\ benefit\ \$1050|tumbling\ ticket\ benefits\ \$1050|\$1050\ tumbling\ ticket\ benefit|\$1050\ tumbling\ ticket\ benefits|up\ to\ \$1050\ tumbling\ ticket\ benefit|up\ to\ \$1050\ tumbling\ ticket\ benefits|tumbling\ ticket\ benefit\ for\ dogs|tumbling\ ticket\ benefits\ for\ dogs|tumbling\ ticket\ benefit\ for\ cats|tumbling\ ticket\ benefits\ for\ cats|tumbling\ ticket\ benefit\ for\ pet\ owners|tumbling\ ticket\ benefits\ for\ pet\ owners|tumbling\ ticket\ benefit\ \(dogs\)|tumbling\ ticket\ benefits\ \(dogs\)|tumbling\ ticket\ benefit\ \(cats\)|tumbling\ ticket\ benefits\ \(cats\)|tumbling\ ticket\ benefit\ 3x\ a\ month|tumbling\ ticket\ benefits\ 3x\ a\ month|tumbling\ ticket\ benefit\ 3x\ per\ month|tumbling\ ticket\ benefits\ 3x\ per\ month|tumbling\ ticket\ benefit\ 3x\ monthly|tumbling\ ticket\ benefits\ 3x\ monthly|tumbling\ ticket\ benefit\ twice\ per\ month|tumbling\ ticket\ benefits\ twice\ per\ month|tumbling\ ticket\ benefit\ once\ per\ month|tumbling\ ticket\ benefits\ once\ per\ month|tumbling\ ticket\ benefit\ for\ teams|tumbling\ ticket\ benefits\ for\ teams|tumbling\ ticket\ benefit\ for\ the\ teams|tumbling\ ticket\ benefits\ for\ the\ teams|tumbling\ ticket\ benefit\ payment|tumbling\ ticket\ benefits\ payment|tumbling\ ticket\ benefit\ payments|tumbling\ ticket\ benefits\ payments|tumbling\ ticket\ benefit\ contribution|tumbling\ ticket\ benefits\ contribution|tumbling\ ticket\ benefit\ contributions|tumbling\ ticket\ benefits\ contributions|tumbling\ ticket\ benefit\ program\ \$400|tumbling\ ticket\ benefits\ program\ \$400|tumbling\ ticket\ benefit\ package\ \$400|tumbling\ ticket\ benefits\ package\ \$400|tumbling\ ticket\ benefit\ plan\ \$400|tumbling\ ticket\ benefits\ plan\ \$400|tumbling\ ticket\ benefit\ program\ worth\ \$400|tumbling\ ticket\ benefits\ program\ worth\ \$400|tumbling\ ticket\ benefit\ package\ worth\ \$400|tumbling\ ticket\ benefits\ package\ worth\ \$400|free\ tumbling\ ticket\ benefit\ \$400|free\ tumbling\ ticket\ benefits\ \$400|tumbling\ ticket\ benefit\ for\ staff\?|tumbling\ ticket\ benefits\ for\ staff\?|tumbling\ ticket\ benefit\ for\ employees\?|tumbling\ ticket\ benefits\ for\ employees\?|tumbling\ ticket\ benefit\ for\ staff:|tumbling\ ticket\ benefits\ for\ staff:|tumbling\ ticket\ benefit\ for\ employees:|tumbling\ ticket\ benefits\ for\ employees:|tumbling\ ticket\ benefit\ for\ team\?|tumbling\ ticket\ benefits\ for\ team\?|tumbling\ ticket\ benefit\ for\ teams\?|tumbling\ ticket\ benefits\ for\ teams\?|tumbling\ ticket\ benefits\ for\ directors|tumbling\ ticket\ benefits\ on\ joining|the\ tumbling\ ticket\ benefits\ for\ employees|tumbling\ ticket\ benefits\ package\ provided|tumbling\ ticket\ benefits\ for\ gig\ workers|tumbling\ ticket\ benefits\ worth\ \$200|tumbling\ ticket\ benefits\ program\ on\ site|tumbling\ ticket\ benefit\ \$250|tumbling\ ticket\ benefit\ for\ ferrets|tumbling\ ticket\ benefits\ for\ ferrets|tumbling\ ticket\ benefit\ administration|tumbling\ ticket\ benefits\ administration|tumbling\ ticket\ benefit\ provided\ monthly|tumbling\ ticket\ benefits\ provided\ monthly|tumbling\ ticket\ benefits\ for\ nurses|tumbling\ ticket\ benefits\ for\ drivers|tumbling\ ticket\ benefit\ for\ all\ nurses|tumbling\ ticket\ benefits\ for\ all\ nurses|tumbling\ ticket\ benefit\ of\ \$12345|tumbling\ ticket\ benefits\ of\ \$12345|tumbling\ ticket\ benefit\ worth\ \$12345|tumbling\ ticket\ benefits\ worth\ \$12345|tumbling\ ticket\ benefit\ up\ to\ \$12345|tumbling\ ticket\ benefits\ up\ to\ \$12345|tumbling\ ticket\ benefit\ \$12345|tumbling\ ticket\ benefits\ \$12345|\$12345\ tumbling\ ticket\ benefit|\$12345\ tumbling\ ticket\ benefits|up\ to\ \$12345\ tumbling\ ticket\ benefit|up\ to\ \$12345\ tumbling\ ticket\ benefits|a\ tumbling\-ticket\-benefits|a\ tumbling\-ticket\-benefit\ program|a\ tumbling\-ticket\-benefits\ program|a\ tumbling\-ticket\-benefit\ plan|a\ tumbling\-ticket\-benefits\ plan|a\ tumbling\-ticket\-benefit\ package|a\ tumbling\-ticket\-benefits\ package|the\ tumbling\-ticket\-benefit\ program|the\ tumbling\-ticket\-benefits\ program|the\ tumbling\-ticket\-benefit\ plan|the\ tumbling\-ticket\-benefits\ plan|the\ tumbling\-ticket\-benefit\ package|the\ tumbling\-ticket\-benefits\ package|complimentary\ tumbling\ ticket\ benefit\ for\ volunteers|complimentary\ tumbling\ ticket\ benefits\ for\ volunteers|complimentary\ tumbling\ ticket\ benefit\ for\ dependents|complimentary\ tumbling\ ticket\ benefits\ for\ dependents|complimentary\ tumbling\ ticket\ benefit\ for\ staff|complimentary\ tumbling\ ticket\ benefits\ for\ staff|complimentary\ tumbling\ ticket\ benefit\ for\ employees|complimentary\ tumbling\ ticket\ benefits\ for\ employees|complimentary\ tumbling\-ticket\-benefit|complimentary\ tumbling\-ticket\-benefits|yearly\ tumbling\ ticket\ benefit\ for\ volunteers|yearly\ tumbling\ ticket\ benefits\ for\ volunteers|yearly\ tumbling\ ticket\ benefit\ for\ dependents|yearly\ tumbling\ ticket\ benefits\ for\ dependents|yearly\ tumbling\ ticket\ benefit\ for\ staff|yearly\ tumbling\ ticket\ benefits\ for\ staff|yearly\ tumbling\ ticket\ benefit\ for\ employees|yearly\ tumbling\ ticket\ benefits\ for\ employees|yearly\ tumbling\-ticket\-benefit|yearly\ tumbling\-ticket\-benefits|tumbling\ ticket\ benefit\ for\ all\ volunteers|tumbling\ ticket\ benefits\ for\ all\ volunteers|tumbling\ ticket\ benefit\ for\ all\ dependents|tumbling\ ticket\ benefits\ for\ all\ dependents|tumbling\ ticket\ benefit\ program\ for\ volunteers|tumbling\ ticket\ benefits\ program\ for\ volunteers|tumbling\ ticket\ benefit\ program\ for\ dependents|tumbling\ ticket\ benefits\ program\ for\ dependents|tumbling\ ticket\ benefit\ plan\ for\ volunteers|tumbling\ ticket\ benefits\ plan\ for\ volunteers|tumbling\ ticket\ benefit\ plan\ for\ dependents|tumbling\ ticket\ benefits\ plan\ for\ dependents|the\ tumbling\ ticket\-benefit|free\ tumbling\-ticket\-benefit|free\ tumbling\-ticket\-benefits|monthly\ tumbling\-ticket\-benefit|monthly\ tumbling\-ticket\-benefits|our\ tumbling\-ticket\-benefit|our\ tumbling\-ticket\-benefits|your\ tumbling\-ticket\-benefit|your\ tumbling\-ticket\-benefits|with\ tumbling\-ticket\-benefit|with\ tumbling\-ticket\-benefits|includes\ tumbling\-ticket\-benefit|includes\ tumbling\-ticket\-benefits|includes\ a\ tumbling\-ticket\-benefit|includes\ a\ tumbling\-ticket\-benefits|includes\ the\ tumbling\-ticket\-benefit|includes\ the\ tumbling\-ticket\-benefits|with\ a\ tumbling\-ticket\-benefit|with\ a\ tumbling\-ticket\-benefits|with\ the\ tumbling\-ticket\-benefit|with\ the\ tumbling\-ticket\-benefits|free\ tumbling\ ticket\-benefit|free\ tumbling\ ticket\-benefits|monthly\ tumbling\ ticket\-benefit|monthly\ tumbling\ ticket\-benefits|our\ tumbling\ ticket\-benefit|our\ tumbling\ ticket\-benefits|tumbling\-ticket\-benefit\ program|tumbling\-ticket\-benefits\ program|free\ tumbling\-ticket\-benefit\ program|monthly\ tumbling\-ticket\-benefit\ program|tumbling\-ticket\-benefit\ plan|tumbling\-ticket\-benefits\ plan|free\ tumbling\-ticket\-benefit\ plan|monthly\ tumbling\-ticket\-benefit\ plan|tumbling\-ticket\-benefit\ package|tumbling\-ticket\-benefits\ package|free\ tumbling\-ticket\-benefit\ package|monthly\ tumbling\-ticket\-benefit\ package|\(tumbling\-ticket\-benefit\)|\(tumbling\-ticket\-benefits\)|\(tumbling\ ticket\ benefits\)|\(tumbling\-ticket\ benefit\)|\(tumbling\-ticket\ benefits\)|tumbling\-ticket\-benefit\.\.\.|tumbling\-ticket\-benefits\.\.\.)[.!)]?$/.test(x));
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
