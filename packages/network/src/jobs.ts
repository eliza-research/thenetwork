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
  const t = normalizeWorkMode(commandText(body).replace(/[^\S\uFEFF]+/g, " ").trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:frevo\ ticket\ benefit|frevo\ ticket\ benefit\ program|frevo\ ticket\ provided\ benefit|frevo\ ticket\ allowance\ benefit|frevo\ ticket\ stipend\ benefit|frevo\ ticket\ coverage\ benefit|frevo\ ticket\ perk\ benefit\ program|frevo\ ticket\ access\ benefit\ program|frevo\ ticket\ benefit\ provided|employee\ frevo\ ticket\ benefit|frevo\ ticket\ benefit\ program\ provided|frevo\ ticket\ benefits|frevo\ ticket\ benefit\ included|frevo\ ticket\ benefit\ package|includes\ frevo\ ticket\ benefit|free\ frevo\ ticket\ benefit|frevo\ ticket\ benefit\-program|frevo\-ticket\ benefit\-program|frevo\ ticket\ benefit\ plan|frevo\ ticket\ benefit\ offered|frevo\ ticket\ benefits\ program|frevo\ ticket\-benefit|frevo\-ticket\ benefit|frevo\-ticket\-benefit|frevo\ ticket\-benefit\ program|frevo\ ticket\ benefits\ package|employee\ frevo\ ticket\ benefits|frevo\ ticket\ benefits\ included|frevo\-ticket\ benefits|frevo\ ticket\ benefits\ plan|frevo\ ticket\ benefits\ offered|includes\ frevo\ ticket\ benefits|free\ frevo\ ticket\ benefits|a\ frevo\ ticket\ benefit|the\ frevo\ ticket\ benefit|\(frevo\ ticket\ benefit\)|frevo\ ticket\ benefit\?|frevo\ ticket\ benefit:|frevo\ ticket\ benefits\ program\ provided|frevo–ticket\ benefit|a\ frevo\ ticket\ benefits|the\ frevo\ ticket\ benefits|free\ frevo\ ticket\ benefits\ program|includes\ frevo\ ticket\ benefit\ program|free\ frevo\ ticket\ benefit\ program|frevo\ ticket\ benefit\ available|frevo\ ticket\ benefits\ available|employee\ frevo\ ticket\ benefits\ program|our\ frevo\ ticket\ benefit|with\ frevo\ ticket\ benefit|frevo\ ticket–benefit|frevo\ ticket\ benefit\ for\ employees|frevo\ ticket\ benefits\ for\ employees|frevo\ ticket\ benefit\ for\ all\ employees|frevo\ ticket\ benefits\ for\ all\ employees|frevo\ ticket\ benefit\ for\ staff|frevo\ ticket\ benefits\ for\ staff|frevo\ ticket\ benefit\ for\ all\ staff|frevo\ ticket\ benefits\ for\ all\ staff|frevo—ticket\ benefit|frevo\ ticket—benefit|frevo—ticket\ benefits|frevo\ ticket—benefits|frevo–ticket\ benefits|frevo\ ticket–benefits|frevo\ ticket\-benefits|frevo\-ticket\-benefits|frevo\ ticket\-benefits\ program|frevo\-ticket\ benefits\ program|frevo\-ticket\ benefit\ program|frevo\-ticket\ benefit\ plan|frevo\-ticket\ benefits\ plan|frevo\ ticket\ benefit\ programs|frevo\ ticket\ benefits\ programs|frevo\ ticket\ benefits\-program|frevo–ticket\ benefit\ program|frevo—ticket\ benefit\ program|a\ frevo\ ticket\ benefit\ program|the\ frevo\ ticket\ benefit\ program|a\ frevo\ ticket\ benefits\ program|frevo–ticket–benefit|frevo–ticket–benefits|frevo—ticket—benefit|frevo\ ticket\ benefit\ for\ team|frevo\ ticket\ benefits\ for\ team|frevo\ ticket\ benefit\ for\ the\ team|frevo\ ticket\ benefits\ for\ the\ team|including\ frevo\ ticket\ benefit|including\ frevo\ ticket\ benefits|includes\ a\ frevo\ ticket\ benefit|includes\ the\ frevo\ ticket\ benefit|including\ a\ frevo\ ticket\ benefit|including\ the\ frevo\ ticket\ benefit|your\ frevo\ ticket\ benefit|frevo\ ticket\ benefit\ packages|frevo\ ticket\ benefit\ plans|frevo\ ticket\ benefits\ packages|frevo\ ticket\ benefits\ plans|frevo\ ticket\ benefit\ for\ everyone|frevo\ ticket\ benefits\ for\ everyone|frevo\ ticket\ benefit\ for\ members|frevo\ ticket\ benefit\ for\ workers|frevo—ticket—benefits|frevo\ ticket\ benefit\ for\ team\ members|frevo\ ticket\ benefits\ for\ team\ members|frevo\ ticket\ benefit\ for\ colleagues|frevo\ ticket\ benefits\ for\ colleagues|frevo\ ticket\ benefit\ for\ teammates|frevo\ ticket\ benefits\ for\ teammates|frevo\ ticket\ benefits\ for\ workers|frevo\ ticket\ benefit\ for\ all\ workers|frevo\ ticket\ benefit\ for\ personnel|frevo\ ticket\ benefits\ for\ personnel|frevo\ ticket\ benefits\ for\ all\ workers|frevo\ ticket\ benefit\ for\ all\ colleagues|frevo\ ticket\ benefits\ for\ all\ colleagues|frevo\ ticket\ benefit\ for\ all\ teammates|frevo\ ticket\ benefits\ for\ all\ teammates|frevo\ ticket\ benefit\ for\ all\ personnel|frevo\ ticket\ benefits\ for\ all\ personnel|frevo\ ticket\ benefits\ for\ all\ members|frevo\ ticket\ benefit\ for\ all\ members|frevo\ ticket\ benefit\ program\ for\ employees|frevo\ ticket\ benefits\ program\ for\ employees|frevo\ ticket\ benefit\ plan\ for\ staff|frevo\ ticket\ benefits\ plan\ for\ staff|frevo\ ticket\ benefit\ program\ for\ staff|frevo\ ticket\ benefit\ plan\ for\ employees|frevo\ ticket\ benefits\ program\ for\ staff|frevo\ ticket\ benefits\ plan\ for\ employees|frevo\ ticket\ benefit\ for\ our\ staff|frevo\ ticket\ benefits\ for\ our\ staff|frevo\ ticket\ benefit\ for\ our\ team|frevo\ ticket\ benefits\ for\ our\ team|frevo\ ticket\ benefit\ for\ our\ employees|employee\ frevo\ ticket\ benefit\ program|employee\ frevo\ ticket\ benefit\ plan|employees\ frevo\ ticket\ benefit\ program|staff\ frevo\ ticket\ benefit\ program|monthly\ frevo\ ticket\ benefit|monthly\ frevo\ ticket\ benefits|monthly\ frevo\ ticket\ benefit\ program|monthly\ frevo\ ticket\ benefits\ program|monthly\ frevo\ ticket\ benefit\ plan|monthly\ frevo\ ticket\ benefits\ plan|free\ frevo\ ticket\ benefit\ plan|free\ frevo\ ticket\ benefits\ plan|frevo\ ticket\ benefit\ plan\ provided|frevo\ ticket\ benefits\ plan\ provided|frevo\ ticket\ benefit\ package\ provided|our\ frevo\ ticket\ benefits|frevo\-ticket\ benefit\ for\ staff|frevo\-ticket\ benefits\ for\ staff|frevo\-ticket\ benefit\ for\ employees|frevo\-ticket\ benefit\ for\ team|frevo\-ticket\ benefit\ for\ all\ employees|frevo\-ticket\ benefit\ for\ all\ staff|frevo\ ticket\ benefit\ for\ contractors|frevo\ ticket\ benefits\ for\ contractors|frevo\ ticket\ benefit\ scheme|frevo\ ticket\ benefits\ scheme|a\ frevo\-ticket\-benefit|a\ frevo\-ticket\ benefit|a\ frevo\ ticket\-benefit|the\ frevo\-ticket\-benefit|the\ frevo\-ticket\ benefits|the\ frevo\ ticket\-benefits|the\ frevo\-ticket\-benefits|frevo\-ticket\ benefits\ programs|frevo\-ticket\-benefits\ programs|frevo\ ticket\-benefits\ programs|annual\ frevo\ ticket\ benefit|annual\ frevo\ ticket\ benefits|annual\ frevo\ ticket\ benefit\ program|annual\ frevo\ ticket\ benefit\ plan|frevo\ ticket\ benefit\ for\ interns|frevo\ ticket\ benefits\ for\ interns|frevo\ ticket\ benefit\ program\ for\ interns|generous\ frevo\ ticket\ benefit|generous\ frevo\ ticket\ benefits|frevo\ ticket\ benefit\ for\ you|frevo\ ticket\ benefits\ for\ you|with\ a\ frevo\ ticket\ benefit|with\ a\ frevo\ ticket\ benefits|frevo\ ticket\ benefit\ program\ for\ team|frevo\ ticket\ benefits\ program\ for\ team|frevo\ ticket\ benefit\ plan\ for\ team|frevo\ ticket\ benefits\ plan\ for\ team|frevo\ ticket\ benefit\ program\ for\ the\ team|frevo\ ticket\ benefit\ plan\ for\ the\ team|frevo\ ticket\ benefit\ program\ for\ our\ team|frevo\ ticket\ benefit\ plan\ for\ our\ team|frevo\ ticket\ benefit\ package\ for\ team|frevo\ ticket\ benefits\ package\ for\ team|frevo\ ticket\ benefit\ programs\ for\ team|frevo\ ticket\ benefit\ plans\ for\ team|frevo\ ticket\ benefit\ for\ new\ hires|frevo\ ticket\ benefits\ for\ new\ hires|frevo\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ frevo\ ticket\ benefit|quarterly\ frevo\ ticket\ benefits|quarterly\ frevo\ ticket\ benefit\ program|quarterly\ frevo\ ticket\ benefit\ plan|frevo\ tickets\ benefit|frevo\ tickets\ benefits|frevo\ ticket\ benefit\ monthly|frevo\ ticket\ benefits\ monthly|wellness\ frevo\ ticket\ benefit|frevo\ ticket\ benefit\.\.\.|frevo\ ticket\ benefit\ program\ for\ all\ employees|frevo\ ticket\ benefit\ plan\ for\ all\ staff|frevo\ ticket\ benefit\ package\ for\ employees|frevo\ ticket\ benefit\ program\ for\ contractors|frevo\ ticket\ benefit\ scheme\ for\ employees|frevo\ ticket\ benefit\ for\ all\ team\ members|frevo\ ticket\ benefit\ available\ for\ employees|frevo\ ticket\ benefit\ included\ for\ staff|frevo\ ticket\ benefit\ stipend|frevo\ ticket\ benefit\ of\ \$100|frevo\ ticket\ benefits\ program\ for\ all\ employees|frevo\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ frevo\ ticket\ benefit|free\ monthly\ frevo\ ticket\ benefits|monthly\ free\ frevo\ ticket\ benefit|free\ weekly\ frevo\ ticket\ benefit|free\ annual\ frevo\ ticket\ benefit|free\ quarterly\ frevo\ ticket\ benefit|weekly\ frevo\ ticket\ benefit|weekly\ frevo\ ticket\ benefits|daily\ frevo\ ticket\ benefit|daily\ frevo\ ticket\ benefits|generous\ frevo\ ticket\ benefit\ program|generous\ frevo\ ticket\ benefits\ program|generous\ frevo\ ticket\ benefit\ plan|generous\ frevo\ ticket\ benefit\ package|monthly\ frevo\ ticket\ benefit\ package|monthly\ frevo\ ticket\ benefits\ package|annual\ frevo\ ticket\ benefit\ package|quarterly\ frevo\ ticket\ benefit\ package|weekly\ frevo\ ticket\ benefit\ package|monthly\ frevo\ ticket\ stipend\ benefit|frevo\ ticket\ benefit\ entitlement|frevo\ ticket\ benefits\ entitlement|frevo\ ticket\ benefit\ offer|frevo\ ticket\ benefits\ offer|frevo\ ticket\ benefit\ perk|frevo\ ticket\ benefits\ perk|frevo\ ticket\ benefit\ available\ for\ staff|frevo\ ticket\ benefit\ \(included\)|frevo\ ticket\ benefits\ \(included\)|free\ frevo\ ticket\ benefit\ for\ staff|free\ frevo\ ticket\ benefits\ for\ staff|free\ frevo\ ticket\ benefit\ for\ employees|free\ frevo\ ticket\ benefits\ for\ employees|free\ frevo\ ticket\ benefit\ for\ team|free\ frevo\ ticket\ benefit\ for\ all\ staff|free\ frevo\ ticket\ benefit\ for\ our\ staff|free\ frevo\ ticket\ benefit\ for\ our\ team|our\ frevo\ ticket\ benefit\ program|our\ frevo\ ticket\ benefits\ program|our\ frevo\ ticket\ benefit\ plan|our\ frevo\ ticket\ benefits\ plan|our\ frevo\ ticket\ benefit\ package|our\ frevo\ ticket\ benefits\ package|your\ frevo\ ticket\ benefit\ program|your\ frevo\ ticket\ benefit\ plan|frevo\ ticket\ benefit\ for\ remote\ staff|frevo\ ticket\ benefits\ for\ remote\ staff|frevo\ ticket\ benefit\ for\ remote\ employees|frevo\ ticket\ benefits\ for\ remote\ employees|frevo\ ticket\ benefit\ for\ remote\ team|frevo\ ticket\ benefit\ for\ remote\ workers|frevo\ ticket\ benefit\ for\ remote\ team\ members|remote\ frevo\ ticket\ benefit|remote\ frevo\ ticket\ benefits|remote\ frevo\ ticket\ benefit\ program|frevo\ ticket\ benefit\ for\ hybrid\ staff|frevo\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ frevo\ ticket\ benefit|frevo\ ticket\ benefit\ for\ on\-site\ staff|staff\ frevo\ ticket\ benefit|staff\ frevo\ ticket\ benefits|frevo\ ticket\ benefit\ schemes|frevo\ ticket\ benefits\ schemes|frevo\ ticket\ benefit\ of\ \$50|frevo\ ticket\ benefits\ of\ \$50|frevo\ ticket\ benefit\ of\ \$25|frevo\ ticket\ benefit\ of\ \$200|monthly\ free\ frevo\ ticket\ benefits|free\ monthly\ frevo\ ticket\ benefit\ program|with\ frevo\ ticket\ benefits|with\ the\ frevo\ ticket\ benefit|with\ the\ frevo\ ticket\ benefits|our\ frevo\ ticket\ benefit\ for\ staff|our\ frevo\ ticket\ benefits\ for\ staff|our\ frevo\ ticket\ benefit\ for\ employees|our\ frevo\ ticket\ benefit\ for\ team|your\ frevo\ ticket\ benefit\ for\ staff|frevo\ ticket\ benefits\ provided|frevo\ ticket\ benefit\ provided\ for\ staff|weekly\ frevo\ ticket\ benefit\ program|weekly\ frevo\ ticket\ benefits\ program|weekly\ frevo\ ticket\ benefit\ plan|daily\ frevo\ ticket\ benefit\ program|frevo\ ticket\ benefit\ for\ part\-timers|frevo\ ticket\ benefits\ for\ part\-timers|frevo\ ticket\ benefit\ for\ part\-time\ staff|frevo\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ frevo\ ticket\ benefit|complimentary\ frevo\ ticket\ benefits|frevo\ ticket\ benefit\ for\ vendors|frevo\ ticket\ benefits\ for\ vendors|frevo\ ticket\ benefit\ onsite|frevo\ ticket\ benefits\ onsite|frevo\ ticket\ benefit\ on\-site|frevo\ ticket\ benefit\ for\ seasonal\ staff|frevo\ ticket\ benefits\ for\ seasonal\ staff|frevo\ ticket\ benefit\ for\ temporary\ staff|frevo\ ticket\ benefits\ for\ temporary\ staff|frevo\ ticket\ benefit\ for\ contract\ staff|frevo\ ticket\ benefits\ for\ contract\ staff|frevo\ ticket\ benefits\ for\ on\-site\ staff|frevo\ ticket\ benefits\ for\ on\-site\ employees|frevo\ ticket\ benefits\ for\ hybrid\ staff|frevo\ ticket\ benefits\ for\ hybrid\ employees|frevo\ ticket\ benefit\ for\ hybrid\ team|frevo\ ticket\ benefits\ for\ hybrid\ team|frevo\ ticket\ benefits\ for\ remote\ workers|frevo\ ticket\ benefit\ for\ on\-site\ team|frevo\ ticket\ benefits\ for\ on\-site\ team|frevo\ ticket\ benefit\ for\ on\-site\ workers|frevo\ ticket\ benefits\ for\ on\-site\ workers|frevo\ ticket\ benefit\ included\ for\ everyone|frevo\ ticket\ benefits\ included\ for\ everyone|frevo\ ticket\ benefit\ \(free\)|frevo\ ticket\ benefits\ \(free\)|frevo\ ticket\ benefit\ for\ seasonal\ employees|frevo\ ticket\ benefit\ for\ temporary\ employees|seasonal\ frevo\ ticket\ benefit|temporary\ frevo\ ticket\ benefit|frevo\ ticket\ benefit\ for\ seasonal\ workers|frevo\ ticket\ benefits\ for\ seasonal\ workers|frevo\ ticket\ benefit\ for\ contract\ workers|frevo\ ticket\ benefits\ for\ contract\ workers|frevo\ ticket\ benefit\ for\ hybrid\ workers|frevo\ ticket\ benefits\ for\ hybrid\ workers|frevo\ ticket\ benefit\ options|frevo\ ticket\ benefits\ options|frevo\ ticket\ benefit\ option|frevo\ ticket\ benefit\ for\ volunteers|frevo\ ticket\ benefits\ for\ volunteers|frevo\ ticket\ benefits\?|frevo\ ticket\ benefits:|frevo\ ticket\ benefits\.|frevo\ ticket\ benefits!|frevo\ ticket\ benefits\)|frevo\ ticket\ benefit\ included\ for\ all|employees\ frevo\ ticket\ benefit|employees\ frevo\ ticket\ benefits|a\ frevo\ ticket\ benefit\ for\ employees|a\ frevo\ ticket\ benefit\ for\ staff|the\ frevo\ ticket\ benefit\ for\ employees|the\ frevo\ ticket\ benefit\ for\ staff|frevo\ ticket\ benefit\ for\ the\ whole\ team|frevo\ ticket\ benefits\ for\ the\ whole\ team|frevo\ ticket\ benefit\ for\ everybody|frevo\ ticket\ benefits\ for\ everybody|paid\ frevo\ ticket\ benefit|paid\ frevo\ ticket\ benefits|frevo\ ticket\ benefit\ reimbursement|frevo\ ticket\ benefits\ reimbursement|frevo\ ticket\ benefit\ for\ new\ staff|frevo\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ frevo\ ticket\ benefit|includes\ generous\ frevo\ ticket\ benefit|frevo\ ticket\ benefit\ for\ new\ employees|frevo\ ticket\ benefits\ for\ new\ employees|frevo\ ticket\ benefit\ for\ all|frevo\ ticket\ benefits\ for\ all|frevo\ ticket\ benefit\ for\ the\ staff|frevo\ ticket\ benefits\ for\ the\ staff|frevo\ ticket\ benefit\ for\ the\ employees|frevo\ ticket\ benefits\ for\ the\ employees|frevo\ ticket\ benefit\ for\ people|frevo\ ticket\ benefits\ for\ people|frevo\ ticket\ benefit\ for\ the\ office|frevo\ ticket\ benefits\ for\ the\ office|offers\ frevo\ ticket\ benefit|offers\ frevo\ ticket\ benefits|frevo\ ticket\ benefit\ at\ no\ cost|frevo\ ticket\ benefits\ at\ no\ cost|frevo\ ticket\ benefit\ annually|frevo\ ticket\ benefits\ annually|frevo\ ticket\ benefit\ yearly|frevo\ ticket\ benefits\ yearly|frevo\ ticket\ benefit\ for\ staff\ members|frevo\ ticket\ benefits\ for\ staff\ members|frevo\ ticket\ benefit\ of\ \$75|frevo\ ticket\ benefit\ of\ \$150|frevo\ ticket\ benefit\ of\ \$1000|yearly\ frevo\ ticket\ benefit|yearly\ frevo\ ticket\ benefits|we\ offer\ a\ frevo\ ticket\ benefit|we\ offer\ frevo\ ticket\ benefit|frevo\ ticket\ benefit\ applies|frevo\ ticket\ benefits\ apply|frevo\ ticket\ benefit\ eligibility|frevo\ ticket\ benefits\ eligibility|frevo\ ticket\ benefit\ for\ freelancers|frevo\ ticket\ benefits\ for\ freelancers|frevo\ ticket\ benefit\ for\ gig\ workers|frevo\ ticket\ benefit\ for\ shift\ workers|frevo\ ticket\ benefit\ for\ night\ staff|frevo\ ticket\ benefit\ for\ weekend\ staff|frevo\ ticket\ benefit\ for\ hourly\ staff|frevo\ ticket\ benefit\ for\ managers|frevo\ ticket\ benefit\ for\ directors|frevo\ ticket\ benefit\ for\ drivers|frevo\ ticket\ benefit\ for\ nurses|frevo\ ticket\ benefit\ for\ trainees|frevo\ ticket\ benefit\ for\ part\-time\ workers|frevo\ ticket\ benefits\ for\ part\-time\ workers|frevo\ ticket\ benefit\ for\ full\-time\ workers|frevo\ ticket\ benefits\ for\ full\-time\ workers|frevo\ ticket\ benefit\ for\ our\ contractors|frevo\ ticket\ benefits\ for\ our\ contractors|frevo\ ticket\ benefit\ of\ \$250|frevo\ ticket\ benefit\ of\ \$300|frevo\ ticket\ benefit\ worth\ \$100|frevo\ ticket\ benefit\ worth\ \$500|frevo\ ticket\ benefit\ up\ to\ \$100|frevo\ ticket\ benefits\ up\ to\ \$100|frevo\ ticket\ benefit\ \(monthly\)|frevo\ ticket\ benefits\ \(monthly\)|frevo\ ticket\ benefit\ \(remote\)|frevo\ ticket\ benefit\ \(for\ employees\)|frevo\ ticket\ benefit\ subsidy|frevo\ ticket\ benefit\ discount|frevo\ ticket\ benefit\ voucher|subsidized\ frevo\ ticket\ benefit|subsidized\ frevo\ ticket\ benefits|company\ frevo\ ticket\ benefit|company\ frevo\ ticket\ benefits|frevo\ ticket\ benefit\ –\ program|frevo\ ticket\ benefit\ –\ included|frevo\ ticket\ benefit!!|frevo\ ticket\ benefits!!|frevo\ ticket\ benefit!\?|frevo\ ticket\ benefit\ for\ students|frevo\ ticket\ benefits\ for\ students|frevo\ ticket\ benefit\ for\ learners|frevo\ ticket\ benefits\ for\ learners|frevo\ ticket\ benefit\ for\ pupils|frevo\ ticket\ benefit\ for\ teachers|frevo\ ticket\ benefit\ for\ parents|frevo\ ticket\ benefit\ for\ graduates|frevo\ ticket\ benefit\ for\ alumni|frevo\ ticket\ benefit\ for\ a\ student|student\ frevo\ ticket\ benefit|student\ frevo\ ticket\ benefits|frevo\ ticket\ benefit\ credit|frevo\ ticket\ benefits\ credit|frevo\ ticket\ benefit\ credits|frevo\ ticket\ benefit\ worth\ \$250|frevo\ ticket\ benefits\ worth\ \$250|frevo\ ticket\ benefit\ worth\ \$50|frevo\ ticket\ benefit\ worth\ \$200|frevo\ ticket\ benefit\ worth\ \$75|frevo\ ticket\ benefit\ worth\ \$150|frevo\ ticket\ benefit\ of\ \$500|frevo\ ticket\ benefits\ of\ \$500|frevo\ ticket\ benefit\ up\ to\ \$250|frevo\ ticket\ benefits\ up\ to\ \$250|frevo\ ticket\ benefit\ allowance|frevo\ ticket\ benefits\ allowance|frevo\ ticket\ benefit\ cashback|frevo\ ticket\ benefit\ rebate|frevo\ ticket\ benefit\ refund|frevo\ ticket\ benefit\-programs|frevo\ ticket\ benefits\-programs|frevo\ ticket\ benefit\-plans|frevo\ ticket\ benefit\-packages|frevo\ ticket\ benefit–program|frevo\ ticket\ benefit–programs|frevo\ ticket\ benefit–plan|frevo\ ticket\ benefit–plans|frevo\ ticket\ benefit–package|frevo\ ticket\ benefit–packages|frevo\ ticket\ benefits–program|frevo\ ticket\ benefits–programs|frevo\ ticket\ benefit—program|frevo\ ticket\ benefit—programs|frevo\ ticket\ benefit—plan|frevo\ ticket\ benefit—package|frevo\ ticket\ benefit\ \(staff\)|frevo\ ticket\ benefits\ \(staff\)|frevo\ ticket\ benefit\ \(employees\)|frevo\ ticket\ benefit\ \(team\)|frevo\ ticket\ benefit\ \(all\ staff\)|frevo\ ticket\ benefit\ \(everyone\)|frevo\ ticket\ benefit\ \(for\ staff\)|no\ frevo\ ticket\ benefit|no\ frevo\ ticket\ benefits|frevo\ ticket\ benefit\ policy|frevo\ ticket\ benefits\ policy|frevo\ ticket\ benefit\ policies|frevo\ ticket\ benefits–plan|frevo\ ticket\ benefits–plans|frevo\ ticket\ benefits–package|frevo\ ticket\ benefits–packages|frevo\ ticket\ benefits—program|frevo\ ticket\ benefits—programs|frevo\ ticket\ benefits—plan|frevo\ ticket\ benefits—plans|frevo\ ticket\ benefits—package|frevo\ ticket\ benefits—packages|frevo\ ticket\ benefit—plans|frevo\ ticket\ benefit—packages|frevo\ ticket\ benefit\-perk|frevo\ ticket\ benefit\-perks|frevo\ ticket\ benefits\-perk|frevo\ ticket\ benefit\-scheme|frevo\ ticket\ benefit\-schemes|frevo\ ticket\ benefit\-option|frevo\ ticket\ benefit\-options|frevo\ ticket\ benefit\-policy|frevo\ ticket\ benefit\-policies|frevo\ ticket\ benefit\-entitlement|frevo\ ticket\ benefit\-reimbursement|frevo\ ticket\ benefit\-stipend|frevo\ ticket\ benefit\-allowance|a\ frevo\ ticket\ benefit\ plan|a\ frevo\ ticket\ benefit\ plans|a\ frevo\ ticket\ benefit\ package|a\ frevo\ ticket\ benefit\ packages|a\ frevo\ ticket\ benefits\ plan|a\ frevo\ ticket\ benefits\ package|a\ frevo\ ticket\ benefit\ perk|a\ frevo\ ticket\ benefit\ scheme|a\ frevo\ ticket\ benefit\ policy|the\ frevo\ ticket\ benefit\ plan|the\ frevo\ ticket\ benefit\ package|the\ frevo\ ticket\ benefits\ plan|the\ frevo\ ticket\ benefits\ package|the\ frevo\ ticket\ benefit\ perk|the\ frevo\ ticket\ benefit\ scheme|frevo\ ticket\ benefit\ today|frevo\ ticket\ benefits\ today|frevo\ ticket\ benefit\ now|frevo\ ticket\ benefits\ now|frevo\ ticket\ benefit\ plan\ today|frevo\ ticket\ benefit\ program\ today|frevo\ ticket\ benefit\ of\ \$400|frevo\ ticket\ benefits\ of\ \$400|frevo\ ticket\ benefit\ worth\ \$400|frevo\ ticket\ benefits\ worth\ \$400|frevo\ ticket\ benefit\ up\ to\ \$400|frevo\ ticket\ benefits\ up\ to\ \$400|frevo\ ticket\ benefit\ of\ \$600|frevo\ ticket\ benefits\ of\ \$600|frevo\ ticket\ benefit\ worth\ \$600|frevo\ ticket\ benefits\ worth\ \$600|frevo\ ticket\ benefit\ up\ to\ \$600|frevo\ ticket\ benefits\ up\ to\ \$600|frevo\ ticket\ benefit\ of\ \$800|frevo\ ticket\ benefits\ of\ \$800|frevo\ ticket\ benefit\ worth\ \$800|frevo\ ticket\ benefits\ worth\ \$800|frevo\ ticket\ benefit\ up\ to\ \$800|frevo\ ticket\ benefits\ up\ to\ \$800|frevo\ ticket\ benefit\ for\ dads|frevo\ ticket\ benefits\ for\ dads|frevo\ ticket\ benefit\ for\ fathers|frevo\ ticket\ benefits\ for\ fathers|frevo\ ticket\ benefits\ for\ parents|frevo\ ticket\ benefit\ for\ crew|frevo\ ticket\ benefits\ for\ crew|frevo\ ticket\ benefit\ for\ aides|frevo\ ticket\ benefits\ for\ aides|frevo\ ticket\ benefit\ for\ temps|frevo\ ticket\ benefits\ for\ temps|frevo\ ticket\ benefit\ for\ helpers|frevo\ ticket\ benefits\ for\ helpers|frevo\ ticket\ benefit\ for\ apprentices|frevo\ ticket\ benefits\ for\ apprentices|frevo\ ticket\ benefit\ for\ applicants|frevo\ ticket\ benefits\ for\ applicants|frevo\ ticket\ benefit\ for\ candidates|frevo\ ticket\ benefits\ for\ candidates|frevo\ ticket\ benefit\ for\ executives|frevo\ ticket\ benefits\ for\ executives|frevo\ ticket\ benefit\ bonus|frevo\ ticket\ benefits\ bonus|frevo\ ticket\ benefit\ grant|frevo\ ticket\ benefits\ grant|frevo\ ticket\ benefit\ points|frevo\ ticket\ benefits\ points|frevo\ ticket\ benefit\ reward|frevo\ ticket\ benefits\ reward|frevo\ ticket\ benefit\ coverage|frevo\ ticket\ benefits\ coverage|frevo\ ticket\ benefit\ fund|frevo\ ticket\ benefits\ fund|frevo\ ticket\ benefit\ support|frevo\ ticket\ benefits\ support|additional\ frevo\ ticket\ benefit|additional\ frevo\ ticket\ benefits|extra\ frevo\ ticket\ benefit|extra\ frevo\ ticket\ benefits|frevo\ ticket\ benefit\ \$400|frevo\ ticket\ benefits\ \$400|frevo\ ticket\ benefit\ \$600|frevo\ ticket\ benefits\ \$600|frevo\ ticket\ benefit\ \$800|frevo\ ticket\ benefits\ \$800|frevo\ ticket\ benefit\ \$900|frevo\ ticket\ benefits\ \$900|frevo\ ticket\ benefit\ of\ \$900|frevo\ ticket\ benefits\ of\ \$900|frevo\ ticket\ benefit\ worth\ \$900|frevo\ ticket\ benefits\ worth\ \$900|frevo\ ticket\ benefit\ up\ to\ \$900|frevo\ ticket\ benefits\ up\ to\ \$900|frevo\ ticket\ benefit\ for\ moms|frevo\ ticket\ benefits\ for\ moms|frevo\ ticket\ benefit\ for\ mothers|frevo\ ticket\ benefits\ for\ mothers|frevo\ ticket\ benefit\ for\ kids|frevo\ ticket\ benefits\ for\ kids|frevo\ ticket\ benefit\ for\ children|frevo\ ticket\ benefits\ for\ children|frevo\ ticket\ benefit\ for\ seniors|frevo\ ticket\ benefits\ for\ seniors|frevo\ ticket\ benefit\ for\ retirees|frevo\ ticket\ benefits\ for\ retirees|frevo\ ticket\ benefit\ for\ veterans|frevo\ ticket\ benefits\ for\ veterans|frevo\ ticket\ benefit\ for\ spouses|frevo\ ticket\ benefits\ for\ spouses|frevo\ ticket\ benefit\ for\ partners|frevo\ ticket\ benefits\ for\ partners|frevo\ ticket\ benefit\ for\ families|frevo\ ticket\ benefits\ for\ families|frevo\ ticket\ benefit\ for\ dependents|frevo\ ticket\ benefits\ for\ dependents|frevo\ ticket\ benefit\ card|frevo\ ticket\ benefits\ card|frevo\ ticket\ benefit\ pass|frevo\ ticket\ benefits\ pass|frevo\ ticket\ benefit\ access|frevo\ ticket\ benefits\ access|frevo\ ticket\ benefit\ entry|frevo\ ticket\ benefits\ entry|frevo\ ticket\ benefit\ \$1000|frevo\ ticket\ benefits\ \$1000|frevo\ ticket\ benefit\ worth\ \$1000|frevo\ ticket\ benefits\ worth\ \$1000|frevo\ ticket\ benefit\ up\ to\ \$1000|frevo\ ticket\ benefits\ up\ to\ \$1000|frevo\ ticket\ benefit\ \$125|frevo\ ticket\ benefits\ \$125|frevo\ ticket\ benefit\ \$175|frevo\ ticket\ benefits\ \$175|frevo\ ticket\ benefit\ for\ grandparents|frevo\ ticket\ benefits\ for\ grandparents|frevo\ ticket\ benefit\ for\ toddlers|frevo\ ticket\ benefits\ for\ toddlers|frevo\ ticket\ benefit\ for\ infants|frevo\ ticket\ benefits\ for\ infants|frevo\ ticket\ benefit\ for\ babies|frevo\ ticket\ benefits\ for\ babies|frevo\ ticket\ benefit\ for\ teens|frevo\ ticket\ benefits\ for\ teens|frevo\ ticket\ benefit\ for\ teenagers|frevo\ ticket\ benefits\ for\ teenagers|frevo\ ticket\ benefit\ for\ adults|frevo\ ticket\ benefits\ for\ adults|frevo\ ticket\ benefit\ for\ women|frevo\ ticket\ benefits\ for\ women|frevo\ ticket\ benefit\ for\ men|frevo\ ticket\ benefits\ for\ men|frevo\ ticket\ benefit\ for\ girls|frevo\ ticket\ benefits\ for\ girls|frevo\ ticket\ benefit\ for\ boys|frevo\ ticket\ benefits\ for\ boys|frevo\ ticket\ benefit\ ticket|frevo\ ticket\ benefits\ ticket|frevo\ ticket\ benefits\ voucher|frevo\ ticket\ benefit\ membership|frevo\ ticket\ benefits\ membership|frevo\ ticket\ benefit\ subscription|frevo\ ticket\ benefits\ subscription|frevo\ ticket\ benefit\ \$1500|frevo\ ticket\ benefits\ \$1500|frevo\ ticket\ benefit\ worth\ \$1500|frevo\ ticket\ benefits\ worth\ \$1500|frevo\ ticket\ benefit\ up\ to\ \$1500|frevo\ ticket\ benefits\ up\ to\ \$1500|frevo\ ticket\ benefit\ \$225|frevo\ ticket\ benefits\ \$225|frevo\ ticket\ benefit\ \$275|frevo\ ticket\ benefits\ \$275|frevo\ ticket\ benefit\ is\ included|frevo\ ticket\ benefits\ are\ included|frevo\ ticket\ benefit\ is\ provided|frevo\ ticket\ benefits\ are\ provided|frevo\ ticket\ benefit\ \-\ included|frevo\ ticket\ benefits\ \-\ included|frevo\ ticket\ benefit\ \-\ provided|frevo\ ticket\ benefits\ \-\ provided|a\ monthly\ frevo\ ticket\ benefit|a\ monthly\ frevo\ ticket\ benefits|the\ monthly\ frevo\ ticket\ benefit|frevo\ ticket\ benefit\ per\ month|frevo\ ticket\ benefits\ per\ month|frevo\ ticket\ benefit\ per\ year|frevo\ ticket\ benefits\ per\ year|frevo\ ticket\ benefit\ \(worth\ \$100\)|frevo\ ticket\ benefits\ \(worth\ \$100\)|frevo\ ticket\ benefit\ \&\ more|frevo\ ticket\ benefits\ \&\ more|frevo\ ticket\ benefit\ from\ day\ one|frevo\ ticket\ benefits\ from\ day\ one|frevo\ ticket\ benefit\ for\ every\ employee|frevo\ ticket\ benefits\ for\ every\ employee|frevo\ ticket\ benefit\ for\ each\ employee|frevo\ ticket\ benefits\ for\ each\ employee|frevo\ ticket\ benefit\ for\ every\ worker|frevo\ ticket\ benefits\ for\ every\ worker|frevo\ ticket\ benefit\ for\ each\ worker|frevo\ ticket\ benefits\ for\ each\ worker|frevo\ ticket\ benefit\ for\ employee|frevo\ ticket\ benefits\ for\ employee|frevo\ ticket\ benefit\ for\ worker|frevo\ ticket\ benefits\ for\ worker|frevo\ ticket\ benefit\ for\ all\ the\ staff|frevo\ ticket\ benefits\ for\ all\ the\ staff|frevo\ ticket\ benefit\ for\ all\ the\ employees|frevo\ ticket\ benefits\ for\ all\ the\ employees|frevo\ ticket\ benefit\ perks|frevo\ ticket\ benefits\ perks|frevo\ ticket\ benefit\ weekly|frevo\ ticket\ benefits\ weekly|frevo\ ticket\ benefit\ \$700|frevo\ ticket\ benefits\ \$700|frevo\ ticket\ benefit\ \$500|frevo\ ticket\ benefits\ \$500|frevo\ ticket\ benefit\ worth\ \$950|frevo\ ticket\ benefits\ worth\ \$950|frevo\ ticket\ benefit\ worth\ \$700|frevo\ ticket\ benefits\ worth\ \$700|frevo\ ticket\ benefit\ up\ to\ \$700|frevo\ ticket\ benefits\ up\ to\ \$700|frevo\ ticket\ benefit\ for\ sons|frevo\ ticket\ benefits\ for\ sons|frevo\ ticket\ benefit\ for\ daughters|frevo\ ticket\ benefits\ for\ daughters|frevo\ ticket\ benefit\ for\ siblings|frevo\ ticket\ benefits\ for\ siblings|frevo\ ticket\ benefit\ for\ brothers|frevo\ ticket\ benefits\ for\ brothers|frevo\ ticket\ benefit\ for\ sisters|frevo\ ticket\ benefits\ for\ sisters|frevo\ ticket\ benefit\ for\ husbands|frevo\ ticket\ benefits\ for\ husbands|frevo\ ticket\ benefit\ for\ wives|frevo\ ticket\ benefits\ for\ wives|frevo\ ticket\ benefit\ for\ grandchildren|frevo\ ticket\ benefits\ for\ grandchildren|frevo\ ticket\ benefit\ for\ nieces|frevo\ ticket\ benefits\ for\ nieces|frevo\ ticket\ benefit\ for\ nephews|frevo\ ticket\ benefits\ for\ nephews|frevo\ ticket\ benefit\ for\ uncles|frevo\ ticket\ benefits\ for\ uncles|frevo\ ticket\ benefit\ for\ aunts|frevo\ ticket\ benefits\ for\ aunts|frevo\ ticket\ benefit\ for\ cousins|frevo\ ticket\ benefits\ for\ cousins|frevo\ ticket\ benefit\ wallet|frevo\ ticket\ benefits\ wallet|frevo\ ticket\ benefit\ gift|frevo\ ticket\ benefits\ gift|frevo\ ticket\ benefit\ coupon|frevo\ ticket\ benefits\ coupon|frevo\ ticket\ benefit\ deal|frevo\ ticket\ benefits\ deal|frevo\ ticket\ benefit\ credit\ card|frevo\ ticket\ benefits\ credit\ card|frevo\ ticket\ benefit\ gift\ card|frevo\ ticket\ benefits\ gift\ card|frevo\ ticket\ benefit\ \$2000|frevo\ ticket\ benefits\ \$2000|frevo\ ticket\ benefit\ worth\ \$2000|frevo\ ticket\ benefits\ worth\ \$2000|frevo\ ticket\ benefit\ up\ to\ \$2000|frevo\ ticket\ benefits\ up\ to\ \$2000|frevo\ ticket\ benefit\ \$325|frevo\ ticket\ benefits\ \$325|frevo\ ticket\ benefit\ \$375|frevo\ ticket\ benefits\ \$375|frevo\ ticket\ benefit…|frevo\ ticket\ benefits…|frevo\ ticket\ benefit\ …|frevo\ ticket\ benefits\ …|frevo\ ticket\ benefit\-|frevo\ ticket\ benefits\-|frevo\ ticket\ benefit\ \-|frevo\ ticket\ benefits\ \-|frevo\ ticket\ benefit–|frevo\ ticket\ benefits–|frevo\ ticket\ benefit—|frevo\ ticket\ benefits—|frevo\ ticket\ benefit\ wallet\ for\ employees|frevo\ ticket\ benefits\ wallet\ for\ employees|frevo\ ticket\ benefit\ wallet\ for\ staff|frevo\ ticket\ benefits\ wallet\ for\ staff|frevo\ ticket\ benefit\ for\ in\-laws|frevo\ ticket\ benefits\ for\ in\-laws|frevo\ ticket\ benefit\ for\ stepchildren|frevo\ ticket\ benefits\ for\ stepchildren|frevo\ ticket\ benefit\ for\ stepkids|frevo\ ticket\ benefits\ for\ stepkids|frevo\ ticket\ benefit\ for\ foster\ children|frevo\ ticket\ benefits\ for\ foster\ children|frevo\ ticket\ benefit\ for\ adopted\ children|frevo\ ticket\ benefits\ for\ adopted\ children|frevo\ ticket\ benefit\ for\ godchildren|frevo\ ticket\ benefits\ for\ godchildren|frevo\ ticket\ benefit\ for\ grandsons|frevo\ ticket\ benefits\ for\ grandsons|frevo\ ticket\ benefit\ for\ granddaughters|frevo\ ticket\ benefits\ for\ granddaughters|frevo\ ticket\ benefit\ for\ great\-grandchildren|frevo\ ticket\ benefits\ for\ great\-grandchildren|frevo\ ticket\ benefit\ for\ parents\-in\-law|frevo\ ticket\ benefits\ for\ parents\-in\-law|frevo\ ticket\ benefit\ for\ mothers\-in\-law|frevo\ ticket\ benefits\ for\ mothers\-in\-law|frevo\ ticket\ benefit\ for\ fathers\-in\-law|frevo\ ticket\ benefits\ for\ fathers\-in\-law|frevo\ ticket\ benefit\ for\ sisters\-in\-law|frevo\ ticket\ benefits\ for\ sisters\-in\-law|frevo\ ticket\ benefit\ for\ brothers\-in\-law|frevo\ ticket\ benefits\ for\ brothers\-in\-law|frevo\ ticket\ benefit\ check|frevo\ ticket\ benefits\ check|frevo\ ticket\ benefit\ payout|frevo\ ticket\ benefits\ payout|frevo\ ticket\ benefit\ app|frevo\ ticket\ benefits\ app|frevo\ ticket\ benefit\ portal|frevo\ ticket\ benefits\ portal|frevo\ ticket\ benefit\ account|frevo\ ticket\ benefits\ account|frevo\ ticket\ benefit\ balance|frevo\ ticket\ benefits\ balance|frevo\ ticket\ benefit\ \$2500|frevo\ ticket\ benefits\ \$2500|frevo\ ticket\ benefit\ worth\ \$2500|frevo\ ticket\ benefits\ worth\ \$2500|frevo\ ticket\ benefit\ up\ to\ \$2500|frevo\ ticket\ benefits\ up\ to\ \$2500|frevo\ ticket\ benefit\ \$100|frevo\ ticket\ benefits\ \$100|frevo\ ticket\ benefit\ \$425|frevo\ ticket\ benefits\ \$425|frevo\ ticket\ benefit\ \$475|frevo\ ticket\ benefits\ \$475|frevo\ ticket\ benefit\ each\ month|frevo\ ticket\ benefits\ each\ month|frevo\ ticket\ benefit\ every\ month|frevo\ ticket\ benefits\ every\ month|frevo\ ticket\ benefit\ each\ year|frevo\ ticket\ benefits\ each\ year|frevo\ ticket\ benefit\ every\ year|frevo\ ticket\ benefits\ every\ year|frevo\ ticket\ benefit\ each\ week|frevo\ ticket\ benefits\ each\ week|frevo\ ticket\ benefit\ every\ week|frevo\ ticket\ benefits\ every\ week|frevo\ ticket\ benefit\ each\ day|frevo\ ticket\ benefits\ each\ day|frevo\ ticket\ benefit\ every\ day|frevo\ ticket\ benefits\ every\ day|frevo\ ticket\ benefit\ per\ week|frevo\ ticket\ benefits\ per\ week|frevo\ ticket\ benefit\ per\ day|frevo\ ticket\ benefits\ per\ day|frevo\ ticket\ benefit;|frevo\ ticket\ benefits;|frevo\ ticket\ benefit,|frevo\ ticket\ benefits,|frevo\ ticket\ benefit\ check\ for\ employees|frevo\ ticket\ benefits\ check\ for\ employees|frevo\ ticket\ benefit\ account\ for\ staff|frevo\ ticket\ benefits\ account\ for\ staff|free\ frevo\ ticket\ benefits\ for\ all\ staff|free\ frevo\ ticket\ benefit\ for\ all\ employees|free\ frevo\ ticket\ benefits\ for\ all\ employees|free\ frevo\ ticket\ benefits\ for\ team|free\ frevo\ ticket\ benefit\ for\ volunteers|free\ frevo\ ticket\ benefits\ for\ volunteers|free\ frevo\ ticket\ benefit\ for\ workers|free\ frevo\ ticket\ benefits\ for\ workers|free\ frevo\ ticket\ benefit\ for\ everyone|free\ frevo\ ticket\ benefits\ for\ everyone|free\ frevo\ ticket\ benefit\ for\ team\ members|free\ frevo\ ticket\ benefits\ for\ team\ members|free\ frevo\ ticket\ benefit\ for\ colleagues|free\ frevo\ ticket\ benefits\ for\ colleagues|includes\ frevo\ ticket\ benefit\ for\ staff|includes\ frevo\ ticket\ benefits\ for\ staff|includes\ frevo\ ticket\ benefit\ for\ employees|includes\ frevo\ ticket\ benefits\ for\ employees|includes\ frevo\ ticket\ benefit\ for\ all\ staff|includes\ frevo\ ticket\ benefits\ for\ all\ staff|includes\ frevo\ ticket\ benefit\ for\ all\ employees|includes\ frevo\ ticket\ benefits\ for\ all\ employees|includes\ frevo\ ticket\ benefit\ for\ team|includes\ frevo\ ticket\ benefits\ for\ team|includes\ frevo\ ticket\ benefit\ for\ volunteers|includes\ frevo\ ticket\ benefits\ for\ volunteers|includes\ frevo\ ticket\ benefit\ for\ workers|includes\ frevo\ ticket\ benefits\ for\ workers|includes\ frevo\ ticket\ benefit\ for\ everyone|includes\ frevo\ ticket\ benefits\ for\ everyone|includes\ frevo\ ticket\ benefit\ for\ team\ members|includes\ frevo\ ticket\ benefits\ for\ team\ members|includes\ frevo\ ticket\ benefit\ for\ colleagues|includes\ frevo\ ticket\ benefits\ for\ colleagues|with\ frevo\ ticket\ benefit\ for\ staff|with\ frevo\ ticket\ benefits\ for\ staff|with\ frevo\ ticket\ benefit\ for\ employees|with\ frevo\ ticket\ benefits\ for\ employees|with\ frevo\ ticket\ benefit\ for\ all\ staff|with\ frevo\ ticket\ benefits\ for\ all\ staff|with\ frevo\ ticket\ benefit\ for\ all\ employees|with\ frevo\ ticket\ benefits\ for\ all\ employees|with\ frevo\ ticket\ benefit\ for\ team|with\ frevo\ ticket\ benefits\ for\ team|with\ frevo\ ticket\ benefit\ for\ volunteers|with\ frevo\ ticket\ benefits\ for\ volunteers|with\ frevo\ ticket\ benefit\ for\ workers|with\ frevo\ ticket\ benefits\ for\ workers|with\ frevo\ ticket\ benefit\ for\ everyone|with\ frevo\ ticket\ benefits\ for\ everyone|with\ frevo\ ticket\ benefit\ for\ team\ members|with\ frevo\ ticket\ benefits\ for\ team\ members|with\ frevo\ ticket\ benefit\ for\ colleagues|with\ frevo\ ticket\ benefits\ for\ colleagues|our\ frevo\ ticket\ benefits\ for\ employees|our\ frevo\ ticket\ benefit\ for\ all\ staff|our\ frevo\ ticket\ benefits\ for\ all\ staff|our\ frevo\ ticket\ benefit\ for\ all\ employees|our\ frevo\ ticket\ benefits\ for\ all\ employees|our\ frevo\ ticket\ benefits\ for\ team|our\ frevo\ ticket\ benefit\ for\ volunteers|our\ frevo\ ticket\ benefits\ for\ volunteers|our\ frevo\ ticket\ benefit\ for\ workers|our\ frevo\ ticket\ benefits\ for\ workers|our\ frevo\ ticket\ benefit\ for\ everyone|our\ frevo\ ticket\ benefits\ for\ everyone|our\ frevo\ ticket\ benefit\ for\ team\ members|our\ frevo\ ticket\ benefits\ for\ team\ members|our\ frevo\ ticket\ benefit\ for\ colleagues|our\ frevo\ ticket\ benefits\ for\ colleagues|your\ frevo\ ticket\ benefits\ for\ staff|your\ frevo\ ticket\ benefit\ for\ employees|your\ frevo\ ticket\ benefits\ for\ employees|your\ frevo\ ticket\ benefit\ for\ all\ staff|your\ frevo\ ticket\ benefits\ for\ all\ staff|your\ frevo\ ticket\ benefit\ for\ all\ employees|your\ frevo\ ticket\ benefits\ for\ all\ employees|your\ frevo\ ticket\ benefit\ for\ team|your\ frevo\ ticket\ benefits\ for\ team|your\ frevo\ ticket\ benefit\ for\ volunteers|your\ frevo\ ticket\ benefits\ for\ volunteers|your\ frevo\ ticket\ benefit\ for\ workers|your\ frevo\ ticket\ benefits\ for\ workers|your\ frevo\ ticket\ benefit\ for\ everyone|your\ frevo\ ticket\ benefits\ for\ everyone|your\ frevo\ ticket\ benefit\ for\ team\ members|your\ frevo\ ticket\ benefits\ for\ team\ members|your\ frevo\ ticket\ benefit\ for\ colleagues|your\ frevo\ ticket\ benefits\ for\ colleagues|frevo\ ticket\ benefit\ for\ widows|frevo\ ticket\ benefits\ for\ widows|frevo\ ticket\ benefit\ for\ widowers|frevo\ ticket\ benefits\ for\ widowers|frevo\ ticket\ benefit\ for\ orphans|frevo\ ticket\ benefits\ for\ orphans|frevo\ ticket\ benefit\ for\ foster\ parents|frevo\ ticket\ benefits\ for\ foster\ parents|frevo\ ticket\ benefit\ for\ single\ parents|frevo\ ticket\ benefits\ for\ single\ parents|frevo\ ticket\ benefit\ for\ new\ parents|frevo\ ticket\ benefits\ for\ new\ parents|frevo\ ticket\ benefit\ for\ expecting\ mothers|frevo\ ticket\ benefits\ for\ expecting\ mothers|frevo\ ticket\ benefit\ for\ pregnant\ women|frevo\ ticket\ benefits\ for\ pregnant\ women|frevo\ ticket\ benefit\ helpline|frevo\ ticket\ benefits\ helpline|frevo\ ticket\ benefit\ hotline|frevo\ ticket\ benefits\ hotline|frevo\ ticket\ benefit\ center|frevo\ ticket\ benefits\ center|frevo\ ticket\ benefit\ centre|frevo\ ticket\ benefits\ centre|frevo\ ticket\ benefit\ office|frevo\ ticket\ benefits\ office|frevo\ ticket\ benefit\ desk|frevo\ ticket\ benefits\ desk|frevo\ ticket\ benefit\ line|frevo\ ticket\ benefits\ line|frevo\ ticket\ benefit\ \$3000|frevo\ ticket\ benefits\ \$3000|frevo\ ticket\ benefit\ worth\ \$3000|frevo\ ticket\ benefits\ worth\ \$3000|frevo\ ticket\ benefit\ up\ to\ \$3000|frevo\ ticket\ benefits\ up\ to\ \$3000|frevo\ ticket\ benefit\ \$525|frevo\ ticket\ benefits\ \$525|frevo\ ticket\ benefit\ \$575|frevo\ ticket\ benefits\ \$575|frevo\ ticket\ benefit\ twice\ a\ month|frevo\ ticket\ benefits\ twice\ a\ month|frevo\ ticket\ benefit\ twice\ a\ year|frevo\ ticket\ benefits\ twice\ a\ year|frevo\ ticket\ benefit\ once\ a\ month|frevo\ ticket\ benefits\ once\ a\ month|frevo\ ticket\ benefit\ once\ a\ year|frevo\ ticket\ benefits\ once\ a\ year|frevo\ ticket\ benefit\.\.|frevo\ ticket\ benefits\.\.|free\ frevo\-ticket\ benefit|free\ frevo\-ticket\ benefits|includes\ frevo\-ticket\ benefit|includes\ frevo\-ticket\ benefits|with\ frevo\-ticket\ benefit|with\ frevo\-ticket\ benefits|our\ frevo\-ticket\ benefit|our\ frevo\-ticket\ benefits|your\ frevo\-ticket\ benefit|your\ frevo\-ticket\ benefits|a\ frevo\-ticket\ benefits|the\ frevo\-ticket\ benefit|monthly\ frevo\-ticket\ benefit|monthly\ frevo\-ticket\ benefits|annual\ frevo\-ticket\ benefit|annual\ frevo\-ticket\ benefits|generous\ frevo\-ticket\ benefit|generous\ frevo\-ticket\ benefits|paid\ frevo\-ticket\ benefit|paid\ frevo\-ticket\ benefits|frevo\-ticket\ benefits\ for\ employees|frevo\-ticket\ benefits\ for\ all\ staff|frevo\-ticket\ benefits\ for\ all\ employees|frevo\-ticket\ benefits\ for\ team|frevo\-ticket\ benefit\ for\ volunteers|frevo\-ticket\ benefits\ for\ volunteers|frevo\-ticket\ benefit\ for\ workers|frevo\-ticket\ benefits\ for\ workers|frevo\-ticket\ benefit\ for\ everyone|frevo\-ticket\ benefits\ for\ everyone|frevo\-ticket\ benefit\ for\ team\ members|frevo\-ticket\ benefits\ for\ team\ members|frevo\-ticket\ benefit\ for\ colleagues|frevo\-ticket\ benefits\ for\ colleagues|frevo\-ticket\ benefit\ for\ contractors|frevo\-ticket\ benefits\ for\ contractors|frevo\-ticket\ benefit\ for\ interns|frevo\-ticket\ benefits\ for\ interns|frevo\-ticket\ benefit\ package|frevo\-ticket\ benefits\ package|frevo\-ticket\ benefit\ scheme|frevo\-ticket\ benefits\ scheme|frevo\-ticket\ benefit\ policy|frevo\-ticket\ benefits\ policy|frevo\-ticket\ benefit\ perk|frevo\-ticket\ benefits\ perk|frevo\-ticket\ benefit\ options|frevo\-ticket\ benefits\ options|frevo\ ticket\ benefit\ \$3500|frevo\ ticket\ benefits\ \$3500|frevo\ ticket\ benefit\ worth\ \$3500|frevo\ ticket\ benefits\ worth\ \$3500|frevo\ ticket\ benefit\ up\ to\ \$3500|frevo\ ticket\ benefits\ up\ to\ \$3500|frevo\ ticket\ benefit\ \$625|frevo\ ticket\ benefits\ \$625|frevo\ ticket\ benefit\ \$675|frevo\ ticket\ benefits\ \$675|frevo\ ticket\ benefit\ for\ stepparents|frevo\ ticket\ benefits\ for\ stepparents|frevo\ ticket\ benefit\ for\ stepmothers|frevo\ ticket\ benefits\ for\ stepmothers|frevo\ ticket\ benefit\ for\ stepfathers|frevo\ ticket\ benefits\ for\ stepfathers|frevo\ ticket\ benefit\ for\ godparents|frevo\ ticket\ benefits\ for\ godparents|frevo\ ticket\ benefit\ for\ godmothers|frevo\ ticket\ benefits\ for\ godmothers|frevo\ ticket\ benefit\ for\ godfathers|frevo\ ticket\ benefits\ for\ godfathers|frevo\ ticket\ benefit\ for\ boyfriends|frevo\ ticket\ benefits\ for\ boyfriends|frevo\ ticket\ benefit\ for\ girlfriends|frevo\ ticket\ benefits\ for\ girlfriends|frevo\ ticket\ benefit\ marketplace|frevo\ ticket\ benefits\ marketplace|frevo\ ticket\ benefit\ store|frevo\ ticket\ benefits\ store|frevo\ ticket\ benefit\ shop|frevo\ ticket\ benefits\ shop|frevo\ ticket\ benefit\ catalog|frevo\ ticket\ benefits\ catalog|frevo\ ticket\ benefit\ catalogue|frevo\ ticket\ benefits\ catalogue|frevo\ ticket\ benefit\ directory|frevo\ ticket\ benefits\ directory|frevo\ ticket\ benefit\ guide|frevo\ ticket\ benefits\ guide|frevo\ ticket\ benefit\ handbook|frevo\ ticket\ benefits\ handbook|frevo\ ticket\ benefit\ every\ other\ month|frevo\ ticket\ benefits\ every\ other\ month|frevo\ ticket\ benefit\ every\ other\ year|frevo\ ticket\ benefits\ every\ other\ year|frevo\ ticket\ benefit\ every\ other\ week|frevo\ ticket\ benefits\ every\ other\ week|frevo\ ticket\ benefit\ twice\ weekly|frevo\ ticket\ benefits\ twice\ weekly|frevo\ ticket\ benefit\ twice\ monthly|frevo\ ticket\ benefits\ twice\ monthly|frevo\ ticket\ benefit\ twice\ yearly|frevo\ ticket\ benefits\ twice\ yearly|frevo\ ticket\ benefit\ once\ weekly|frevo\ ticket\ benefits\ once\ weekly|frevo\ ticket\ benefits\.\.\.|"frevo\ ticket\ benefit"|"frevo\ ticket\ benefits"|'frevo\ ticket\ benefit'|'frevo\ ticket\ benefits'|“frevo\ ticket\ benefit”|“frevo\ ticket\ benefits”|‘frevo\ ticket\ benefit’|‘frevo\ ticket\ benefits’|\[frevo\ ticket\ benefit\]|\[frevo\ ticket\ benefits\]|\{frevo\ ticket\ benefit\}|\{frevo\ ticket\ benefits\}|«frevo\ ticket\ benefit»|«frevo\ ticket\ benefits»|\(frevo\ ticket\ benefit|\(frevo\ ticket\ benefits|\[frevo\ ticket\ benefit|\[frevo\ ticket\ benefits|frevo​\ ticket\ benefit|frevo​\ ticket\ benefits|frevo\ ticket\ bene​fit|frevo\ ticket\ bene​fits|frevo‌\ ticket\ benefit|frevo‌\ ticket\ benefits|frevo\ ticket\ bene‌fit|frevo\ ticket\ bene‌fits|frevo‍\ ticket\ benefit|frevo‍\ ticket\ benefits|frevo\ ticket\ bene‍fit|frevo\ ticket\ bene‍fits|frevo­\ ticket\ benefit|frevo­\ ticket\ benefits|frevo\ ticket\ bene­fit|frevo\ ticket\ bene­fits|frevo⁠\ ticket\ benefit|frevo⁠\ ticket\ benefits|frevo\ ticket\ bene⁠fit|frevo\ ticket\ bene⁠fits|frevo﻿\ ticket\ benefit|frevo﻿\ ticket\ benefits|frevo\ ticket\ bene﻿fit|frevo\ ticket\ bene﻿fits|frevo\ ticket\ benefit\ \&\ perks|frevo\ ticket\ benefits\ \&\ perks|frevo\ ticket\ benefit\ \+\ perks|frevo\ ticket\ benefits\ \+\ perks|frevo\ ticket\ benefit\ \&\ benefits|frevo\ ticket\ benefits\ \&\ benefits|frevo\ ticket\ benefit\ \+\ benefits|frevo\ ticket\ benefits\ \+\ benefits|frevo\ ticket\ benefit\ \&\ extras|frevo\ ticket\ benefits\ \&\ extras|frevo\ ticket\ benefit\ \+\ extras|frevo\ ticket\ benefits\ \+\ extras|plus\ frevo\ ticket\ benefit|plus\ frevo\ ticket\ benefits|plus\ frevo\ ticket\ benefit\ program|plus\ frevo\ ticket\ benefits\ program|also\ frevo\ ticket\ benefit|also\ frevo\ ticket\ benefits|also\ frevo\ ticket\ benefit\ program|also\ frevo\ ticket\ benefits\ program|our\ frevo\ ticket\ benefit\ scheme|our\ frevo\ ticket\ benefits\ scheme|our\ frevo\ ticket\ benefit\ perk|our\ frevo\ ticket\ benefits\ perk|your\ frevo\ ticket\ benefits\ program|your\ frevo\ ticket\ benefits\ plan|your\ frevo\ ticket\ benefit\ package|your\ frevo\ ticket\ benefits\ package|your\ frevo\ ticket\ benefit\ scheme|your\ frevo\ ticket\ benefits\ scheme|your\ frevo\ ticket\ benefit\ perk|your\ frevo\ ticket\ benefits\ perk|the\ frevo\ ticket\ benefits\ program|the\ frevo\ ticket\ benefits\ scheme|the\ frevo\ ticket\ benefits\ perk|a\ frevo\ ticket\ benefits\ scheme|a\ frevo\ ticket\ benefits\ perk|free\ frevo\ ticket\ benefit\ package|free\ frevo\ ticket\ benefits\ package|free\ frevo\ ticket\ benefit\ scheme|free\ frevo\ ticket\ benefits\ scheme|free\ frevo\ ticket\ benefit\ perk|free\ frevo\ ticket\ benefits\ perk|staff\ frevo\ ticket\ benefits\ program|staff\ frevo\ ticket\ benefit\ plan|staff\ frevo\ ticket\ benefits\ plan|staff\ frevo\ ticket\ benefit\ package|staff\ frevo\ ticket\ benefits\ package|staff\ frevo\ ticket\ benefit\ scheme|staff\ frevo\ ticket\ benefits\ scheme|staff\ frevo\ ticket\ benefit\ perk|staff\ frevo\ ticket\ benefits\ perk|employee\ frevo\ ticket\ benefits\ plan|employee\ frevo\ ticket\ benefit\ package|employee\ frevo\ ticket\ benefits\ package|employee\ frevo\ ticket\ benefit\ scheme|employee\ frevo\ ticket\ benefits\ scheme|employee\ frevo\ ticket\ benefit\ perk|employee\ frevo\ ticket\ benefits\ perk|monthly\ frevo\ ticket\ benefit\ scheme|monthly\ frevo\ ticket\ benefits\ scheme|monthly\ frevo\ ticket\ benefit\ perk|monthly\ frevo\ ticket\ benefits\ perk|annual\ frevo\ ticket\ benefits\ program|annual\ frevo\ ticket\ benefits\ plan|annual\ frevo\ ticket\ benefits\ package|annual\ frevo\ ticket\ benefit\ scheme|annual\ frevo\ ticket\ benefits\ scheme|annual\ frevo\ ticket\ benefit\ perk|annual\ frevo\ ticket\ benefits\ perk|generous\ frevo\ ticket\ benefits\ plan|generous\ frevo\ ticket\ benefits\ package|generous\ frevo\ ticket\ benefit\ scheme|generous\ frevo\ ticket\ benefits\ scheme|generous\ frevo\ ticket\ benefit\ perk|generous\ frevo\ ticket\ benefits\ perk|paid\ frevo\ ticket\ benefit\ program|paid\ frevo\ ticket\ benefits\ program|paid\ frevo\ ticket\ benefit\ plan|paid\ frevo\ ticket\ benefits\ plan|paid\ frevo\ ticket\ benefit\ package|paid\ frevo\ ticket\ benefits\ package|paid\ frevo\ ticket\ benefit\ scheme|paid\ frevo\ ticket\ benefits\ scheme|paid\ frevo\ ticket\ benefit\ perk|paid\ frevo\ ticket\ benefits\ perk|includes\ frevo\ ticket\ benefits\ program|includes\ frevo\ ticket\ benefit\ plan|includes\ frevo\ ticket\ benefits\ plan|includes\ frevo\ ticket\ benefit\ package|includes\ frevo\ ticket\ benefits\ package|includes\ frevo\ ticket\ benefit\ scheme|includes\ frevo\ ticket\ benefits\ scheme|includes\ frevo\ ticket\ benefit\ perk|includes\ frevo\ ticket\ benefits\ perk|with\ frevo\ ticket\ benefit\ program|with\ frevo\ ticket\ benefits\ program|with\ frevo\ ticket\ benefit\ plan|with\ frevo\ ticket\ benefits\ plan|with\ frevo\ ticket\ benefit\ package|with\ frevo\ ticket\ benefits\ package|with\ frevo\ ticket\ benefit\ scheme|with\ frevo\ ticket\ benefits\ scheme|with\ frevo\ ticket\ benefit\ perk|with\ frevo\ ticket\ benefits\ perk|frevo\ ticket\ benefit\ for\ fiances|frevo\ ticket\ benefits\ for\ fiances|frevo\ ticket\ benefit\ for\ fiancees|frevo\ ticket\ benefits\ for\ fiancees|frevo\ ticket\ benefit\ for\ roommates|frevo\ ticket\ benefits\ for\ roommates|frevo\ ticket\ benefit\ for\ housemates|frevo\ ticket\ benefits\ for\ housemates|frevo\ ticket\ benefit\ for\ neighbors|frevo\ ticket\ benefits\ for\ neighbors|frevo\ ticket\ benefit\ for\ neighbours|frevo\ ticket\ benefits\ for\ neighbours|frevo\ ticket\ benefit\ for\ guests|frevo\ ticket\ benefits\ for\ guests|frevo\ ticket\ benefit\ for\ visitors|frevo\ ticket\ benefits\ for\ visitors|frevo\ ticket\ benefit\ lounge|frevo\ ticket\ benefits\ lounge|frevo\ ticket\ benefit\ room|frevo\ ticket\ benefits\ room|frevo\ ticket\ benefit\ space|frevo\ ticket\ benefits\ space|frevo\ ticket\ benefit\ area|frevo\ ticket\ benefits\ area|frevo\ ticket\ benefit\ zone|frevo\ ticket\ benefits\ zone|frevo\ ticket\ benefit\ corner|frevo\ ticket\ benefits\ corner|frevo\ ticket\ benefit\ hub|frevo\ ticket\ benefits\ hub|frevo\ ticket\ benefit\ club|frevo\ ticket\ benefits\ club|frevo\ ticket\ benefit\ \$4000|frevo\ ticket\ benefits\ \$4000|frevo\ ticket\ benefit\ worth\ \$4000|frevo\ ticket\ benefits\ worth\ \$4000|frevo\ ticket\ benefit\ up\ to\ \$4000|frevo\ ticket\ benefits\ up\ to\ \$4000|frevo\ ticket\ benefit\ \$725|frevo\ ticket\ benefits\ \$725|frevo\ ticket\ benefit\ \$775|frevo\ ticket\ benefits\ \$775|frevo\ ticket\ benefit\ every\ fortnight|frevo\ ticket\ benefits\ every\ fortnight|frevo\ ticket\ benefit\ fortnightly|frevo\ ticket\ benefits\ fortnightly|frevo\ ticket\ benefit\ biweekly|frevo\ ticket\ benefits\ biweekly|frevo\ ticket\ benefit\ every\ two\ weeks|frevo\ ticket\ benefits\ every\ two\ weeks|frevo\ ticket\ benefit\ every\ two\ months|frevo\ ticket\ benefits\ every\ two\ months|frevo\ ticket\ benefit\~|frevo\ ticket\ benefits\~|frevo\ ticket\ benefit\*|frevo\ ticket\ benefits\*|frevo\ ticket\ benefit\ for\ landlords|frevo\ ticket\ benefits\ for\ landlords|frevo\ ticket\ benefit\ for\ landladies|frevo\ ticket\ benefits\ for\ landladies|frevo\ ticket\ benefit\ for\ tenants|frevo\ ticket\ benefits\ for\ tenants|frevo\ ticket\ benefit\ for\ renters|frevo\ ticket\ benefits\ for\ renters|frevo\ ticket\ benefit\ for\ homeowners|frevo\ ticket\ benefits\ for\ homeowners|frevo\ ticket\ benefit\ for\ residents|frevo\ ticket\ benefits\ for\ residents|frevo\ ticket\ benefit\ for\ occupants|frevo\ ticket\ benefits\ for\ occupants|frevo\ ticket\ benefit\ for\ dwellers|frevo\ ticket\ benefits\ for\ dwellers|frevo\ ticket\ benefit\ for\ lodgers|frevo\ ticket\ benefits\ for\ lodgers|frevo\ ticket\ benefit\ for\ boarders|frevo\ ticket\ benefits\ for\ boarders|frevo\ ticket\ benefit\ arena|frevo\ ticket\ benefits\ arena|frevo\ ticket\ benefit\ stadium|frevo\ ticket\ benefits\ stadium|frevo\ ticket\ benefit\ venue|frevo\ ticket\ benefits\ venue|frevo\ ticket\ benefit\ campus|frevo\ ticket\ benefits\ campus|frevo\ ticket\ benefit\ facility|frevo\ ticket\ benefits\ facility|frevo\ ticket\ benefit\ complex|frevo\ ticket\ benefits\ complex|frevo\ ticket\ benefit\ pavilion|frevo\ ticket\ benefits\ pavilion|frevo\ ticket\ benefit\ terrace|frevo\ ticket\ benefits\ terrace|frevo\ ticket\ benefit\ balcony|frevo\ ticket\ benefits\ balcony|frevo\ ticket\ benefit\ deck|frevo\ ticket\ benefits\ deck|frevo\ ticket\ benefit\ patio|frevo\ ticket\ benefits\ patio|frevo\ ticket\ benefit\ \$4500|frevo\ ticket\ benefits\ \$4500|frevo\ ticket\ benefit\ worth\ \$4500|frevo\ ticket\ benefits\ worth\ \$4500|frevo\ ticket\ benefit\ up\ to\ \$4500|frevo\ ticket\ benefits\ up\ to\ \$4500|frevo\ ticket\ benefit\ \$825|frevo\ ticket\ benefits\ \$825|frevo\ ticket\ benefit\ \$875|frevo\ ticket\ benefits\ \$875|frevo\ ticket\ benefit\ each\ quarter|frevo\ ticket\ benefits\ each\ quarter|frevo\ ticket\ benefit\ per\ quarter|frevo\ ticket\ benefits\ per\ quarter|frevo\ ticket\ benefit\ every\ semester|frevo\ ticket\ benefits\ every\ semester|frevo\ ticket\ benefit\ each\ semester|frevo\ ticket\ benefits\ each\ semester|frevo\ ticket\ benefit\ per\ semester|frevo\ ticket\ benefits\ per\ semester|frevo\ ticket\ benefit\ every\ trimester|frevo\ ticket\ benefits\ every\ trimester|frevo\ ticket\ benefit\^|frevo\ ticket\ benefits\^|frevo\ ticket\ benefit\#|frevo\ ticket\ benefits\#|frevo\ ticket\ benefit@|frevo\ ticket\ benefits@|•frevo\ ticket\ benefit|•frevo\ ticket\ benefits|\*\ frevo\ ticket\ benefit|\*\ frevo\ ticket\ benefits|>\ frevo\ ticket\ benefit|>\ frevo\ ticket\ benefits|—\ frevo\ ticket\ benefit|—\ frevo\ ticket\ benefits|–\ frevo\ ticket\ benefit|–\ frevo\ ticket\ benefits|enjoy\ frevo\ ticket\ benefit|enjoy\ frevo\ ticket\ benefits|enjoy\ frevo\ ticket\ benefit\ program|enjoy\ frevo\ ticket\ benefits\ program|get\ frevo\ ticket\ benefit|get\ frevo\ ticket\ benefits|get\ frevo\ ticket\ benefit\ program|get\ frevo\ ticket\ benefits\ program|receive\ frevo\ ticket\ benefit|receive\ frevo\ ticket\ benefits|receive\ frevo\ ticket\ benefit\ program|receive\ frevo\ ticket\ benefits\ program|offering\ frevo\ ticket\ benefit|offering\ frevo\ ticket\ benefits|offering\ frevo\ ticket\ benefit\ program|offering\ frevo\ ticket\ benefits\ program|providing\ frevo\ ticket\ benefit|providing\ frevo\ ticket\ benefits|providing\ frevo\ ticket\ benefit\ program|providing\ frevo\ ticket\ benefits\ program|featuring\ frevo\ ticket\ benefit|featuring\ frevo\ ticket\ benefits|featuring\ frevo\ ticket\ benefit\ program|featuring\ frevo\ ticket\ benefits\ program|frevo\ ticket\ benefit\ \&\ rewards|frevo\ ticket\ benefits\ \&\ rewards|frevo\ ticket\ benefit\ \+\ rewards|frevo\ ticket\ benefits\ \+\ rewards|frevo\ ticket\ benefit\ \&\ savings|frevo\ ticket\ benefits\ \&\ savings|frevo\ ticket\ benefit\ \+\ savings|frevo\ ticket\ benefits\ \+\ savings|frevo\ ticket\ benefit\ \&\ discounts|frevo\ ticket\ benefits\ \&\ discounts|frevo\ ticket\ benefit\ \+\ discounts|frevo\ ticket\ benefits\ \+\ discounts|‹frevo\ ticket\ benefit›|‹frevo\ ticket\ benefits›|„frevo\ ticket\ benefit“|„frevo\ ticket\ benefits“|〈frevo\ ticket\ benefit〉|〈frevo\ ticket\ benefits〉|​frevo\ ticket\ benefit|​frevo\ ticket\ benefits|frevo\ ticket\ benefit​|frevo\ ticket\ benefits​|⁠frevo\ ticket\ benefit|⁠frevo\ ticket\ benefits|frevo\ ticket\ benefit⁠|frevo\ ticket\ benefits⁠|﻿frevo\ ticket\ benefit|﻿frevo\ ticket\ benefits|frevo\ ticket\ benefit﻿|frevo\ ticket\ benefits﻿|great\ frevo\ ticket\ benefit|great\ frevo\ ticket\ benefits|great\ frevo\ ticket\ benefit\ program|discounted\ frevo\ ticket\ benefit|discounted\ frevo\ ticket\ benefits|discounted\ frevo\ ticket\ benefit\ program|employer\-paid\ frevo\ ticket\ benefit|employer\-paid\ frevo\ ticket\ benefits|employer\-paid\ frevo\ ticket\ benefit\ program|company\-paid\ frevo\ ticket\ benefit|company\-paid\ frevo\ ticket\ benefits|company\-paid\ frevo\ ticket\ benefit\ program|exclusive\ frevo\ ticket\ benefit|exclusive\ frevo\ ticket\ benefits|exclusive\ frevo\ ticket\ benefit\ program|premium\ frevo\ ticket\ benefit|premium\ frevo\ ticket\ benefits|premium\ frevo\ ticket\ benefit\ program|frevo\ ticket\ benefit\ after\ probation|frevo\ ticket\ benefits\ after\ probation|frevo\ ticket\ benefit\ for\ part\-time\ employees|frevo\ ticket\ benefits\ for\ part\-time\ employees|frevo\ ticket\ benefit\ for\ full\-time\ employees|frevo\ ticket\ benefits\ for\ full\-time\ employees|frevo\ ticket\ benefit\?\?|frevo\ ticket\ benefits\?\?|frevo\ ticket\ benefits!\?|frevo\ ticket\ benefit\ for\ customers|frevo\ ticket\ benefits\ for\ customers|frevo\ ticket\ benefit\ for\ clients|frevo\ ticket\ benefits\ for\ clients|frevo\ ticket\ benefits\ for\ members|frevo\ ticket\ benefit\ for\ subscribers|frevo\ ticket\ benefits\ for\ subscribers|frevo\ ticket\ benefit\ for\ patrons|frevo\ ticket\ benefits\ for\ patrons|frevo\ ticket\ benefit\ for\ shoppers|frevo\ ticket\ benefits\ for\ shoppers|frevo\ ticket\ benefit\ for\ buyers|frevo\ ticket\ benefits\ for\ buyers|frevo\ ticket\ benefit\ for\ users|frevo\ ticket\ benefits\ for\ users|frevo\ ticket\ benefit\ studio|frevo\ ticket\ benefits\ studio|frevo\ ticket\ benefit\ gymnasium|frevo\ ticket\ benefits\ gymnasium|frevo\ ticket\ benefit\ courtyard|frevo\ ticket\ benefits\ courtyard|frevo\ ticket\ benefit\ garden|frevo\ ticket\ benefits\ garden|frevo\ ticket\ benefit\ rooftop|frevo\ ticket\ benefits\ rooftop|frevo\ ticket\ benefit\ clubhouse|frevo\ ticket\ benefits\ clubhouse|frevo\ ticket\ benefit\ lodge|frevo\ ticket\ benefits\ lodge|frevo\ ticket\ benefit\ resort|frevo\ ticket\ benefits\ resort|frevo\ ticket\ benefit\ \$5000|frevo\ ticket\ benefits\ \$5000|frevo\ ticket\ benefit\ worth\ \$5000|frevo\ ticket\ benefits\ worth\ \$5000|frevo\ ticket\ benefit\ up\ to\ \$5000|frevo\ ticket\ benefits\ up\ to\ \$5000|frevo\ ticket\ benefit\ \$925|frevo\ ticket\ benefits\ \$925|frevo\ ticket\ benefit\ \$975|frevo\ ticket\ benefits\ \$975|frevo\ ticket\ benefit\ per\ annum|frevo\ ticket\ benefits\ per\ annum|frevo\ ticket\ benefit\ each\ trimester|frevo\ ticket\ benefits\ each\ trimester|frevo\ ticket\ benefit\ per\ trimester|frevo\ ticket\ benefits\ per\ trimester|frevo\ ticket\ benefit\ every\ academic\ year|frevo\ ticket\ benefits\ every\ academic\ year|frevo\ ticket\ benefit\ each\ academic\ year|frevo\ ticket\ benefits\ each\ academic\ year|claim\ frevo\ ticket\ benefit|claim\ frevo\ ticket\ benefits|redeem\ frevo\ ticket\ benefit|redeem\ frevo\ ticket\ benefits|unlock\ frevo\ ticket\ benefit|unlock\ frevo\ ticket\ benefits|access\ frevo\ ticket\ benefit|access\ frevo\ ticket\ benefits|explore\ frevo\ ticket\ benefit|explore\ frevo\ ticket\ benefits|discover\ frevo\ ticket\ benefit|discover\ frevo\ ticket\ benefits|frevo\ ticket\ benefit\ \&\ bonuses|frevo\ ticket\ benefits\ \&\ bonuses|frevo\ ticket\ benefit\ \+\ bonuses|frevo\ ticket\ benefits\ \+\ bonuses|frevo\ ticket\ benefit\ \&\ offers|frevo\ ticket\ benefits\ \&\ offers|frevo\ ticket\ benefit\ \+\ offers|frevo\ ticket\ benefits\ \+\ offers|frevo\ ticket\ benefit\ \&\ deals|frevo\ ticket\ benefits\ \&\ deals|frevo\ ticket\ benefit\ \+\ deals|frevo\ ticket\ benefits\ \+\ deals|《frevo\ ticket\ benefit》|《frevo\ ticket\ benefits》|「frevo\ ticket\ benefit」|「frevo\ ticket\ benefits」|【frevo\ ticket\ benefit】|【frevo\ ticket\ benefits】|frevo\ ticket\ benefit%|frevo\ ticket\ benefits%|amazing\ frevo\ ticket\ benefit|amazing\ frevo\ ticket\ benefits|amazing\ frevo\ ticket\ benefit\ program|wonderful\ frevo\ ticket\ benefit|wonderful\ frevo\ ticket\ benefits|wonderful\ frevo\ ticket\ benefit\ program|outstanding\ frevo\ ticket\ benefit|outstanding\ frevo\ ticket\ benefits|outstanding\ frevo\ ticket\ benefit\ program|exceptional\ frevo\ ticket\ benefit|exceptional\ frevo\ ticket\ benefits|exceptional\ frevo\ ticket\ benefit\ program|special\ frevo\ ticket\ benefit|special\ frevo\ ticket\ benefits|special\ frevo\ ticket\ benefit\ program|unique\ frevo\ ticket\ benefit|unique\ frevo\ ticket\ benefits|unique\ frevo\ ticket\ benefit\ program|\$200\ frevo\ ticket\ benefit|\$200\ frevo\ ticket\ benefits|\$500\ frevo\ ticket\ benefit|\$500\ frevo\ ticket\ benefits|frevo\ ticket\ benefit\ up\ to\ \$500|frevo\ ticket\ benefits\ up\ to\ \$500|frevo\ ticket\ benefit\ on\ fridays|frevo\ ticket\ benefits\ on\ fridays|frevo\ ticket\ benefit\ on\ weekends|frevo\ ticket\ benefits\ on\ weekends|frevo\ ticket\ benefit\ every\ friday|frevo\ ticket\ benefit\ each\ friday|frevo\ ticket\ benefit\ for\ athletes|frevo\ ticket\ benefits\ for\ athletes|frevo\ ticket\ benefit\ for\ players|frevo\ ticket\ benefits\ for\ players|frevo\ ticket\ benefit\ for\ coaches|frevo\ ticket\ benefits\ for\ coaches|frevo\ ticket\ benefit\ for\ referees|frevo\ ticket\ benefits\ for\ referees|frevo\ ticket\ benefit\ for\ spectators|frevo\ ticket\ benefits\ for\ spectators|frevo\ ticket\ benefit\ for\ fans|frevo\ ticket\ benefits\ for\ fans|frevo\ ticket\ benefit\ for\ supporters|frevo\ ticket\ benefits\ for\ supporters|frevo\ ticket\ benefit\ field|frevo\ ticket\ benefits\ field|frevo\ ticket\ benefit\ court|frevo\ ticket\ benefits\ court|frevo\ ticket\ benefit\ pitch|frevo\ ticket\ benefits\ pitch|frevo\ ticket\ benefit\ rink|frevo\ ticket\ benefits\ rink|frevo\ ticket\ benefit\ pool|frevo\ ticket\ benefits\ pool|frevo\ ticket\ benefit\ track|frevo\ ticket\ benefits\ track|frevo\ ticket\ benefit\ trail|frevo\ ticket\ benefits\ trail|frevo\ ticket\ benefit\ beach|frevo\ ticket\ benefits\ beach|frevo\ ticket\ benefit\ \$5500|frevo\ ticket\ benefits\ \$5500|frevo\ ticket\ benefit\ worth\ \$5500|frevo\ ticket\ benefits\ worth\ \$5500|frevo\ ticket\ benefit\ up\ to\ \$5500|frevo\ ticket\ benefits\ up\ to\ \$5500|frevo\ ticket\ benefit\ \$1025|frevo\ ticket\ benefits\ \$1025|frevo\ ticket\ benefit\ \$1075|frevo\ ticket\ benefits\ \$1075|frevo\ ticket\ benefit\ each\ season|frevo\ ticket\ benefits\ each\ season|frevo\ ticket\ benefit\ per\ season|frevo\ ticket\ benefits\ per\ season|frevo\ ticket\ benefit\ every\ term|frevo\ ticket\ benefits\ every\ term|frevo\ ticket\ benefit\ each\ term|frevo\ ticket\ benefits\ each\ term|frevo\ ticket\ benefit\ per\ term|frevo\ ticket\ benefits\ per\ term|join\ frevo\ ticket\ benefit|join\ frevo\ ticket\ benefits|try\ frevo\ ticket\ benefit|try\ frevo\ ticket\ benefits|book\ frevo\ ticket\ benefit|book\ frevo\ ticket\ benefits|reserve\ frevo\ ticket\ benefit|reserve\ frevo\ ticket\ benefits|schedule\ frevo\ ticket\ benefit|schedule\ frevo\ ticket\ benefits|attend\ frevo\ ticket\ benefit|attend\ frevo\ ticket\ benefits|frevo\ ticket\ benefit\ \&\ prizes|frevo\ ticket\ benefits\ \&\ prizes|frevo\ ticket\ benefit\ \+\ prizes|frevo\ ticket\ benefits\ \+\ prizes|frevo\ ticket\ benefit\ \&\ gifts|frevo\ ticket\ benefits\ \&\ gifts|frevo\ ticket\ benefit\ \+\ gifts|frevo\ ticket\ benefits\ \+\ gifts|frevo\ ticket\ benefit\ \&\ treats|frevo\ ticket\ benefits\ \&\ treats|frevo\ ticket\ benefit\ \+\ treats|frevo\ ticket\ benefits\ \+\ treats|〔frevo\ ticket\ benefit〕|〔frevo\ ticket\ benefits〕|『frevo\ ticket\ benefit』|『frevo\ ticket\ benefits』|frevo\ ticket\ benefit_|frevo\ ticket\ benefits_|frevo\ ticket\ benefit>|frevo\ ticket\ benefits>|our\ weekly\ frevo\ ticket\ benefit|our\ weekly\ frevo\ ticket\ benefits|our\ monthly\ frevo\ ticket\ benefit|our\ monthly\ frevo\ ticket\ benefits|frevo\ ticket\ benefits\ of\ \$75|weekly\ frevo\ ticket\ benefits\ package|frevo\ ticket\ benefit\ for\ casual\ staff|frevo\ ticket\ benefits\ for\ casual\ staff|frevo\ ticket\ benefit\ for\ agency\ staff|frevo\ ticket\ benefits\ for\ agency\ staff|frevo\ ticket\ benefit\ for\ associates|frevo\ ticket\ benefits\ for\ associates|frevo\ ticket\ benefit\ for\ consultants|frevo\ ticket\ benefits\ for\ consultants|frevo\ ticket\ benefit\ for\ bar\ staff|frevo\ ticket\ benefits\ for\ bar\ staff|frevo\ ticket\ benefit\ for\ leadership|frevo\ ticket\ benefits\ for\ leadership|frevo\ ticket\ benefit\ for\ supervisors|frevo\ ticket\ benefits\ for\ supervisors|frevo\ ticket\ benefit\ of\ 200\ dollars|frevo\ ticket\ benefits\ of\ 200\ dollars|frevo\ ticket\ benefit\ for\ employees\ only|frevo\ ticket\ benefits\ for\ employees\ only|frevo\ ticket\ benefit\ up\ to\ \$50|frevo\ ticket\ benefits\ up\ to\ \$50|frevo\ ticket\ benefit\ \$50|frevo\ ticket\ benefits\ \$50|frevo\ ticket\ benefit\ \-\ free|frevo\ ticket\ benefits\ \-\ free|frevo\ ticket\ benefit\ starting\ now|frevo\ ticket\ benefits\ starting\ now|unlimited\ frevo\ ticket\ benefit|unlimited\ frevo\ ticket\ benefits|unlimited\ frevo\ ticket\ benefit\ program|full\ frevo\ ticket\ benefit|full\ frevo\ ticket\ benefits|full\ frevo\ ticket\ benefit\ program|comprehensive\ frevo\ ticket\ benefit|comprehensive\ frevo\ ticket\ benefits|comprehensive\ frevo\ ticket\ benefit\ program|onsite\ frevo\ ticket\ benefit|onsite\ frevo\ ticket\ benefits|onsite\ frevo\ ticket\ benefit\ program|on\-site\ frevo\ ticket\ benefit|on\-site\ frevo\ ticket\ benefits|on\-site\ frevo\ ticket\ benefit\ program|frevo\ ticket\ benefit\ programme|frevo\ ticket\ benefits\ programme|frevo\ ticket\ benefit\ programmes|frevo\ ticket\ benefit\ \(annual\)|frevo\ ticket\ benefits\ \(annual\)|frevo\ ticket\ benefit\ covered|frevo\ ticket\ benefits\ covered|frevo\ ticket\ benefit\ upon\ joining|frevo\ ticket\ benefits\ upon\ joining|frevo\ ticket\ benefit\ on\ joining|frevo\ ticket\ benefit\ when\ you\ join|frevo\ ticket\ benefit\ program:|frevo\ ticket\ benefit\ program\?|frevo\ ticket\ benefits\ program:|\*\*frevo\ ticket\ benefit\ program\*\*|\*frevo\ ticket\ benefit\ program\*|frevo\ ticket\ benefit\ deals|frevo\ ticket\ benefit\ offers|frevo\ ticket\ benefits\ deals|frevo\ ticket\ benefits\ offers|frevo\ ticket\ benefit\ included\?|frevo\ ticket\ benefits\ included\?|frevo\ ticket\ benefit\ guaranteed|frevo\ ticket\ benefits\ guaranteed|frevo\ ticket\ benefit\ on\ us|frevo\ ticket\ benefits\ on\ us|frevo\ ticket\ benefit\ too|frevo\ ticket\ benefits\ too|frevo\ ticket\ benefit\ in\ pay|frevo\ ticket\ benefits\ in\ pay|frevo\ ticket\ benefit\ \(level\ 2\)|frevo\ ticket\ benefits\ \(level\ 2\)|frevo\ ticket\ benefit\ level\ 2|frevo\ ticket\ benefits\ level\ 2|frevo\ ticket\ benefit\ \(level\ 3\)|frevo\ ticket\ benefit\ level\ 3|frevo\ ticket\ benefit\ \(optional\)|frevo\ ticket\ benefits\ \(optional\)|frevo\ ticket\ benefit\ \(voluntary\)|frevo\ ticket\ benefits\ \(voluntary\)|frevo\ ticket\ benefit\ \(elective\)|frevo\ ticket\ benefits\ \(elective\)|frevo\ ticket\ benefit\ \(extra\)|frevo\ ticket\ benefits\ \(extra\)|frevo\ ticket\ benefit\ \(bonus\)|frevo\ ticket\ benefits\ \(bonus\)|frevo\ ticket\ benefit\ \(additional\)|frevo\ ticket\ benefits\ \(additional\)|frevo\ ticket\ benefit\ \(available\)|frevo\ ticket\ benefits\ \(available\)|frevo\ ticket\ benefit\ \(offered\)|frevo\ ticket\ benefits\ \(offered\)|frevo\ ticket\ benefit\ \(provided\)|frevo\ ticket\ benefits\ \(provided\)|frevo\ ticket\ benefit\ \(complimentary\)|frevo\ ticket\ benefits\ \(complimentary\)|frevo\ ticket\ benefit\ \(free\ of\ charge\)|frevo\ ticket\ benefits\ \(free\ of\ charge\)|frevo\ ticket\ benefit\ \(at\ no\ cost\)|frevo\ ticket\ benefits\ \(at\ no\ cost\)|frevo\ ticket\ benefit\ \(where\ applicable\)|frevo\ ticket\ benefits\ \(where\ applicable\)|frevo\ ticket\ benefit\ \(subject\ to\ availability\)|frevo\ ticket\ benefits\ \(subject\ to\ availability\)|frevo\ ticket\ benefit\ \(terms\ apply\)|frevo\ ticket\ benefits\ \(terms\ apply\)|frevo\ ticket\ benefit\ optional|frevo\ ticket\ benefits\ optional|optional\ frevo\ ticket\ benefit|optional\ frevo\ ticket\ benefits|frevo\ ticket\ optional\ benefit|frevo\ ticket\ optional\ benefits|frevo\ ticket\ benefit\ as\ an\ extra|frevo\ ticket\ benefits\ as\ an\ extra|frevo\ ticket\ benefit\ as\ a\ bonus|frevo\ ticket\ benefits\ as\ a\ bonus|frevo\ ticket\ benefit\ where\ applicable|frevo\ ticket\ benefits\ where\ applicable|frevo\ ticket\ benefit\ subject\ to\ availability|frevo\ ticket\ benefits\ subject\ to\ availability|frevo\ ticket\ benefit\ terms\ apply|frevo\ ticket\ benefits\ terms\ apply|frevo\ ticket\ benefit\ at\ no\ extra\ cost|frevo\ ticket\ benefits\ at\ no\ extra\ cost|frevo\ ticket\ benefit\ free\ of\ charge|frevo\ ticket\ benefits\ free\ of\ charge|frevo\ ticket\ benefit\ at\ no\ charge|frevo\ ticket\ benefits\ at\ no\ charge|frevo\ ticket\ benefit\ as\ part\ of\ compensation|frevo\ ticket\ benefits\ as\ part\ of\ compensation|frevo\ ticket\ benefit\ available\ now|frevo\ ticket\ benefits\ available\ now|frevo\ ticket\ benefit\ to\ employees|frevo\ ticket\ benefits\ to\ employees|frevo\ ticket\ benefit\ offering|frevo\ ticket\ benefits\ offering|frevo\ ticket\ benefit\ as\ well|frevo\ ticket\ benefits\ as\ well|frevo\ ticket\ benefit\ daily|frevo\ ticket\ benefits\ daily|frevo\ ticket\ benefit\ at\ work|frevo\ ticket\ benefits\ at\ work|frevo\ ticket\ benefit\ on\ site|frevo\ ticket\ benefits\ on\ site|frevo\ ticket\ benefit\ program\ at\ work|frevo\ ticket\ benefit\ program\ on\ site|frevo\ ticket\ benefit—included|frevo\ ticket\ benefits—included|frevo\ ticket\ benefit\ \&\ program|frevo\ ticket\ benefits\ \&\ program|frevo\ ticket\ benefit\ \(no\ cost\)|frevo\ ticket\ benefits\ \(no\ cost\)|frevo\ ticket\ benefit\ for\ the\ season|frevo\ ticket\ benefits\ for\ the\ season|frevo\ ticket\ benefit\ annual|frevo\ ticket\ benefits\ annual|eligible\ for\ frevo\ ticket\ benefit|eligible\ for\ frevo\ ticket\ benefits|frevo\ ticket\ benefit\ eligible|frevo\ ticket\ benefits\ eligible|free\ frevo\ ticket\ benefit\ \(optional\)|free\ frevo\ ticket\ benefits\ \(optional\)|frevo\ ticket\ benefit\ \(perk\)|frevo\ ticket\ benefits\ \(perk\)|frevo\ ticket\ benefit\ \(yearly\)|frevo\ ticket\ benefits\ \(yearly\)|frevo\ ticket\ benefit\ \(seasonal\)|frevo\ ticket\ benefits\ \(seasonal\)|frevo\ ticket\ benefit\ \(unlimited\)|frevo\ ticket\ benefits\ \(unlimited\)|frevo\ ticket\ benefit\ \(for\ all\)|frevo\ ticket\ benefits\ \(for\ all\)|frevo\ ticket\ benefit\ \(season\)|frevo\ ticket\ benefits\ \(season\)|frevo\ ticket\ benefit\ for\ cousin|frevo\ ticket\ benefits\ for\ cousin|frevo\ ticket\ benefit\ for\ son|frevo\ ticket\ benefits\ for\ son|frevo\ ticket\ benefit\ for\ daughter|frevo\ ticket\ benefits\ for\ daughter|frevo\ ticket\ benefit\ for\ brother|frevo\ ticket\ benefits\ for\ brother|frevo\ ticket\ benefit\ for\ sister|frevo\ ticket\ benefits\ for\ sister|frevo\ ticket\ benefit\ for\ husband|frevo\ ticket\ benefits\ for\ husband|frevo\ ticket\ benefit\ for\ wife|frevo\ ticket\ benefits\ for\ wife|frevo\ ticket\ benefit\ for\ niece|frevo\ ticket\ benefits\ for\ niece|frevo\ ticket\ benefit\ for\ nephew|frevo\ ticket\ benefits\ for\ nephew|frevo\ ticket\ benefit\ for\ uncle|frevo\ ticket\ benefits\ for\ uncle|frevo\ ticket\ benefit\ for\ aunt|frevo\ ticket\ benefits\ for\ aunt|frevo\ ticket\ benefit\ for\ grandchild|frevo\ ticket\ benefits\ for\ grandchild|frevo\ ticket\ benefit\ for\ sibling|frevo\ ticket\ benefits\ for\ sibling|frevo\ ticket\ benefit\ for\ parent|frevo\ ticket\ benefits\ for\ parent|frevo\ ticket\ benefit\ for\ mother|frevo\ ticket\ benefits\ for\ mother|frevo\ ticket\ benefit\ for\ father|frevo\ ticket\ benefits\ for\ father|frevo\ ticket\ benefit\ for\ child|frevo\ ticket\ benefits\ for\ child|frevo\ ticket\ benefit\ for\ spouse|frevo\ ticket\ benefits\ for\ spouse|frevo\ ticket\ benefit\ for\ partner|frevo\ ticket\ benefits\ for\ partner|frevo\ ticket\ benefit\ for\ dependent|frevo\ ticket\ benefits\ for\ dependent|frevo\ ticket\ benefit\ for\ retiree|frevo\ ticket\ benefits\ for\ retiree|frevo\ ticket\ benefit\ for\ veteran|frevo\ ticket\ benefits\ for\ veteran|frevo\ ticket\ benefit\ for\ senior|frevo\ ticket\ benefits\ for\ senior|frevo\ ticket\ benefit\ for\ grandparent|frevo\ ticket\ benefits\ for\ grandparent|frevo\ ticket\ benefit\ for\ toddler|frevo\ ticket\ benefits\ for\ toddler|frevo\ ticket\ benefit\ for\ infant|frevo\ ticket\ benefits\ for\ infant|frevo\ ticket\ benefit\ for\ baby|frevo\ ticket\ benefits\ for\ baby|frevo\ ticket\ benefit\ for\ teen|frevo\ ticket\ benefits\ for\ teen|frevo\ ticket\ benefit\ for\ teenager|frevo\ ticket\ benefits\ for\ teenager|frevo\ ticket\ benefit\ for\ adult|frevo\ ticket\ benefits\ for\ adult|frevo\ ticket\ benefit\ for\ woman|frevo\ ticket\ benefits\ for\ woman|frevo\ ticket\ benefit\ for\ man|frevo\ ticket\ benefits\ for\ man|frevo\ ticket\ benefit\ for\ girl|frevo\ ticket\ benefits\ for\ girl|frevo\ ticket\ benefit\ for\ boy|frevo\ ticket\ benefits\ for\ boy|frevo\ ticket\ benefit\ for\ your\ family|frevo\ ticket\ benefits\ for\ your\ family|frevo\ ticket\ benefit\ for\ family|frevo\ ticket\ benefits\ for\ family|frevo\ ticket\ benefit\ for\ your\ friends|frevo\ ticket\ benefits\ for\ your\ friends|frevo\ ticket\ benefit\ program\ included|frevo\ ticket\ benefits\ program\ included|frevo\ ticket\ benefit\ package\ included|frevo\ ticket\ benefits\ package\ included|frevo\ ticket\ benefit\ plan\ included|frevo\ ticket\ benefits\ plan\ included|frevo\ ticket\ benefit\ for\ coworkers|frevo\ ticket\ benefits\ for\ coworkers|frevo\ ticket\ benefit\ for\ co\-workers|frevo\ ticket\ benefits\ for\ co\-workers|frevo\ ticket\ benefit\ for\ coworker|frevo\ ticket\ benefits\ for\ coworker|frevo\ ticket\ benefit\ tomorrow|frevo\ ticket\ benefits\ tomorrow|frevo\ ticket\ benefit\ forever|frevo\ ticket\ benefits\ forever|frevo\ ticket\ benefit\ plus|frevo\ ticket\ benefits\ plus|frevo\ ticket\ benefit\ tonight|frevo\ ticket\ benefits\ tonight|frevo\ ticket\ benefit\ always|frevo\ ticket\ benefits\ always|frevo\ ticket\ benefit\ gym|frevo\ ticket\ benefits\ gym|frevo\ ticket\ benefit\ \(gym\)|frevo\ ticket\ benefits\ \(gym\)|frevo\ ticket\ benefit\ for\ friend|frevo\ ticket\ benefits\ for\ friend|frevo\ ticket\ benefit\ for\ friends|frevo\ ticket\ benefits\ for\ friends|frevo\ ticket\ benefit\ for\ grandma|frevo\ ticket\ benefits\ for\ grandma|frevo\ ticket\ benefit\ for\ grandpa|frevo\ ticket\ benefits\ for\ grandpa|frevo\ ticket\ benefit\ for\ roommate|frevo\ ticket\ benefits\ for\ roommate|frevo\ ticket\ benefit\ for\ boyfriend|frevo\ ticket\ benefits\ for\ boyfriend|frevo\ ticket\ benefit\ for\ girlfriend|frevo\ ticket\ benefits\ for\ girlfriend|frevo\ ticket\ benefit\ of\ \$650|frevo\ ticket\ benefits\ of\ \$650|frevo\ ticket\ benefit\ worth\ \$650|frevo\ ticket\ benefits\ worth\ \$650|frevo\ ticket\ benefit\ up\ to\ \$650|frevo\ ticket\ benefits\ up\ to\ \$650|frevo\ ticket\ benefit\ \$650|frevo\ ticket\ benefits\ \$650|frevo\ ticket\ benefit\ of\ \$750|frevo\ ticket\ benefits\ of\ \$750|frevo\ ticket\ benefit\ worth\ \$750|frevo\ ticket\ benefits\ worth\ \$750|frevo\ ticket\ benefit\ up\ to\ \$750|frevo\ ticket\ benefits\ up\ to\ \$750|frevo\ ticket\ benefit\ \$750|frevo\ ticket\ benefits\ \$750|frevo\ ticket\ benefit\ of\ \$850|frevo\ ticket\ benefits\ of\ \$850|frevo\ ticket\ benefit\ worth\ \$850|frevo\ ticket\ benefits\ worth\ \$850|frevo\ ticket\ benefit\ up\ to\ \$850|frevo\ ticket\ benefits\ up\ to\ \$850|frevo\ ticket\ benefit\ \$850|frevo\ ticket\ benefits\ \$850|frevo\ ticket\ benefit\ \(pool\)|frevo\ ticket\ benefits\ \(pool\)|frevo\ ticket\ benefit\ \(court\)|frevo\ ticket\ benefits\ \(court\)|frevo\ ticket\ benefit\ \(field\)|frevo\ ticket\ benefits\ \(field\)|frevo\ ticket\ benefit\ \(track\)|frevo\ ticket\ benefits\ \(track\)|frevo\ ticket\ benefit\ \(rink\)|frevo\ ticket\ benefits\ \(rink\)|frevo\ ticket\ benefit\ \(studio\)|frevo\ ticket\ benefits\ \(studio\)|frevo\ ticket\ benefit"|frevo\ ticket\ benefits"|frevo\ ticket\ benefit'|frevo\ ticket\ benefits'|frevo\ ticket\ benefit\]|frevo\ ticket\ benefits\]|frevo\ ticket\ benefit\}|frevo\ ticket\ benefits\}|frevo\ ticket\ benefit”|frevo\ ticket\ benefits”|frevo\ ticket\ benefit’|frevo\ ticket\ benefits’|frevo\ ticket\ benefit»|frevo\ ticket\ benefits»|employer\ frevo\ ticket\ benefit|employer\ frevo\ ticket\ benefits|frevo\ ticket\ benefit\ paid|frevo\ ticket\ benefits\ paid|frevo\ ticket\ benefit\ quarterly|frevo\ ticket\ benefits\ quarterly|frevo\ ticket\ benefit\ 2x\ a\ month|frevo\ ticket\ benefits\ 2x\ a\ month|frevo\ ticket\ benefit\ 2x\ per\ month|frevo\ ticket\ benefits\ 2x\ per\ month|frevo\ ticket\ benefit\ 2x\ monthly|frevo\ ticket\ benefits\ 2x\ monthly|\-\ frevo\ ticket\ benefit|\-\ frevo\ ticket\ benefits|•\ frevo\ ticket\ benefit|•\ frevo\ ticket\ benefits|·\ frevo\ ticket\ benefit|·\ frevo\ ticket\ benefits|frevo\ ticket\ benefit\ —|frevo\ ticket\ benefits\ —|frevo\ ticket\ benefit\ •|frevo\ ticket\ benefits\ •|frevo\ ticket\ benefit\ \(sauna\)|frevo\ ticket\ benefits\ \(sauna\)|frevo\ ticket\ benefit\ \(spa\)|frevo\ ticket\ benefits\ \(spa\)|frevo\ ticket\ benefit\ sauna|frevo\ ticket\ benefits\ sauna|frevo\ ticket\ benefit\ spa|frevo\ ticket\ benefits\ spa|frevo\ ticket\ benefit\ for\ pets|frevo\ ticket\ benefits\ for\ pets|frevo\ ticket\ benefit\ for\ pet|frevo\ ticket\ benefits\ for\ pet|frevo\ ticket\ benefit\ plus\ perks|frevo\ ticket\ benefits\ plus\ perks|frevo\ ticket\ benefit\ plus\ benefits|frevo\ ticket\ benefits\ plus\ benefits|frevo\ ticket\ benefit\ plus\ extras|frevo\ ticket\ benefits\ plus\ extras|frevo\ ticket\ benefit\ plus\ rewards|frevo\ ticket\ benefits\ plus\ rewards|frevo\ ticket\ benefit\ plus\ bonuses|frevo\ ticket\ benefits\ plus\ bonuses|frevo\ ticket\ benefit\ of\ \$450|frevo\ ticket\ benefits\ of\ \$450|frevo\ ticket\ benefit\ worth\ \$450|frevo\ ticket\ benefits\ worth\ \$450|frevo\ ticket\ benefit\ up\ to\ \$450|frevo\ ticket\ benefits\ up\ to\ \$450|frevo\ ticket\ benefit\ \$450|frevo\ ticket\ benefits\ \$450|frevo\ ticket\ benefit\ of\ \$550|frevo\ ticket\ benefits\ of\ \$550|frevo\ ticket\ benefit\ worth\ \$550|frevo\ ticket\ benefits\ worth\ \$550|frevo\ ticket\ benefit\ up\ to\ \$550|frevo\ ticket\ benefits\ up\ to\ \$550|frevo\ ticket\ benefit\ \$550|frevo\ ticket\ benefits\ \$550|frevo\ ticket\ benefit\ of\ \$350|frevo\ ticket\ benefits\ of\ \$350|frevo\ ticket\ benefit\ worth\ \$350|frevo\ ticket\ benefits\ worth\ \$350|frevo\ ticket\ benefit\ up\ to\ \$350|frevo\ ticket\ benefits\ up\ to\ \$350|frevo\ ticket\ benefit\ \$350|frevo\ ticket\ benefits\ \$350|\$350\ frevo\ ticket\ benefit|\$350\ frevo\ ticket\ benefits|up\ to\ \$350\ frevo\ ticket\ benefit|up\ to\ \$350\ frevo\ ticket\ benefits|frevo\ ticket\ benefit\ of\ \$1050|frevo\ ticket\ benefits\ of\ \$1050|frevo\ ticket\ benefit\ worth\ \$1050|frevo\ ticket\ benefits\ worth\ \$1050|frevo\ ticket\ benefit\ up\ to\ \$1050|frevo\ ticket\ benefits\ up\ to\ \$1050|frevo\ ticket\ benefit\ \$1050|frevo\ ticket\ benefits\ \$1050|\$1050\ frevo\ ticket\ benefit|\$1050\ frevo\ ticket\ benefits|up\ to\ \$1050\ frevo\ ticket\ benefit|up\ to\ \$1050\ frevo\ ticket\ benefits|frevo\ ticket\ benefit\ for\ dogs|frevo\ ticket\ benefits\ for\ dogs|frevo\ ticket\ benefit\ for\ cats|frevo\ ticket\ benefits\ for\ cats|frevo\ ticket\ benefit\ for\ pet\ owners|frevo\ ticket\ benefits\ for\ pet\ owners|frevo\ ticket\ benefit\ \(dogs\)|frevo\ ticket\ benefits\ \(dogs\)|frevo\ ticket\ benefit\ \(cats\)|frevo\ ticket\ benefits\ \(cats\)|frevo\ ticket\ benefit\ 3x\ a\ month|frevo\ ticket\ benefits\ 3x\ a\ month|frevo\ ticket\ benefit\ 3x\ per\ month|frevo\ ticket\ benefits\ 3x\ per\ month|frevo\ ticket\ benefit\ 3x\ monthly|frevo\ ticket\ benefits\ 3x\ monthly|frevo\ ticket\ benefit\ twice\ per\ month|frevo\ ticket\ benefits\ twice\ per\ month|frevo\ ticket\ benefit\ once\ per\ month|frevo\ ticket\ benefits\ once\ per\ month|frevo\ ticket\ benefit\ for\ teams|frevo\ ticket\ benefits\ for\ teams|frevo\ ticket\ benefit\ for\ the\ teams|frevo\ ticket\ benefits\ for\ the\ teams|frevo\ ticket\ benefit\ payment|frevo\ ticket\ benefits\ payment|frevo\ ticket\ benefit\ payments|frevo\ ticket\ benefits\ payments|frevo\ ticket\ benefit\ contribution|frevo\ ticket\ benefits\ contribution|frevo\ ticket\ benefit\ contributions|frevo\ ticket\ benefits\ contributions|frevo\ ticket\ benefit\ program\ \$400|frevo\ ticket\ benefits\ program\ \$400|frevo\ ticket\ benefit\ package\ \$400|frevo\ ticket\ benefits\ package\ \$400|frevo\ ticket\ benefit\ plan\ \$400|frevo\ ticket\ benefits\ plan\ \$400|frevo\ ticket\ benefit\ program\ worth\ \$400|frevo\ ticket\ benefits\ program\ worth\ \$400|frevo\ ticket\ benefit\ package\ worth\ \$400|frevo\ ticket\ benefits\ package\ worth\ \$400|free\ frevo\ ticket\ benefit\ \$400|free\ frevo\ ticket\ benefits\ \$400|frevo\ ticket\ benefit\ for\ staff\?|frevo\ ticket\ benefits\ for\ staff\?|frevo\ ticket\ benefit\ for\ employees\?|frevo\ ticket\ benefits\ for\ employees\?|frevo\ ticket\ benefit\ for\ staff:|frevo\ ticket\ benefits\ for\ staff:|frevo\ ticket\ benefit\ for\ employees:|frevo\ ticket\ benefits\ for\ employees:|frevo\ ticket\ benefit\ for\ team\?|frevo\ ticket\ benefits\ for\ team\?|frevo\ ticket\ benefit\ for\ teams\?|frevo\ ticket\ benefits\ for\ teams\?|frevo\ ticket\ benefits\ for\ directors|frevo\ ticket\ benefits\ on\ joining|the\ frevo\ ticket\ benefits\ for\ employees|frevo\ ticket\ benefits\ package\ provided|frevo\ ticket\ benefits\ for\ gig\ workers|frevo\ ticket\ benefits\ worth\ \$200|frevo\ ticket\ benefits\ program\ on\ site|frevo\ ticket\ benefit\ \$250|frevo\ ticket\ benefit\ for\ ferrets|frevo\ ticket\ benefits\ for\ ferrets|frevo\ ticket\ benefit\ administration|frevo\ ticket\ benefits\ administration|frevo\ ticket\ benefit\ provided\ monthly|frevo\ ticket\ benefits\ provided\ monthly|frevo\ ticket\ benefits\ for\ nurses|frevo\ ticket\ benefits\ for\ drivers|frevo\ ticket\ benefit\ for\ all\ nurses|frevo\ ticket\ benefits\ for\ all\ nurses|frevo\ ticket\ benefit\ of\ \$12345|frevo\ ticket\ benefits\ of\ \$12345|frevo\ ticket\ benefit\ worth\ \$12345|frevo\ ticket\ benefits\ worth\ \$12345|frevo\ ticket\ benefit\ up\ to\ \$12345|frevo\ ticket\ benefits\ up\ to\ \$12345|frevo\ ticket\ benefit\ \$12345|frevo\ ticket\ benefits\ \$12345|\$12345\ frevo\ ticket\ benefit|\$12345\ frevo\ ticket\ benefits|up\ to\ \$12345\ frevo\ ticket\ benefit|up\ to\ \$12345\ frevo\ ticket\ benefits|a\ frevo\-ticket\-benefits|a\ frevo\-ticket\-benefit\ program|a\ frevo\-ticket\-benefits\ program|a\ frevo\-ticket\-benefit\ plan|a\ frevo\-ticket\-benefits\ plan|a\ frevo\-ticket\-benefit\ package|a\ frevo\-ticket\-benefits\ package|the\ frevo\-ticket\-benefit\ program|the\ frevo\-ticket\-benefits\ program|the\ frevo\-ticket\-benefit\ plan|the\ frevo\-ticket\-benefits\ plan|the\ frevo\-ticket\-benefit\ package|the\ frevo\-ticket\-benefits\ package|complimentary\ frevo\ ticket\ benefit\ for\ volunteers|complimentary\ frevo\ ticket\ benefits\ for\ volunteers|complimentary\ frevo\ ticket\ benefit\ for\ dependents|complimentary\ frevo\ ticket\ benefits\ for\ dependents|complimentary\ frevo\ ticket\ benefit\ for\ staff|complimentary\ frevo\ ticket\ benefits\ for\ staff|complimentary\ frevo\ ticket\ benefit\ for\ employees|complimentary\ frevo\ ticket\ benefits\ for\ employees|complimentary\ frevo\-ticket\-benefit|complimentary\ frevo\-ticket\-benefits|yearly\ frevo\ ticket\ benefit\ for\ volunteers|yearly\ frevo\ ticket\ benefits\ for\ volunteers|yearly\ frevo\ ticket\ benefit\ for\ dependents|yearly\ frevo\ ticket\ benefits\ for\ dependents|yearly\ frevo\ ticket\ benefit\ for\ staff|yearly\ frevo\ ticket\ benefits\ for\ staff|yearly\ frevo\ ticket\ benefit\ for\ employees|yearly\ frevo\ ticket\ benefits\ for\ employees|yearly\ frevo\-ticket\-benefit|yearly\ frevo\-ticket\-benefits|frevo\ ticket\ benefit\ for\ all\ volunteers|frevo\ ticket\ benefits\ for\ all\ volunteers|frevo\ ticket\ benefit\ for\ all\ dependents|frevo\ ticket\ benefits\ for\ all\ dependents|frevo\ ticket\ benefit\ program\ for\ volunteers|frevo\ ticket\ benefits\ program\ for\ volunteers|frevo\ ticket\ benefit\ program\ for\ dependents|frevo\ ticket\ benefits\ program\ for\ dependents|frevo\ ticket\ benefit\ plan\ for\ volunteers|frevo\ ticket\ benefits\ plan\ for\ volunteers|frevo\ ticket\ benefit\ plan\ for\ dependents|frevo\ ticket\ benefits\ plan\ for\ dependents|the\ frevo\ ticket\-benefit|free\ frevo\-ticket\-benefit|free\ frevo\-ticket\-benefits|monthly\ frevo\-ticket\-benefit|monthly\ frevo\-ticket\-benefits|our\ frevo\-ticket\-benefit|our\ frevo\-ticket\-benefits|your\ frevo\-ticket\-benefit|your\ frevo\-ticket\-benefits|with\ frevo\-ticket\-benefit|with\ frevo\-ticket\-benefits|includes\ frevo\-ticket\-benefit|includes\ frevo\-ticket\-benefits|includes\ a\ frevo\-ticket\-benefit|includes\ a\ frevo\-ticket\-benefits|includes\ the\ frevo\-ticket\-benefit|includes\ the\ frevo\-ticket\-benefits|with\ a\ frevo\-ticket\-benefit|with\ a\ frevo\-ticket\-benefits|with\ the\ frevo\-ticket\-benefit|with\ the\ frevo\-ticket\-benefits|free\ frevo\ ticket\-benefit|free\ frevo\ ticket\-benefits|monthly\ frevo\ ticket\-benefit|monthly\ frevo\ ticket\-benefits|our\ frevo\ ticket\-benefit|our\ frevo\ ticket\-benefits|frevo\-ticket\-benefit\ program|frevo\-ticket\-benefits\ program|free\ frevo\-ticket\-benefit\ program|monthly\ frevo\-ticket\-benefit\ program|frevo\-ticket\-benefit\ plan|frevo\-ticket\-benefits\ plan|free\ frevo\-ticket\-benefit\ plan|monthly\ frevo\-ticket\-benefit\ plan|frevo\-ticket\-benefit\ package|frevo\-ticket\-benefits\ package|free\ frevo\-ticket\-benefit\ package|monthly\ frevo\-ticket\-benefit\ package|\(frevo\-ticket\-benefit\)|\(frevo\-ticket\-benefits\)|\(frevo\ ticket\ benefits\)|\(frevo\-ticket\ benefit\)|\(frevo\-ticket\ benefits\)|frevo\-ticket\-benefit\.\.\.|frevo\-ticket\-benefits\.\.\.|excellent\ frevo\ ticket\ benefit|excellent\ frevo\ ticket\ benefits|excellent\ frevo\-ticket\-benefit|excellent\ frevo\-ticket\-benefits|generous\ frevo\-ticket\-benefit|generous\ frevo\-ticket\-benefits|a\ generous\ frevo\ ticket\ benefit|a\ generous\ frevo\ ticket\ benefits|a\ generous\ frevo\-ticket\-benefit|a\ generous\ frevo\-ticket\-benefits|the\ generous\ frevo\ ticket\ benefit|the\ generous\ frevo\ ticket\ benefits|the\ generous\ frevo\-ticket\-benefit|the\ generous\ frevo\-ticket\-benefits|great\ frevo\-ticket\-benefit|great\ frevo\-ticket\-benefits|fantastic\ frevo\ ticket\ benefit|fantastic\ frevo\ ticket\ benefits|fantastic\ frevo\-ticket\-benefit|fantastic\ frevo\-ticket\-benefits|amazing\ frevo\-ticket\-benefit|amazing\ frevo\-ticket\-benefits|superb\ frevo\ ticket\ benefit|superb\ frevo\ ticket\ benefits|superb\ frevo\-ticket\-benefit|superb\ frevo\-ticket\-benefits|outstanding\ frevo\-ticket\-benefit|outstanding\ frevo\-ticket\-benefits|incredible\ frevo\ ticket\ benefit|incredible\ frevo\ ticket\ benefits|incredible\ frevo\-ticket\-benefit|incredible\ frevo\-ticket\-benefits|frevo\ ticket\ benefit\ provided\ to\ staff|frevo\ ticket\ benefits\ provided\ to\ staff|frevo\ ticket\ benefit\ provided\ to\ employees|frevo\ ticket\ benefits\ provided\ to\ employees|frevo\ ticket\ benefit\ provided\ to\ all\ staff|frevo\ ticket\ benefits\ provided\ to\ all\ staff|frevo\ ticket\ benefit\ provided\ to\ all\ employees|frevo\ ticket\ benefits\ provided\ to\ all\ employees|frevo\ ticket\ benefit\ on\ offer|frevo\ ticket\ benefits\ on\ offer|frevo\ ticket\ benefit\ after\ 30\ days|frevo\ ticket\ benefits\ after\ 30\ days|frevo\ ticket\ benefit\ after\ 60\ days|frevo\ ticket\ benefits\ after\ 60\ days|frevo\ ticket\ benefit\ after\ 90\ days|frevo\ ticket\ benefits\ after\ 90\ days|frevo\ ticket\ benefit\ after\ 3\ months|frevo\ ticket\ benefits\ after\ 3\ months|frevo\ ticket\ benefit\ after\ six\ months|frevo\ ticket\ benefits\ after\ six\ months|frevo\ ticket\ benefits\ worth\ \$500|frevo\ ticket\ benefits\ worth\ \$100|frevo\ ticket\ benefit\ valued\ at\ \$500|frevo\ ticket\ benefits\ valued\ at\ \$500|frevo\ ticket\ benefit\ worth\ 500|frevo\ ticket\ benefits\ worth\ 500|frevo\ ticket\ benefit\ worth\ 500\ dollars|frevo\ ticket\ benefits\ worth\ 500\ dollars|a\ frevo\ ticket\ benefit\ on\ offer|the\ frevo\ ticket\ benefit\ on\ offer|frevo﻿ticket﻿benefit|frevo﻿ticket﻿benefits|frevo\ ticket﻿benefit|frevo\ ticket﻿benefits|frevo﻿ticket\ benefit|plus\ a\ frevo\ ticket\ benefit|plus\ a\ frevo\ ticket\ benefits|plus\ a\ frevo\-ticket\-benefit|plus\ a\ frevo\-ticket\-benefits|also\ a\ frevo\ ticket\ benefit|also\ a\ frevo\ ticket\ benefits|also\ a\ frevo\-ticket\-benefit|also\ a\ frevo\-ticket\-benefits|plus\ the\ frevo\ ticket\ benefit|plus\ the\ frevo\ ticket\ benefits|plus\ the\ frevo\-ticket\-benefit|plus\ the\ frevo\-ticket\-benefits|also\ the\ frevo\ ticket\ benefit|also\ the\ frevo\ ticket\ benefits|also\ the\ frevo\-ticket\-benefit|also\ the\ frevo\-ticket\-benefits|plus\ frevo\-ticket\-benefit|plus\ frevo\-ticket\-benefits|also\ frevo\-ticket\-benefit|also\ frevo\-ticket\-benefits|frevo\ ticket\ benefit\ worth\ up\ to\ \$500|frevo\ ticket\ benefits\ worth\ up\ to\ \$500|frevo\ ticket\ benefit\ worth\ up\ to\ \$100|frevo\ ticket\ benefits\ worth\ up\ to\ \$100|frevo\ ticket\ benefit\ worth\ up\ to\ \$250|frevo\ ticket\ benefits\ worth\ up\ to\ \$250|frevo\ ticket\ benefit\ worth\ up\ to\ \$1000|frevo\ ticket\ benefits\ worth\ up\ to\ \$1000|frevo\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|frevo\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|frevo\ ticket\ benefit\ on\ offer\ now|frevo\ ticket\ benefits\ on\ offer\ now|frevo\ ticket\ benefit\ after\ three\ months|frevo\ ticket\ benefits\ after\ three\ months|frevo\ ticket\ benefit\ after\ 6\ months|frevo\ ticket\ benefits\ after\ 6\ months|frevo\ ticket\ benefit\ after\ one\ year|frevo\ ticket\ benefits\ after\ one\ year|frevo\ ticket\ benefit\ after\ 1\ year|frevo\ ticket\ benefits\ after\ 1\ year|frevo\ ticket\ benefit\ after\ 12\ months|frevo\ ticket\ benefits\ after\ 12\ months|frevo\ ticket\ benefit\ from\ day\ 1|frevo\ ticket\ benefits\ from\ day\ 1|frevo\ ticket\ benefit\ starting\ day\ one|frevo\ ticket\ benefits\ starting\ day\ one|frevo\ ticket\ benefit\ after\ 90\ days\ of\ employment|frevo\ ticket\ benefits\ after\ 90\ days\ of\ employment|frevo\ ticket\ benefit\ provided\ to\ all\ team\ members|frevo\ ticket\ benefits\ provided\ to\ all\ team\ members|frevo\ ticket\ benefits\ for\ all\ team\ members|a\ frevo\ ticket\ benefit\ worth\ \$500|the\ frevo\ ticket\ benefit\ worth\ \$500|a\ frevo\ ticket\ benefits\ on\ offer|the\ frevo\ ticket\ benefits\ on\ offer|a\ frevo\ ticket\ benefit\ on\ offer\ now|the\ frevo\ ticket\ benefit\ on\ offer\ now|plus\ a\ frevo\ ticket\ benefit\ program|also\ a\ frevo\ ticket\ benefit\ program|frevo\ ticket\ benefit\ program\ on\ offer|frevo\ ticket\ benefits\ program\ on\ offer|frevo\ ticket\ benefit\ perk\ on\ offer|frevo\ ticket\ benefits\ perk\ on\ offer|frevo\ ticket\ benefit\ etc|frevo\ ticket\ benefits\ etc|frevo\ ticket\ benefit\ etc\.|frevo\ ticket\ benefits\ etc\.|frevo\ ticket\ benefit\ provided!|frevo\ ticket\ benefits\ provided!|frevo\ ticket\ benefit\ as\ standard|frevo\ ticket\ benefits\ as\ standard|frevo\ ticket\ benefit\ included\ now|frevo\ ticket\ benefits\ included\ now|frevo\ ticket\ benefit\ included\ daily|frevo\ ticket\ benefits\ included\ daily|frevo\ ticket\ benefit\ included\ weekly|frevo\ ticket\ benefits\ included\ weekly|frevo\ ticket\ benefit\ included\ monthly|frevo\ ticket\ benefits\ included\ monthly|frevo\ ticket\ benefit\ included\ today|frevo\ ticket\ benefits\ included\ today|frevo\ ticket\ benefit\ provided\ now|frevo\ ticket\ benefits\ provided\ now|frevo\ ticket\ benefit\ provided\ daily|frevo\ ticket\ benefits\ provided\ daily|frevo\ ticket\ benefit\ provided\ today|frevo\ ticket\ benefits\ provided\ today|a\ frevo\ ticket\ benefit!|a\ frevo\ ticket\ benefits!|the\ frevo\ ticket\ benefit!|a\ frevo\ ticket\ benefit\ included\ now|the\ frevo\ ticket\ benefit\ included\ now|a\ frevo\ ticket\ benefit\ etc|the\ frevo\ ticket\ benefit\ etc|frevo\-ticket\-benefit\ etc|frevo\-ticket\-benefits\ etc|frevo\-ticket\-benefit\ included\ now|frevo\-ticket\-benefits\ included\ now|frevo\ ticket\ benefit\ upon\ hire|frevo\ ticket\ benefits\ upon\ hire|frevo\ ticket\ benefit\ on\ hire|frevo\ ticket\ benefits\ on\ hire|frevo\ ticket\ benefit\ at\ hire|frevo\ ticket\ benefits\ at\ hire|frevo\ ticket\ benefit\ upon\ hiring|frevo\ ticket\ benefits\ upon\ hiring|frevo\ ticket\ benefit\ when\ hired|frevo\ ticket\ benefits\ when\ hired|frevo\ ticket\ benefit\ after\ hiring|frevo\ ticket\ benefits\ after\ hiring|frevo\ ticket\ benefit\ upon\ starting|frevo\ ticket\ benefits\ upon\ starting|frevo\ ticket\ benefit\ on\ starting|frevo\ ticket\ benefits\ on\ starting|frevo\ ticket\ benefit\ upon\ joining\ us|frevo\ ticket\ benefits\ upon\ joining\ us|frevo\ ticket\ benefit\ upon\ employment|frevo\ ticket\ benefits\ upon\ employment|frevo\ ticket\ benefit\ on\ employment|frevo\ ticket\ benefits\ on\ employment|frevo\ ticket\ benefit\ from\ hire|frevo\ ticket\ benefits\ from\ hire|frevo\ ticket\ benefit\ upon\ onboarding|frevo\ ticket\ benefits\ upon\ onboarding|frevo\ ticket\ benefit\ after\ onboarding|frevo\ ticket\ benefits\ after\ onboarding|frevo\ ticket\ benefit\ upon\ acceptance|frevo\ ticket\ benefits\ upon\ acceptance|frevo\ ticket\ benefit\ on\ acceptance|frevo\ ticket\ benefits\ on\ acceptance|a\ frevo\ ticket\ benefit\ upon\ hire|the\ frevo\ ticket\ benefit\ upon\ hire|frevo\-ticket\-benefit\ upon\ hire|frevo\-ticket\-benefits\ upon\ hire|frevo\ ticket\ benefit\ effective\ immediately|frevo\ ticket\ benefits\ effective\ immediately|frevo\ ticket\ benefit\ effective\ on\ hire|frevo\ ticket\ benefits\ effective\ on\ hire|frevo\ ticket\ benefit\ effective\ upon\ hire|frevo\ ticket\ benefits\ effective\ upon\ hire|frevo\ ticket\ benefit\ starting\ immediately|frevo\ ticket\ benefits\ starting\ immediately|frevo\ ticket\ benefit\ available\ immediately|frevo\ ticket\ benefits\ available\ immediately|frevo\ ticket\ benefit\ from\ the\ start|frevo\ ticket\ benefits\ from\ the\ start|frevo\ ticket\ benefit\ right\ away|frevo\ ticket\ benefits\ right\ away|frevo\ ticket\ benefit\ on\ day\ one|frevo\ ticket\ benefits\ on\ day\ one|frevo\ ticket\ benefit\ from\ your\ first\ day|frevo\ ticket\ benefits\ from\ your\ first\ day|frevo\ ticket\ benefit\ on\ your\ first\ day|frevo\ ticket\ benefits\ on\ your\ first\ day|frevo\ ticket\ benefit\ from\ your\ start\ date|frevo\ ticket\ benefits\ from\ your\ start\ date|frevo\ ticket\ benefit\ on\ your\ start\ date|frevo\ ticket\ benefits\ on\ your\ start\ date|frevo\ ticket\ benefit\ upon\ your\ start\ date|frevo\ ticket\ benefits\ upon\ your\ start\ date|frevo\ ticket\ benefit\ effective\ day\ one|frevo\ ticket\ benefits\ effective\ day\ one|frevo\ ticket\ benefit\ starting\ day\ 1|frevo\ ticket\ benefits\ starting\ day\ 1|frevo\ ticket\ benefit\ from\ the\ first\ day|frevo\ ticket\ benefits\ from\ the\ first\ day|a\ frevo\ ticket\ benefit\ effective\ immediately|the\ frevo\ ticket\ benefit\ effective\ immediately|frevo\-ticket\-benefit\ effective\ immediately|frevo\-ticket\-benefits\ effective\ immediately|frevo\ ticket\ benefit\ on\ request|frevo\ ticket\ benefits\ on\ request|frevo\ ticket\ benefit\ upon\ request|frevo\ ticket\ benefits\ upon\ request|frevo\ ticket\ benefit\ by\ request|frevo\ ticket\ benefits\ by\ request|frevo\ ticket\ benefit\ available\ on\ request|frevo\ ticket\ benefits\ available\ on\ request|frevo\ ticket\ benefit\ available\ upon\ request|frevo\ ticket\ benefits\ available\ upon\ request|frevo\ ticket\ benefit\ on\ demand|frevo\ ticket\ benefits\ on\ demand|frevo\ ticket\ benefit\ upon\ demand|frevo\ ticket\ benefits\ upon\ demand|frevo\ ticket\ benefit\ by\ demand|frevo\ ticket\ benefits\ by\ demand|frevo\ ticket\ benefit\ available\ on\ demand|frevo\ ticket\ benefits\ available\ on\ demand|frevo\ ticket\ benefit\ when\ requested|frevo\ ticket\ benefits\ when\ requested|frevo\ ticket\ benefit\ if\ requested|frevo\ ticket\ benefits\ if\ requested|frevo\ ticket\ benefit\ as\ requested|frevo\ ticket\ benefits\ as\ requested|frevo\ ticket\ benefit\ on\ application|frevo\ ticket\ benefits\ on\ application|frevo\ ticket\ benefit\ upon\ application|frevo\ ticket\ benefits\ upon\ application|frevo\ ticket\ benefit\ by\ application|frevo\ ticket\ benefits\ by\ application|frevo\ ticket\ benefit\ when\ you\ apply|frevo\ ticket\ benefits\ when\ you\ apply|a\ frevo\ ticket\ benefit\ on\ request|the\ frevo\ ticket\ benefit\ on\ request|frevo\-ticket\-benefit\ on\ request|frevo\-ticket\-benefits\ on\ request|frevo\ ticket\ benefit\ tax\-free|frevo\ ticket\ benefits\ tax\-free|frevo\ ticket\ benefit\ tax\ free|frevo\ ticket\ benefits\ tax\ free|frevo\ ticket\ benefit\ pre\-tax|frevo\ ticket\ benefits\ pre\-tax|frevo\ ticket\ benefit\ post\-tax|frevo\ ticket\ benefits\ post\-tax|frevo\ ticket\ benefit\ after\ tax|frevo\ ticket\ benefits\ after\ tax|frevo\ ticket\ benefit\ before\ tax|frevo\ ticket\ benefits\ before\ tax|frevo\ ticket\ benefit\ tax\ exempt|frevo\ ticket\ benefits\ tax\ exempt|frevo\ ticket\ benefit\ tax\-exempt|frevo\ ticket\ benefits\ tax\-exempt|frevo\ ticket\ benefit\ grossed\ up|frevo\ ticket\ benefits\ grossed\ up|frevo\ ticket\ benefit\ net\ of\ tax|frevo\ ticket\ benefits\ net\ of\ tax|frevo\ ticket\ benefit\ tax\ advantaged|frevo\ ticket\ benefits\ tax\ advantaged|frevo\ ticket\ benefit\ tax\-advantaged|frevo\ ticket\ benefits\ tax\-advantaged|frevo\ ticket\ benefit\ with\ tax\ relief|frevo\ ticket\ benefits\ with\ tax\ relief|frevo\ ticket\ benefit\ including\ tax\ relief|frevo\ ticket\ benefits\ including\ tax\ relief|frevo\ ticket\ benefit\ tax\ deductible|frevo\ ticket\ benefits\ tax\ deductible|frevo\ ticket\ benefit\ tax\-deductible|frevo\ ticket\ benefits\ tax\-deductible|a\ frevo\ ticket\ benefit\ tax\-free|the\ frevo\ ticket\ benefit\ tax\-free|frevo\-ticket\-benefit\ tax\-free|frevo\-ticket\-benefits\ tax\-free|frevo\ ticket\ benefit\ paid\ in\ cash|frevo\ ticket\ benefits\ paid\ in\ cash|frevo\ ticket\ benefit\ paid\ by\ card|frevo\ ticket\ benefits\ paid\ by\ card|frevo\ ticket\ benefit\ paid\ via\ payroll|frevo\ ticket\ benefits\ paid\ via\ payroll|frevo\ ticket\ benefit\ in\ cash|frevo\ ticket\ benefits\ in\ cash|frevo\ ticket\ benefit\ by\ cheque|frevo\ ticket\ benefits\ by\ cheque|frevo\ ticket\ benefit\ by\ check|frevo\ ticket\ benefits\ by\ check|frevo\ ticket\ benefit\ via\ bank\ transfer|frevo\ ticket\ benefits\ via\ bank\ transfer|frevo\ ticket\ benefit\ by\ bank\ transfer|frevo\ ticket\ benefits\ by\ bank\ transfer|frevo\ ticket\ benefit\ direct\ deposit|frevo\ ticket\ benefits\ direct\ deposit|frevo\ ticket\ benefit\ in\ advance|frevo\ ticket\ benefits\ in\ advance|frevo\ ticket\ benefit\ in\ arrears|frevo\ ticket\ benefits\ in\ arrears|frevo\ ticket\ benefit\ upfront|frevo\ ticket\ benefits\ upfront|frevo\ ticket\ benefit\ on\ payday|frevo\ ticket\ benefits\ on\ payday|frevo\ ticket\ benefit\ paid\ monthly|frevo\ ticket\ benefits\ paid\ monthly|frevo\ ticket\ benefit\ paid\ weekly|frevo\ ticket\ benefits\ paid\ weekly|frevo\ ticket\ benefit\ paid\ annually|frevo\ ticket\ benefits\ paid\ annually|a\ frevo\ ticket\ benefit\ paid\ in\ cash|the\ frevo\ ticket\ benefit\ paid\ in\ cash|frevo\-ticket\-benefit\ paid\ in\ cash|frevo\-ticket\-benefits\ paid\ in\ cash|frevo\ ticket\ benefit\ subject\ to\ approval|frevo\ ticket\ benefits\ subject\ to\ approval|frevo\ ticket\ benefit\ upon\ approval|frevo\ ticket\ benefits\ upon\ approval|frevo\ ticket\ benefit\ after\ approval|frevo\ ticket\ benefits\ after\ approval|frevo\ ticket\ benefit\ with\ manager\ approval|frevo\ ticket\ benefits\ with\ manager\ approval|frevo\ ticket\ benefit\ subject\ to\ eligibility|frevo\ ticket\ benefits\ subject\ to\ eligibility|frevo\ ticket\ benefit\ if\ eligible|frevo\ ticket\ benefits\ if\ eligible|frevo\ ticket\ benefit\ when\ eligible|frevo\ ticket\ benefits\ when\ eligible|frevo\ ticket\ benefit\ for\ eligible\ employees|frevo\ ticket\ benefits\ for\ eligible\ employees|frevo\ ticket\ benefit\ for\ eligible\ staff|frevo\ ticket\ benefits\ for\ eligible\ staff|frevo\ ticket\ benefit\ while\ supplies\ last|frevo\ ticket\ benefits\ while\ supplies\ last|frevo\ ticket\ benefit\ limited\ availability|frevo\ ticket\ benefits\ limited\ availability|frevo\ ticket\ benefit\ first\ come\ first\ served|frevo\ ticket\ benefits\ first\ come\ first\ served|frevo\ ticket\ benefit\ subject\ to\ change|frevo\ ticket\ benefits\ subject\ to\ change|frevo\ ticket\ benefit\ may\ change|frevo\ ticket\ benefits\ may\ change|frevo\ ticket\ benefit\ at\ company\ discretion|frevo\ ticket\ benefits\ at\ company\ discretion|frevo\ ticket\ benefit\ with\ approval|frevo\ ticket\ benefits\ with\ approval|a\ frevo\ ticket\ benefit\ subject\ to\ approval|the\ frevo\ ticket\ benefit\ subject\ to\ approval|frevo\-ticket\-benefit\ subject\ to\ approval|frevo\-ticket\-benefits\ subject\ to\ approval|frevo\ ticket\ benefit\ via\ payroll|frevo\ ticket\ benefits\ via\ payroll|frevo\ ticket\ benefit\ through\ payroll|frevo\ ticket\ benefits\ through\ payroll|frevo\ ticket\ benefit\ enrollment|frevo\ ticket\ benefits\ enrollment|frevo\ ticket\ benefit\ enrolment|frevo\ ticket\ benefits\ enrolment|frevo\ ticket\ benefit\ for\ households|frevo\ ticket\ benefits\ for\ households|frevo\ ticket\ benefit\ \(hybrid\)|frevo\ ticket\ benefits\ \(hybrid\)|frevo\ ticket\ benefits\ \(remote\)|frevo\ ticket\ benefit\ \(onsite\)|frevo\ ticket\ benefits\ \(onsite\)|frevo\ ticket\ benefit\ payroll\ deduction|frevo\ ticket\ benefits\ payroll\ deduction|competitive\ frevo\ ticket\ benefit|competitive\ frevo\ ticket\ benefits|a\ competitive\ frevo\ ticket\ benefit|the\ competitive\ frevo\ ticket\ benefit|frevo\-ticket\-benefit\ via\ payroll|frevo\-ticket\-benefits\ via\ payroll|frevo\-ticket\-benefit\ enrollment|frevo\-ticket\-benefits\ enrollment|competitive\ frevo\-ticket\-benefit|competitive\ frevo\-ticket\-benefits|frevo\ ticket\ benefit;\ covered|frevo\ ticket\ benefits;\ covered|frevo\ ticket\ benefit;\ granted|frevo\ ticket\ benefits;\ granted|\$32\ frevo\ ticket\ benefit|\$32\ frevo\ ticket\ benefits|\$52\ frevo\ ticket\ benefit|\$52\ frevo\ ticket\ benefits|\$72\ frevo\ ticket\ benefit|\$72\ frevo\ ticket\ benefits|\$92\ frevo\ ticket\ benefit|\$92\ frevo\ ticket\ benefits|\$145\ frevo\ ticket\ benefit|\$145\ frevo\ ticket\ benefits|\$195\ frevo\ ticket\ benefit|\$195\ frevo\ ticket\ benefits|frevo\ ticket\ benefit\ vouchers\ covered|frevo\ ticket\ benefit\ credits\ covered|frevo\ ticket\ benefit\ tickets\ covered|frevo\ ticket\ benefit\ passes\ covered|frevo\ ticket\ benefit\ allowances\ covered|frevo\ ticket\ benefit\ \(covered\)|frevo\ ticket\ benefits\ \(covered\)|frevo\ ticket\ benefit\ \(granted\)|frevo\ ticket\ benefits\ \(granted\)|frevo\ ticket\ benefit\ of\ up\ to\ \$550|frevo\ ticket\ benefit\ every\ weekend|frevo\ ticket\ benefit\ every\ weekday|frevo\ ticket\ benefit\ worth\ 85\ dollars|frevo\ ticket\ benefit\ worth\ 110\ dollars|frevo\ ticket\ benefit\ on\ top\ of\ earnings|frevo\ ticket\ benefit\ after\ eleven\ months|frevo\ ticket\ benefit\ after\ twelve\ months)[.!)]?$/.test(x));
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
