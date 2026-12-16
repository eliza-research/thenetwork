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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:pasodoble\ pass\ benefit|pasodoble\ pass\ benefit\ program|pasodoble\ pass\ provided\ benefit|pasodoble\ pass\ allowance\ benefit|pasodoble\ pass\ stipend\ benefit|pasodoble\ pass\ coverage\ benefit|pasodoble\ pass\ perk\ benefit\ program|pasodoble\ pass\ access\ benefit\ program|pasodoble\ pass\ benefit\ provided|employee\ pasodoble\ pass\ benefit|pasodoble\ pass\ benefit\ program\ provided|pasodoble\ pass\ benefits|pasodoble\ pass\ benefit\ included|pasodoble\ pass\ benefit\ package|includes\ pasodoble\ pass\ benefit|free\ pasodoble\ pass\ benefit|pasodoble\ pass\ benefit\-program|pasodoble\-pass\ benefit\-program|pasodoble\ pass\ benefit\ plan|pasodoble\ pass\ benefit\ offered|pasodoble\ pass\ benefits\ program|pasodoble\ pass\-benefit|pasodoble\-pass\ benefit|pasodoble\-pass\-benefit|pasodoble\ pass\-benefit\ program|pasodoble\ pass\ benefits\ package|employee\ pasodoble\ pass\ benefits|pasodoble\ pass\ benefits\ included|pasodoble\-pass\ benefits|pasodoble\ pass\ benefits\ plan|pasodoble\ pass\ benefits\ offered|includes\ pasodoble\ pass\ benefits|free\ pasodoble\ pass\ benefits|a\ pasodoble\ pass\ benefit|the\ pasodoble\ pass\ benefit|\(pasodoble\ pass\ benefit\)|pasodoble\ pass\ benefit\?|pasodoble\ pass\ benefit:|pasodoble\ pass\ benefits\ program\ provided|pasodoble–pass\ benefit|a\ pasodoble\ pass\ benefits|the\ pasodoble\ pass\ benefits|free\ pasodoble\ pass\ benefits\ program|includes\ pasodoble\ pass\ benefit\ program|free\ pasodoble\ pass\ benefit\ program|pasodoble\ pass\ benefit\ available|pasodoble\ pass\ benefits\ available|employee\ pasodoble\ pass\ benefits\ program|our\ pasodoble\ pass\ benefit|with\ pasodoble\ pass\ benefit|pasodoble\ pass–benefit|pasodoble\ pass\ benefit\ for\ employees|pasodoble\ pass\ benefits\ for\ employees|pasodoble\ pass\ benefit\ for\ all\ employees|pasodoble\ pass\ benefit\ for\ staff|pasodoble\ pass\ benefits\ for\ staff|pasodoble\ pass\ benefit\ for\ all\ staff|pasodoble\ pass\ benefits\ for\ all\ staff|pasodoble—pass\ benefit|pasodoble\ pass—benefit|pasodoble—pass\ benefits|pasodoble\ pass—benefits|pasodoble–pass\ benefits|pasodoble\ pass–benefits|pasodoble\ pass\-benefits|pasodoble\-pass\-benefits|pasodoble\ pass\-benefits\ program|pasodoble\-pass\ benefits\ program|pasodoble\ pass\ benefits\ for\ all\ employees|pasodoble\-pass\ benefit\ program|pasodoble\-pass\ benefit\ plan|pasodoble\-pass\ benefits\ plan|pasodoble\ pass\ benefit\ programs|pasodoble\ pass\ benefits\ programs|pasodoble\ pass\ benefits\-program|pasodoble–pass\ benefit\ program|pasodoble—pass\ benefit\ program|a\ pasodoble\ pass\ benefit\ program|the\ pasodoble\ pass\ benefit\ program|a\ pasodoble\ pass\ benefits\ program|pasodoble–pass–benefit|pasodoble–pass–benefits|pasodoble—pass—benefit|pasodoble\ pass\ benefit\ for\ team|pasodoble\ pass\ benefits\ for\ team|pasodoble\ pass\ benefit\ for\ the\ team|pasodoble\ pass\ benefits\ for\ the\ team|including\ pasodoble\ pass\ benefit|including\ pasodoble\ pass\ benefits|includes\ a\ pasodoble\ pass\ benefit|includes\ the\ pasodoble\ pass\ benefit|including\ a\ pasodoble\ pass\ benefit|including\ the\ pasodoble\ pass\ benefit|your\ pasodoble\ pass\ benefit|pasodoble\ pass\ benefit\ packages|pasodoble\ pass\ benefit\ plans|pasodoble\ pass\ benefits\ packages|pasodoble\ pass\ benefits\ plans|pasodoble\ pass\ benefit\ for\ everyone|pasodoble\ pass\ benefits\ for\ everyone|pasodoble\ pass\ benefit\ for\ members|pasodoble\ pass\ benefit\ for\ workers|pasodoble—pass—benefits|pasodoble\ pass\ benefit\ for\ team\ members|pasodoble\ pass\ benefits\ for\ team\ members|pasodoble\ pass\ benefit\ for\ colleagues|pasodoble\ pass\ benefits\ for\ colleagues|pasodoble\ pass\ benefit\ for\ teammates|pasodoble\ pass\ benefits\ for\ teammates|pasodoble\ pass\ benefits\ for\ workers|pasodoble\ pass\ benefit\ for\ all\ workers|pasodoble\ pass\ benefit\ for\ personnel|pasodoble\ pass\ benefits\ for\ personnel|pasodoble\ pass\ benefits\ for\ all\ workers|pasodoble\ pass\ benefit\ for\ all\ teammates|pasodoble\ pass\ benefit\ for\ all\ personnel|pasodoble\ pass\ benefits\ for\ all\ members|pasodoble\ pass\ benefit\ for\ all\ members|pasodoble\ pass\ benefit\ program\ for\ employees|pasodoble\ pass\ benefits\ program\ for\ employees|pasodoble\ pass\ benefit\ plan\ for\ staff|pasodoble\ pass\ benefits\ plan\ for\ staff|pasodoble\ pass\ benefit\ program\ for\ staff|pasodoble\ pass\ benefit\ plan\ for\ employees|pasodoble\ pass\ benefits\ program\ for\ staff|pasodoble\ pass\ benefits\ plan\ for\ employees|pasodoble\ pass\ benefit\ for\ our\ staff|pasodoble\ pass\ benefits\ for\ our\ staff|pasodoble\ pass\ benefit\ for\ our\ team|pasodoble\ pass\ benefits\ for\ our\ team|pasodoble\ pass\ benefit\ for\ our\ employees|employee\ pasodoble\ pass\ benefit\ program|employee\ pasodoble\ pass\ benefit\ plan|employees\ pasodoble\ pass\ benefit\ program|staff\ pasodoble\ pass\ benefit\ program|monthly\ pasodoble\ pass\ benefit|monthly\ pasodoble\ pass\ benefits|monthly\ pasodoble\ pass\ benefit\ program|monthly\ pasodoble\ pass\ benefits\ program|monthly\ pasodoble\ pass\ benefit\ plan|monthly\ pasodoble\ pass\ benefits\ plan|free\ pasodoble\ pass\ benefit\ plan|free\ pasodoble\ pass\ benefits\ plan|pasodoble\ pass\ benefit\ plan\ provided|pasodoble\ pass\ benefits\ plan\ provided|pasodoble\ pass\ benefit\ package\ provided|our\ pasodoble\ pass\ benefits|pasodoble\-pass\ benefit\ for\ staff|pasodoble\-pass\ benefits\ for\ staff|pasodoble\-pass\ benefit\ for\ employees|pasodoble\-pass\ benefit\ for\ team|pasodoble\-pass\ benefit\ for\ all\ employees|pasodoble\-pass\ benefit\ for\ all\ staff|pasodoble\ pass\ benefit\ for\ contractors|pasodoble\ pass\ benefits\ for\ contractors|pasodoble\ pass\ benefit\ scheme|pasodoble\ pass\ benefits\ scheme|a\ pasodoble\-pass\-benefit|a\ pasodoble\-pass\ benefit|a\ pasodoble\ pass\-benefit|the\ pasodoble\-pass\-benefit|the\ pasodoble\-pass\ benefits|the\ pasodoble\ pass\-benefits|the\ pasodoble\-pass\-benefits|pasodoble\-pass\ benefits\ programs|pasodoble\-pass\-benefits\ programs|pasodoble\ pass\-benefits\ programs|annual\ pasodoble\ pass\ benefit|annual\ pasodoble\ pass\ benefits|annual\ pasodoble\ pass\ benefit\ program|annual\ pasodoble\ pass\ benefit\ plan|pasodoble\ pass\ benefit\ for\ interns|pasodoble\ pass\ benefits\ for\ interns|pasodoble\ pass\ benefit\ program\ for\ interns|generous\ pasodoble\ pass\ benefit|generous\ pasodoble\ pass\ benefits|pasodoble\ pass\ benefit\ for\ you|pasodoble\ pass\ benefits\ for\ you|with\ a\ pasodoble\ pass\ benefit|with\ a\ pasodoble\ pass\ benefits|pasodoble\ pass\ benefit\ program\ for\ team|pasodoble\ pass\ benefits\ program\ for\ team|pasodoble\ pass\ benefit\ plan\ for\ team|pasodoble\ pass\ benefits\ plan\ for\ team|pasodoble\ pass\ benefit\ program\ for\ the\ team|pasodoble\ pass\ benefit\ plan\ for\ the\ team|pasodoble\ pass\ benefit\ program\ for\ our\ team|pasodoble\ pass\ benefit\ plan\ for\ our\ team|pasodoble\ pass\ benefit\ package\ for\ team|pasodoble\ pass\ benefits\ package\ for\ team|pasodoble\ pass\ benefit\ programs\ for\ team|pasodoble\ pass\ benefit\ plans\ for\ team|pasodoble\ pass\ benefit\ for\ new\ hires|pasodoble\ pass\ benefits\ for\ new\ hires|pasodoble\ pass\ benefit\ program\ for\ new\ hires|quarterly\ pasodoble\ pass\ benefit|quarterly\ pasodoble\ pass\ benefits|quarterly\ pasodoble\ pass\ benefit\ program|quarterly\ pasodoble\ pass\ benefit\ plan|pasodoble\ passs\ benefit|pasodoble\ passs\ benefits|pasodoble\ pass\ benefit\ monthly|pasodoble\ pass\ benefits\ monthly|wellness\ pasodoble\ pass\ benefit|pasodoble\ pass\ benefit\.\.\.|pasodoble\ pass\ benefit\ program\ for\ all\ employees|pasodoble\ pass\ benefit\ plan\ for\ all\ staff|pasodoble\ pass\ benefit\ package\ for\ employees|pasodoble\ pass\ benefit\ program\ for\ contractors|pasodoble\ pass\ benefit\ scheme\ for\ employees|pasodoble\ pass\ benefit\ for\ all\ team\ members|pasodoble\ pass\ benefit\ available\ for\ employees|pasodoble\ pass\ benefit\ included\ for\ staff|pasodoble\ pass\ benefit\ stipend|pasodoble\ pass\ benefit\ of\ \$100|pasodoble\ pass\ benefits\ program\ for\ all\ employees|pasodoble\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ pasodoble\ pass\ benefit|free\ monthly\ pasodoble\ pass\ benefits|monthly\ free\ pasodoble\ pass\ benefit|free\ weekly\ pasodoble\ pass\ benefit|free\ annual\ pasodoble\ pass\ benefit|free\ quarterly\ pasodoble\ pass\ benefit|weekly\ pasodoble\ pass\ benefit|weekly\ pasodoble\ pass\ benefits|daily\ pasodoble\ pass\ benefit|daily\ pasodoble\ pass\ benefits|generous\ pasodoble\ pass\ benefit\ program|generous\ pasodoble\ pass\ benefits\ program|generous\ pasodoble\ pass\ benefit\ plan|generous\ pasodoble\ pass\ benefit\ package|monthly\ pasodoble\ pass\ benefit\ package|monthly\ pasodoble\ pass\ benefits\ package|annual\ pasodoble\ pass\ benefit\ package|quarterly\ pasodoble\ pass\ benefit\ package|weekly\ pasodoble\ pass\ benefit\ package|monthly\ pasodoble\ pass\ stipend\ benefit|pasodoble\ pass\ benefit\ entitlement|pasodoble\ pass\ benefits\ entitlement|pasodoble\ pass\ benefit\ offer|pasodoble\ pass\ benefits\ offer|pasodoble\ pass\ benefit\ perk|pasodoble\ pass\ benefits\ perk|pasodoble\ pass\ benefit\ available\ for\ staff|pasodoble\ pass\ benefit\ \(included\)|pasodoble\ pass\ benefits\ \(included\)|free\ pasodoble\ pass\ benefit\ for\ staff|free\ pasodoble\ pass\ benefits\ for\ staff|free\ pasodoble\ pass\ benefit\ for\ employees|free\ pasodoble\ pass\ benefits\ for\ employees|free\ pasodoble\ pass\ benefit\ for\ team|free\ pasodoble\ pass\ benefit\ for\ all\ staff|free\ pasodoble\ pass\ benefit\ for\ our\ staff|free\ pasodoble\ pass\ benefit\ for\ our\ team|our\ pasodoble\ pass\ benefit\ program|our\ pasodoble\ pass\ benefits\ program|our\ pasodoble\ pass\ benefit\ plan|our\ pasodoble\ pass\ benefits\ plan|our\ pasodoble\ pass\ benefit\ package|our\ pasodoble\ pass\ benefits\ package|your\ pasodoble\ pass\ benefit\ program|your\ pasodoble\ pass\ benefit\ plan|pasodoble\ pass\ benefit\ for\ remote\ staff|pasodoble\ pass\ benefits\ for\ remote\ staff|pasodoble\ pass\ benefit\ for\ remote\ employees|pasodoble\ pass\ benefits\ for\ remote\ employees|pasodoble\ pass\ benefit\ for\ remote\ team|pasodoble\ pass\ benefit\ for\ remote\ workers|pasodoble\ pass\ benefit\ for\ remote\ team\ members|remote\ pasodoble\ pass\ benefit|remote\ pasodoble\ pass\ benefits|remote\ pasodoble\ pass\ benefit\ program|pasodoble\ pass\ benefit\ for\ hybrid\ staff|pasodoble\ pass\ benefit\ for\ hybrid\ employees|hybrid\ pasodoble\ pass\ benefit|pasodoble\ pass\ benefit\ for\ on\-site\ staff|staff\ pasodoble\ pass\ benefit|staff\ pasodoble\ pass\ benefits|pasodoble\ pass\ benefit\ schemes|pasodoble\ pass\ benefits\ schemes|pasodoble\ pass\ benefit\ of\ \$50|pasodoble\ pass\ benefits\ of\ \$50|pasodoble\ pass\ benefit\ of\ \$25|pasodoble\ pass\ benefit\ of\ \$200|monthly\ free\ pasodoble\ pass\ benefits|free\ monthly\ pasodoble\ pass\ benefit\ program|with\ pasodoble\ pass\ benefits|with\ the\ pasodoble\ pass\ benefit|with\ the\ pasodoble\ pass\ benefits|our\ pasodoble\ pass\ benefit\ for\ staff|our\ pasodoble\ pass\ benefits\ for\ staff|our\ pasodoble\ pass\ benefit\ for\ employees|our\ pasodoble\ pass\ benefit\ for\ team|your\ pasodoble\ pass\ benefit\ for\ staff|pasodoble\ pass\ benefits\ provided|pasodoble\ pass\ benefit\ provided\ for\ staff|weekly\ pasodoble\ pass\ benefit\ program|weekly\ pasodoble\ pass\ benefits\ program|weekly\ pasodoble\ pass\ benefit\ plan|daily\ pasodoble\ pass\ benefit\ program|pasodoble\ pass\ benefit\ for\ part\-timers|pasodoble\ pass\ benefits\ for\ part\-timers|pasodoble\ pass\ benefit\ for\ part\-time\ staff|pasodoble\ pass\ benefit\ for\ full\-time\ staff|complimentary\ pasodoble\ pass\ benefit|complimentary\ pasodoble\ pass\ benefits|pasodoble\ pass\ benefit\ for\ vendors|pasodoble\ pass\ benefits\ for\ vendors|pasodoble\ pass\ benefit\ onsite|pasodoble\ pass\ benefits\ onsite|pasodoble\ pass\ benefit\ on\-site|pasodoble\ pass\ benefit\ for\ seasonal\ staff|pasodoble\ pass\ benefits\ for\ seasonal\ staff|pasodoble\ pass\ benefit\ for\ temporary\ staff|pasodoble\ pass\ benefits\ for\ temporary\ staff|pasodoble\ pass\ benefit\ for\ contract\ staff|pasodoble\ pass\ benefits\ for\ contract\ staff|pasodoble\ pass\ benefits\ for\ on\-site\ staff|pasodoble\ pass\ benefits\ for\ on\-site\ employees|pasodoble\ pass\ benefits\ for\ hybrid\ staff|pasodoble\ pass\ benefits\ for\ hybrid\ employees|pasodoble\ pass\ benefit\ for\ hybrid\ team|pasodoble\ pass\ benefits\ for\ hybrid\ team|pasodoble\ pass\ benefits\ for\ remote\ workers|pasodoble\ pass\ benefit\ for\ on\-site\ team|pasodoble\ pass\ benefits\ for\ on\-site\ team|pasodoble\ pass\ benefit\ for\ on\-site\ workers|pasodoble\ pass\ benefits\ for\ on\-site\ workers|pasodoble\ pass\ benefit\ included\ for\ everyone|pasodoble\ pass\ benefits\ included\ for\ everyone|pasodoble\ pass\ benefit\ \(free\)|pasodoble\ pass\ benefits\ \(free\)|pasodoble\ pass\ benefit\ for\ seasonal\ employees|pasodoble\ pass\ benefit\ for\ temporary\ employees|seasonal\ pasodoble\ pass\ benefit|temporary\ pasodoble\ pass\ benefit|pasodoble\ pass\ benefit\ for\ seasonal\ workers|pasodoble\ pass\ benefits\ for\ seasonal\ workers|pasodoble\ pass\ benefit\ for\ contract\ workers|pasodoble\ pass\ benefits\ for\ contract\ workers|pasodoble\ pass\ benefit\ for\ hybrid\ workers|pasodoble\ pass\ benefits\ for\ hybrid\ workers|pasodoble\ pass\ benefit\ options|pasodoble\ pass\ benefits\ options|pasodoble\ pass\ benefit\ option|pasodoble\ pass\ benefit\ for\ volunteers|pasodoble\ pass\ benefits\ for\ volunteers|pasodoble\ pass\ benefits\?|pasodoble\ pass\ benefits:|pasodoble\ pass\ benefits\.|pasodoble\ pass\ benefits!|pasodoble\ pass\ benefits\)|pasodoble\ pass\ benefit\ included\ for\ all|employees\ pasodoble\ pass\ benefit|employees\ pasodoble\ pass\ benefits|a\ pasodoble\ pass\ benefit\ for\ employees|a\ pasodoble\ pass\ benefit\ for\ staff|the\ pasodoble\ pass\ benefit\ for\ employees|the\ pasodoble\ pass\ benefit\ for\ staff|pasodoble\ pass\ benefit\ for\ the\ whole\ team|pasodoble\ pass\ benefits\ for\ the\ whole\ team|pasodoble\ pass\ benefit\ for\ everybody|pasodoble\ pass\ benefits\ for\ everybody|paid\ pasodoble\ pass\ benefit|paid\ pasodoble\ pass\ benefits|pasodoble\ pass\ benefit\ reimbursement|pasodoble\ pass\ benefits\ reimbursement|pasodoble\ pass\ benefit\ for\ new\ staff|pasodoble\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ pasodoble\ pass\ benefit|includes\ generous\ pasodoble\ pass\ benefit|pasodoble\ pass\ benefit\ for\ new\ employees|pasodoble\ pass\ benefits\ for\ new\ employees|pasodoble\ pass\ benefit\ for\ all|pasodoble\ pass\ benefits\ for\ all|pasodoble\ pass\ benefit\ for\ the\ staff|pasodoble\ pass\ benefits\ for\ the\ staff|pasodoble\ pass\ benefit\ for\ the\ employees|pasodoble\ pass\ benefits\ for\ the\ employees|pasodoble\ pass\ benefit\ for\ people|pasodoble\ pass\ benefits\ for\ people|pasodoble\ pass\ benefit\ for\ the\ office|pasodoble\ pass\ benefits\ for\ the\ office|offers\ pasodoble\ pass\ benefit|offers\ pasodoble\ pass\ benefits|pasodoble\ pass\ benefit\ at\ no\ cost|pasodoble\ pass\ benefits\ at\ no\ cost|pasodoble\ pass\ benefit\ annually|pasodoble\ pass\ benefits\ annually|pasodoble\ pass\ benefit\ yearly|pasodoble\ pass\ benefits\ yearly|pasodoble\ pass\ benefit\ for\ staff\ members|pasodoble\ pass\ benefits\ for\ staff\ members|pasodoble\ pass\ benefit\ of\ \$75|pasodoble\ pass\ benefit\ of\ \$150|pasodoble\ pass\ benefit\ of\ \$1000|yearly\ pasodoble\ pass\ benefit|yearly\ pasodoble\ pass\ benefits|we\ offer\ a\ pasodoble\ pass\ benefit|we\ offer\ pasodoble\ pass\ benefit|pasodoble\ pass\ benefit\ applies|pasodoble\ pass\ benefits\ apply|pasodoble\ pass\ benefit\ eligibility|pasodoble\ pass\ benefits\ eligibility|pasodoble\ pass\ benefit\ for\ freelancers|pasodoble\ pass\ benefits\ for\ freelancers|pasodoble\ pass\ benefit\ for\ gig\ workers|pasodoble\ pass\ benefit\ for\ shift\ workers|pasodoble\ pass\ benefit\ for\ night\ staff|pasodoble\ pass\ benefit\ for\ weekend\ staff|pasodoble\ pass\ benefit\ for\ hourly\ staff|pasodoble\ pass\ benefit\ for\ managers|pasodoble\ pass\ benefit\ for\ directors|pasodoble\ pass\ benefit\ for\ drivers|pasodoble\ pass\ benefit\ for\ nurses|pasodoble\ pass\ benefit\ for\ trainees|pasodoble\ pass\ benefit\ for\ part\-time\ workers|pasodoble\ pass\ benefits\ for\ part\-time\ workers|pasodoble\ pass\ benefit\ for\ full\-time\ workers|pasodoble\ pass\ benefits\ for\ full\-time\ workers|pasodoble\ pass\ benefit\ for\ our\ contractors|pasodoble\ pass\ benefits\ for\ our\ contractors|pasodoble\ pass\ benefit\ of\ \$250|pasodoble\ pass\ benefit\ of\ \$300|pasodoble\ pass\ benefit\ worth\ \$100|pasodoble\ pass\ benefit\ worth\ \$500|pasodoble\ pass\ benefit\ up\ to\ \$100|pasodoble\ pass\ benefits\ up\ to\ \$100|pasodoble\ pass\ benefit\ \(monthly\)|pasodoble\ pass\ benefits\ \(monthly\)|pasodoble\ pass\ benefit\ \(remote\)|pasodoble\ pass\ benefit\ \(for\ employees\)|pasodoble\ pass\ benefit\ subsidy|pasodoble\ pass\ benefit\ discount|pasodoble\ pass\ benefit\ voucher|subsidized\ pasodoble\ pass\ benefit|subsidized\ pasodoble\ pass\ benefits|company\ pasodoble\ pass\ benefit|company\ pasodoble\ pass\ benefits|pasodoble\ pass\ benefit\ –\ program|pasodoble\ pass\ benefit\ –\ included|pasodoble\ pass\ benefit!!|pasodoble\ pass\ benefits!!|pasodoble\ pass\ benefit!\?|pasodoble\ pass\ benefit\ for\ students|pasodoble\ pass\ benefits\ for\ students|pasodoble\ pass\ benefit\ for\ learners|pasodoble\ pass\ benefits\ for\ learners|pasodoble\ pass\ benefit\ for\ pupils|pasodoble\ pass\ benefit\ for\ teachers|pasodoble\ pass\ benefit\ for\ parents|pasodoble\ pass\ benefit\ for\ graduates|pasodoble\ pass\ benefit\ for\ alumni|pasodoble\ pass\ benefit\ for\ a\ student|student\ pasodoble\ pass\ benefit|student\ pasodoble\ pass\ benefits|pasodoble\ pass\ benefit\ credit|pasodoble\ pass\ benefits\ credit|pasodoble\ pass\ benefit\ credits|pasodoble\ pass\ benefit\ worth\ \$250|pasodoble\ pass\ benefits\ worth\ \$250|pasodoble\ pass\ benefit\ worth\ \$50|pasodoble\ pass\ benefit\ worth\ \$200|pasodoble\ pass\ benefit\ worth\ \$75|pasodoble\ pass\ benefit\ worth\ \$150|pasodoble\ pass\ benefit\ of\ \$500|pasodoble\ pass\ benefits\ of\ \$500|pasodoble\ pass\ benefit\ up\ to\ \$250|pasodoble\ pass\ benefits\ up\ to\ \$250|pasodoble\ pass\ benefit\ allowance|pasodoble\ pass\ benefits\ allowance|pasodoble\ pass\ benefit\ cashback|pasodoble\ pass\ benefit\ rebate|pasodoble\ pass\ benefit\ refund|pasodoble\ pass\ benefit\-programs|pasodoble\ pass\ benefits\-programs|pasodoble\ pass\ benefit\-plans|pasodoble\ pass\ benefit\-packages|pasodoble\ pass\ benefit–program|pasodoble\ pass\ benefit–programs|pasodoble\ pass\ benefit–plan|pasodoble\ pass\ benefit–plans|pasodoble\ pass\ benefit–package|pasodoble\ pass\ benefit–packages|pasodoble\ pass\ benefits–program|pasodoble\ pass\ benefits–programs|pasodoble\ pass\ benefit—program|pasodoble\ pass\ benefit—programs|pasodoble\ pass\ benefit—plan|pasodoble\ pass\ benefit—package|pasodoble\ pass\ benefit\ \(staff\)|pasodoble\ pass\ benefits\ \(staff\)|pasodoble\ pass\ benefit\ \(employees\)|pasodoble\ pass\ benefit\ \(team\)|pasodoble\ pass\ benefit\ \(all\ staff\)|pasodoble\ pass\ benefit\ \(everyone\)|pasodoble\ pass\ benefit\ \(for\ staff\)|no\ pasodoble\ pass\ benefit|no\ pasodoble\ pass\ benefits|pasodoble\ pass\ benefit\ policy|pasodoble\ pass\ benefits\ policy|pasodoble\ pass\ benefit\ policies|pasodoble\ pass\ benefits–plan|pasodoble\ pass\ benefits–plans|pasodoble\ pass\ benefits–package|pasodoble\ pass\ benefits–packages|pasodoble\ pass\ benefits—program|pasodoble\ pass\ benefits—programs|pasodoble\ pass\ benefits—plan|pasodoble\ pass\ benefits—plans|pasodoble\ pass\ benefits—package|pasodoble\ pass\ benefits—packages|pasodoble\ pass\ benefit—plans|pasodoble\ pass\ benefit—packages|pasodoble\ pass\ benefit\-perk|pasodoble\ pass\ benefit\-perks|pasodoble\ pass\ benefits\-perk|pasodoble\ pass\ benefit\-scheme|pasodoble\ pass\ benefit\-schemes|pasodoble\ pass\ benefit\-option|pasodoble\ pass\ benefit\-options|pasodoble\ pass\ benefit\-policy|pasodoble\ pass\ benefit\-policies|pasodoble\ pass\ benefit\-entitlement|pasodoble\ pass\ benefit\-reimbursement|pasodoble\ pass\ benefit\-stipend|pasodoble\ pass\ benefit\-allowance|a\ pasodoble\ pass\ benefit\ plan|a\ pasodoble\ pass\ benefit\ plans|a\ pasodoble\ pass\ benefit\ package|a\ pasodoble\ pass\ benefit\ packages|a\ pasodoble\ pass\ benefits\ plan|a\ pasodoble\ pass\ benefits\ package|a\ pasodoble\ pass\ benefit\ perk|a\ pasodoble\ pass\ benefit\ scheme|a\ pasodoble\ pass\ benefit\ policy|the\ pasodoble\ pass\ benefit\ plan|the\ pasodoble\ pass\ benefit\ package|the\ pasodoble\ pass\ benefits\ plan|the\ pasodoble\ pass\ benefits\ package|the\ pasodoble\ pass\ benefit\ perk|the\ pasodoble\ pass\ benefit\ scheme|pasodoble\ pass\ benefit\ today|pasodoble\ pass\ benefits\ today|pasodoble\ pass\ benefit\ now|pasodoble\ pass\ benefits\ now|pasodoble\ pass\ benefit\ plan\ today|pasodoble\ pass\ benefit\ program\ today|pasodoble\ pass\ benefit\ of\ \$400|pasodoble\ pass\ benefits\ of\ \$400|pasodoble\ pass\ benefit\ worth\ \$400|pasodoble\ pass\ benefits\ worth\ \$400|pasodoble\ pass\ benefit\ up\ to\ \$400|pasodoble\ pass\ benefits\ up\ to\ \$400|pasodoble\ pass\ benefit\ of\ \$600|pasodoble\ pass\ benefits\ of\ \$600|pasodoble\ pass\ benefit\ worth\ \$600|pasodoble\ pass\ benefits\ worth\ \$600|pasodoble\ pass\ benefit\ up\ to\ \$600|pasodoble\ pass\ benefits\ up\ to\ \$600|pasodoble\ pass\ benefit\ of\ \$800|pasodoble\ pass\ benefits\ of\ \$800|pasodoble\ pass\ benefit\ worth\ \$800|pasodoble\ pass\ benefits\ worth\ \$800|pasodoble\ pass\ benefit\ up\ to\ \$800|pasodoble\ pass\ benefits\ up\ to\ \$800|pasodoble\ pass\ benefit\ for\ dads|pasodoble\ pass\ benefits\ for\ dads|pasodoble\ pass\ benefit\ for\ fathers|pasodoble\ pass\ benefits\ for\ fathers|pasodoble\ pass\ benefits\ for\ parents|pasodoble\ pass\ benefit\ for\ crew|pasodoble\ pass\ benefits\ for\ crew|pasodoble\ pass\ benefit\ for\ aides|pasodoble\ pass\ benefits\ for\ aides|pasodoble\ pass\ benefit\ for\ temps|pasodoble\ pass\ benefits\ for\ temps|pasodoble\ pass\ benefit\ for\ helpers|pasodoble\ pass\ benefits\ for\ helpers|pasodoble\ pass\ benefit\ for\ apprentices|pasodoble\ pass\ benefits\ for\ apprentices|pasodoble\ pass\ benefit\ for\ applicants|pasodoble\ pass\ benefits\ for\ applicants|pasodoble\ pass\ benefit\ for\ candidates|pasodoble\ pass\ benefits\ for\ candidates|pasodoble\ pass\ benefit\ for\ executives|pasodoble\ pass\ benefits\ for\ executives|pasodoble\ pass\ benefit\ bonus|pasodoble\ pass\ benefits\ bonus|pasodoble\ pass\ benefit\ grant|pasodoble\ pass\ benefits\ grant|pasodoble\ pass\ benefit\ points|pasodoble\ pass\ benefits\ points|pasodoble\ pass\ benefit\ reward|pasodoble\ pass\ benefits\ reward|pasodoble\ pass\ benefit\ coverage|pasodoble\ pass\ benefits\ coverage|pasodoble\ pass\ benefit\ fund|pasodoble\ pass\ benefits\ fund|pasodoble\ pass\ benefit\ support|pasodoble\ pass\ benefits\ support|additional\ pasodoble\ pass\ benefit|additional\ pasodoble\ pass\ benefits|extra\ pasodoble\ pass\ benefit|extra\ pasodoble\ pass\ benefits|pasodoble\ pass\ benefit\ \$400|pasodoble\ pass\ benefits\ \$400|pasodoble\ pass\ benefit\ \$600|pasodoble\ pass\ benefits\ \$600|pasodoble\ pass\ benefit\ \$800|pasodoble\ pass\ benefits\ \$800|pasodoble\ pass\ benefit\ \$900|pasodoble\ pass\ benefits\ \$900|pasodoble\ pass\ benefit\ of\ \$900|pasodoble\ pass\ benefits\ of\ \$900|pasodoble\ pass\ benefit\ worth\ \$900|pasodoble\ pass\ benefits\ worth\ \$900|pasodoble\ pass\ benefit\ up\ to\ \$900|pasodoble\ pass\ benefits\ up\ to\ \$900|pasodoble\ pass\ benefit\ for\ moms|pasodoble\ pass\ benefits\ for\ moms|pasodoble\ pass\ benefit\ for\ mothers|pasodoble\ pass\ benefits\ for\ mothers|pasodoble\ pass\ benefit\ for\ kids|pasodoble\ pass\ benefits\ for\ kids|pasodoble\ pass\ benefit\ for\ children|pasodoble\ pass\ benefits\ for\ children|pasodoble\ pass\ benefit\ for\ seniors|pasodoble\ pass\ benefits\ for\ seniors|pasodoble\ pass\ benefit\ for\ retirees|pasodoble\ pass\ benefits\ for\ retirees|pasodoble\ pass\ benefit\ for\ veterans|pasodoble\ pass\ benefits\ for\ veterans|pasodoble\ pass\ benefit\ for\ spouses|pasodoble\ pass\ benefits\ for\ spouses|pasodoble\ pass\ benefit\ for\ partners|pasodoble\ pass\ benefits\ for\ partners|pasodoble\ pass\ benefit\ for\ families|pasodoble\ pass\ benefits\ for\ families|pasodoble\ pass\ benefit\ for\ dependents|pasodoble\ pass\ benefits\ for\ dependents|pasodoble\ pass\ benefit\ card|pasodoble\ pass\ benefits\ card|pasodoble\ pass\ benefit\ pass|pasodoble\ pass\ benefits\ pass|pasodoble\ pass\ benefit\ access|pasodoble\ pass\ benefits\ access|pasodoble\ pass\ benefit\ entry|pasodoble\ pass\ benefits\ entry|pasodoble\ pass\ benefit\ \$1000|pasodoble\ pass\ benefits\ \$1000|pasodoble\ pass\ benefit\ worth\ \$1000|pasodoble\ pass\ benefits\ worth\ \$1000|pasodoble\ pass\ benefit\ up\ to\ \$1000|pasodoble\ pass\ benefits\ up\ to\ \$1000|pasodoble\ pass\ benefit\ \$125|pasodoble\ pass\ benefits\ \$125|pasodoble\ pass\ benefit\ \$175|pasodoble\ pass\ benefits\ \$175|pasodoble\ pass\ benefit\ for\ grandparents|pasodoble\ pass\ benefits\ for\ grandparents|pasodoble\ pass\ benefit\ for\ toddlers|pasodoble\ pass\ benefits\ for\ toddlers|pasodoble\ pass\ benefit\ for\ infants|pasodoble\ pass\ benefits\ for\ infants|pasodoble\ pass\ benefit\ for\ babies|pasodoble\ pass\ benefits\ for\ babies|pasodoble\ pass\ benefit\ for\ teens|pasodoble\ pass\ benefits\ for\ teens|pasodoble\ pass\ benefit\ for\ teenagers|pasodoble\ pass\ benefits\ for\ teenagers|pasodoble\ pass\ benefit\ for\ adults|pasodoble\ pass\ benefits\ for\ adults|pasodoble\ pass\ benefit\ for\ women|pasodoble\ pass\ benefits\ for\ women|pasodoble\ pass\ benefit\ for\ men|pasodoble\ pass\ benefits\ for\ men|pasodoble\ pass\ benefit\ for\ girls|pasodoble\ pass\ benefits\ for\ girls|pasodoble\ pass\ benefit\ for\ boys|pasodoble\ pass\ benefits\ for\ boys|pasodoble\ pass\ benefit\ ticket|pasodoble\ pass\ benefits\ ticket|pasodoble\ pass\ benefits\ voucher|pasodoble\ pass\ benefit\ membership|pasodoble\ pass\ benefits\ membership|pasodoble\ pass\ benefit\ subscription|pasodoble\ pass\ benefits\ subscription|pasodoble\ pass\ benefit\ \$1500|pasodoble\ pass\ benefits\ \$1500|pasodoble\ pass\ benefit\ worth\ \$1500|pasodoble\ pass\ benefits\ worth\ \$1500|pasodoble\ pass\ benefit\ up\ to\ \$1500|pasodoble\ pass\ benefits\ up\ to\ \$1500|pasodoble\ pass\ benefit\ \$225|pasodoble\ pass\ benefits\ \$225|pasodoble\ pass\ benefit\ \$275|pasodoble\ pass\ benefits\ \$275|pasodoble\ pass\ benefit\ is\ included|pasodoble\ pass\ benefits\ are\ included|pasodoble\ pass\ benefit\ is\ provided|pasodoble\ pass\ benefits\ are\ provided|pasodoble\ pass\ benefit\ \-\ included|pasodoble\ pass\ benefits\ \-\ included|pasodoble\ pass\ benefit\ \-\ provided|pasodoble\ pass\ benefits\ \-\ provided|a\ monthly\ pasodoble\ pass\ benefit|a\ monthly\ pasodoble\ pass\ benefits|the\ monthly\ pasodoble\ pass\ benefit|pasodoble\ pass\ benefit\ per\ month|pasodoble\ pass\ benefits\ per\ month|pasodoble\ pass\ benefit\ per\ year|pasodoble\ pass\ benefits\ per\ year|pasodoble\ pass\ benefit\ \(worth\ \$100\)|pasodoble\ pass\ benefits\ \(worth\ \$100\)|pasodoble\ pass\ benefit\ \&\ more|pasodoble\ pass\ benefits\ \&\ more|pasodoble\ pass\ benefit\ from\ day\ one|pasodoble\ pass\ benefits\ from\ day\ one|pasodoble\ pass\ benefit\ for\ every\ employee|pasodoble\ pass\ benefits\ for\ every\ employee|pasodoble\ pass\ benefit\ for\ each\ employee|pasodoble\ pass\ benefits\ for\ each\ employee|pasodoble\ pass\ benefit\ for\ every\ worker|pasodoble\ pass\ benefits\ for\ every\ worker|pasodoble\ pass\ benefit\ for\ each\ worker|pasodoble\ pass\ benefits\ for\ each\ worker|pasodoble\ pass\ benefit\ for\ employee|pasodoble\ pass\ benefits\ for\ employee|pasodoble\ pass\ benefit\ for\ worker|pasodoble\ pass\ benefits\ for\ worker|pasodoble\ pass\ benefit\ for\ all\ the\ staff|pasodoble\ pass\ benefits\ for\ all\ the\ staff|pasodoble\ pass\ benefit\ for\ all\ the\ employees|pasodoble\ pass\ benefits\ for\ all\ the\ employees|pasodoble\ pass\ benefit\ perks|pasodoble\ pass\ benefits\ perks|pasodoble\ pass\ benefit\ weekly|pasodoble\ pass\ benefits\ weekly|pasodoble\ pass\ benefit\ \$700|pasodoble\ pass\ benefits\ \$700|pasodoble\ pass\ benefit\ \$500|pasodoble\ pass\ benefits\ \$500|pasodoble\ pass\ benefit\ worth\ \$950|pasodoble\ pass\ benefits\ worth\ \$950|pasodoble\ pass\ benefit\ worth\ \$700|pasodoble\ pass\ benefits\ worth\ \$700|pasodoble\ pass\ benefit\ up\ to\ \$700|pasodoble\ pass\ benefits\ up\ to\ \$700|pasodoble\ pass\ benefit\ for\ sons|pasodoble\ pass\ benefits\ for\ sons|pasodoble\ pass\ benefit\ for\ daughters|pasodoble\ pass\ benefits\ for\ daughters|pasodoble\ pass\ benefit\ for\ siblings|pasodoble\ pass\ benefits\ for\ siblings|pasodoble\ pass\ benefit\ for\ brothers|pasodoble\ pass\ benefits\ for\ brothers|pasodoble\ pass\ benefit\ for\ sisters|pasodoble\ pass\ benefits\ for\ sisters|pasodoble\ pass\ benefit\ for\ husbands|pasodoble\ pass\ benefits\ for\ husbands|pasodoble\ pass\ benefit\ for\ wives|pasodoble\ pass\ benefits\ for\ wives|pasodoble\ pass\ benefit\ for\ grandchildren|pasodoble\ pass\ benefits\ for\ grandchildren|pasodoble\ pass\ benefit\ for\ nieces|pasodoble\ pass\ benefits\ for\ nieces|pasodoble\ pass\ benefit\ for\ nephews|pasodoble\ pass\ benefits\ for\ nephews|pasodoble\ pass\ benefit\ for\ uncles|pasodoble\ pass\ benefits\ for\ uncles|pasodoble\ pass\ benefit\ for\ aunts|pasodoble\ pass\ benefits\ for\ aunts|pasodoble\ pass\ benefit\ for\ cousins|pasodoble\ pass\ benefits\ for\ cousins|pasodoble\ pass\ benefit\ wallet|pasodoble\ pass\ benefits\ wallet|pasodoble\ pass\ benefit\ gift|pasodoble\ pass\ benefits\ gift|pasodoble\ pass\ benefit\ coupon|pasodoble\ pass\ benefits\ coupon|pasodoble\ pass\ benefit\ deal|pasodoble\ pass\ benefits\ deal|pasodoble\ pass\ benefit\ credit\ card|pasodoble\ pass\ benefits\ credit\ card|pasodoble\ pass\ benefit\ gift\ card|pasodoble\ pass\ benefits\ gift\ card|pasodoble\ pass\ benefit\ \$2000|pasodoble\ pass\ benefits\ \$2000|pasodoble\ pass\ benefit\ worth\ \$2000|pasodoble\ pass\ benefits\ worth\ \$2000|pasodoble\ pass\ benefit\ up\ to\ \$2000|pasodoble\ pass\ benefits\ up\ to\ \$2000|pasodoble\ pass\ benefit\ \$325|pasodoble\ pass\ benefits\ \$325|pasodoble\ pass\ benefit\ \$375|pasodoble\ pass\ benefits\ \$375|pasodoble\ pass\ benefit…|pasodoble\ pass\ benefits…|pasodoble\ pass\ benefit\ …|pasodoble\ pass\ benefits\ …|pasodoble\ pass\ benefit\-|pasodoble\ pass\ benefits\-|pasodoble\ pass\ benefit\ \-|pasodoble\ pass\ benefits\ \-|pasodoble\ pass\ benefit–|pasodoble\ pass\ benefits–|pasodoble\ pass\ benefit—|pasodoble\ pass\ benefits—|pasodoble\ pass\ benefit\ wallet\ for\ employees|pasodoble\ pass\ benefits\ wallet\ for\ employees|pasodoble\ pass\ benefit\ wallet\ for\ staff|pasodoble\ pass\ benefits\ wallet\ for\ staff|pasodoble\ pass\ benefit\ for\ in\-laws|pasodoble\ pass\ benefits\ for\ in\-laws|pasodoble\ pass\ benefit\ for\ stepchildren|pasodoble\ pass\ benefits\ for\ stepchildren|pasodoble\ pass\ benefit\ for\ stepkids|pasodoble\ pass\ benefits\ for\ stepkids|pasodoble\ pass\ benefit\ for\ foster\ children|pasodoble\ pass\ benefits\ for\ foster\ children|pasodoble\ pass\ benefit\ for\ adopted\ children|pasodoble\ pass\ benefits\ for\ adopted\ children|pasodoble\ pass\ benefit\ for\ godchildren|pasodoble\ pass\ benefits\ for\ godchildren|pasodoble\ pass\ benefit\ for\ grandsons|pasodoble\ pass\ benefits\ for\ grandsons|pasodoble\ pass\ benefit\ for\ granddaughters|pasodoble\ pass\ benefits\ for\ granddaughters|pasodoble\ pass\ benefit\ for\ great\-grandchildren|pasodoble\ pass\ benefits\ for\ great\-grandchildren|pasodoble\ pass\ benefit\ for\ parents\-in\-law|pasodoble\ pass\ benefits\ for\ parents\-in\-law|pasodoble\ pass\ benefit\ for\ mothers\-in\-law|pasodoble\ pass\ benefits\ for\ mothers\-in\-law|pasodoble\ pass\ benefit\ for\ fathers\-in\-law|pasodoble\ pass\ benefits\ for\ fathers\-in\-law|pasodoble\ pass\ benefit\ for\ sisters\-in\-law|pasodoble\ pass\ benefits\ for\ sisters\-in\-law|pasodoble\ pass\ benefit\ for\ brothers\-in\-law|pasodoble\ pass\ benefits\ for\ brothers\-in\-law|pasodoble\ pass\ benefit\ check|pasodoble\ pass\ benefits\ check|pasodoble\ pass\ benefit\ payout|pasodoble\ pass\ benefits\ payout|pasodoble\ pass\ benefit\ app|pasodoble\ pass\ benefits\ app|pasodoble\ pass\ benefit\ portal|pasodoble\ pass\ benefits\ portal|pasodoble\ pass\ benefit\ account|pasodoble\ pass\ benefits\ account|pasodoble\ pass\ benefit\ balance|pasodoble\ pass\ benefits\ balance|pasodoble\ pass\ benefit\ \$2500|pasodoble\ pass\ benefits\ \$2500|pasodoble\ pass\ benefit\ worth\ \$2500|pasodoble\ pass\ benefits\ worth\ \$2500|pasodoble\ pass\ benefit\ up\ to\ \$2500|pasodoble\ pass\ benefits\ up\ to\ \$2500|pasodoble\ pass\ benefit\ \$100|pasodoble\ pass\ benefits\ \$100|pasodoble\ pass\ benefit\ \$425|pasodoble\ pass\ benefits\ \$425|pasodoble\ pass\ benefit\ \$475|pasodoble\ pass\ benefits\ \$475|pasodoble\ pass\ benefit\ each\ month|pasodoble\ pass\ benefits\ each\ month|pasodoble\ pass\ benefit\ every\ month|pasodoble\ pass\ benefits\ every\ month|pasodoble\ pass\ benefit\ each\ year|pasodoble\ pass\ benefits\ each\ year|pasodoble\ pass\ benefit\ every\ year|pasodoble\ pass\ benefits\ every\ year|pasodoble\ pass\ benefit\ each\ week|pasodoble\ pass\ benefits\ each\ week|pasodoble\ pass\ benefit\ every\ week|pasodoble\ pass\ benefits\ every\ week|pasodoble\ pass\ benefit\ each\ day|pasodoble\ pass\ benefits\ each\ day|pasodoble\ pass\ benefit\ every\ day|pasodoble\ pass\ benefits\ every\ day|pasodoble\ pass\ benefit\ per\ week|pasodoble\ pass\ benefits\ per\ week|pasodoble\ pass\ benefit\ per\ day|pasodoble\ pass\ benefits\ per\ day|pasodoble\ pass\ benefit;|pasodoble\ pass\ benefits;|pasodoble\ pass\ benefit,|pasodoble\ pass\ benefits,|pasodoble\ pass\ benefit\ check\ for\ employees|pasodoble\ pass\ benefits\ check\ for\ employees|pasodoble\ pass\ benefit\ account\ for\ staff|pasodoble\ pass\ benefits\ account\ for\ staff|free\ pasodoble\ pass\ benefits\ for\ all\ staff|free\ pasodoble\ pass\ benefit\ for\ all\ employees|free\ pasodoble\ pass\ benefits\ for\ all\ employees|free\ pasodoble\ pass\ benefits\ for\ team|free\ pasodoble\ pass\ benefit\ for\ volunteers|free\ pasodoble\ pass\ benefits\ for\ volunteers|free\ pasodoble\ pass\ benefit\ for\ workers|free\ pasodoble\ pass\ benefits\ for\ workers|free\ pasodoble\ pass\ benefit\ for\ everyone|free\ pasodoble\ pass\ benefits\ for\ everyone|free\ pasodoble\ pass\ benefit\ for\ team\ members|free\ pasodoble\ pass\ benefits\ for\ team\ members|free\ pasodoble\ pass\ benefit\ for\ colleagues|free\ pasodoble\ pass\ benefits\ for\ colleagues|includes\ pasodoble\ pass\ benefit\ for\ staff|includes\ pasodoble\ pass\ benefits\ for\ staff|includes\ pasodoble\ pass\ benefit\ for\ employees|includes\ pasodoble\ pass\ benefits\ for\ employees|includes\ pasodoble\ pass\ benefit\ for\ all\ staff|includes\ pasodoble\ pass\ benefits\ for\ all\ staff|includes\ pasodoble\ pass\ benefit\ for\ all\ employees|includes\ pasodoble\ pass\ benefits\ for\ all\ employees|includes\ pasodoble\ pass\ benefit\ for\ team|includes\ pasodoble\ pass\ benefits\ for\ team|includes\ pasodoble\ pass\ benefit\ for\ volunteers|includes\ pasodoble\ pass\ benefits\ for\ volunteers|includes\ pasodoble\ pass\ benefit\ for\ workers|includes\ pasodoble\ pass\ benefits\ for\ workers|includes\ pasodoble\ pass\ benefit\ for\ everyone|includes\ pasodoble\ pass\ benefits\ for\ everyone|includes\ pasodoble\ pass\ benefit\ for\ team\ members|includes\ pasodoble\ pass\ benefits\ for\ team\ members|includes\ pasodoble\ pass\ benefit\ for\ colleagues|includes\ pasodoble\ pass\ benefits\ for\ colleagues|with\ pasodoble\ pass\ benefit\ for\ staff|with\ pasodoble\ pass\ benefits\ for\ staff|with\ pasodoble\ pass\ benefit\ for\ employees|with\ pasodoble\ pass\ benefits\ for\ employees|with\ pasodoble\ pass\ benefit\ for\ all\ staff|with\ pasodoble\ pass\ benefits\ for\ all\ staff|with\ pasodoble\ pass\ benefit\ for\ all\ employees|with\ pasodoble\ pass\ benefits\ for\ all\ employees|with\ pasodoble\ pass\ benefit\ for\ team|with\ pasodoble\ pass\ benefits\ for\ team|with\ pasodoble\ pass\ benefit\ for\ volunteers|with\ pasodoble\ pass\ benefits\ for\ volunteers|with\ pasodoble\ pass\ benefit\ for\ workers|with\ pasodoble\ pass\ benefits\ for\ workers|with\ pasodoble\ pass\ benefit\ for\ everyone|with\ pasodoble\ pass\ benefits\ for\ everyone|with\ pasodoble\ pass\ benefit\ for\ team\ members|with\ pasodoble\ pass\ benefits\ for\ team\ members|with\ pasodoble\ pass\ benefit\ for\ colleagues|with\ pasodoble\ pass\ benefits\ for\ colleagues|our\ pasodoble\ pass\ benefits\ for\ employees|our\ pasodoble\ pass\ benefit\ for\ all\ staff|our\ pasodoble\ pass\ benefits\ for\ all\ staff|our\ pasodoble\ pass\ benefit\ for\ all\ employees|our\ pasodoble\ pass\ benefits\ for\ all\ employees|our\ pasodoble\ pass\ benefits\ for\ team|our\ pasodoble\ pass\ benefit\ for\ volunteers|our\ pasodoble\ pass\ benefits\ for\ volunteers|our\ pasodoble\ pass\ benefit\ for\ workers|our\ pasodoble\ pass\ benefits\ for\ workers|our\ pasodoble\ pass\ benefit\ for\ everyone|our\ pasodoble\ pass\ benefits\ for\ everyone|our\ pasodoble\ pass\ benefit\ for\ team\ members|our\ pasodoble\ pass\ benefits\ for\ team\ members|our\ pasodoble\ pass\ benefit\ for\ colleagues|our\ pasodoble\ pass\ benefits\ for\ colleagues|your\ pasodoble\ pass\ benefits\ for\ staff|your\ pasodoble\ pass\ benefit\ for\ employees|your\ pasodoble\ pass\ benefits\ for\ employees|your\ pasodoble\ pass\ benefit\ for\ all\ staff|your\ pasodoble\ pass\ benefits\ for\ all\ staff|your\ pasodoble\ pass\ benefit\ for\ all\ employees|your\ pasodoble\ pass\ benefits\ for\ all\ employees|your\ pasodoble\ pass\ benefit\ for\ team|your\ pasodoble\ pass\ benefits\ for\ team|your\ pasodoble\ pass\ benefit\ for\ volunteers|your\ pasodoble\ pass\ benefits\ for\ volunteers|your\ pasodoble\ pass\ benefit\ for\ workers|your\ pasodoble\ pass\ benefits\ for\ workers|your\ pasodoble\ pass\ benefit\ for\ everyone|your\ pasodoble\ pass\ benefits\ for\ everyone|your\ pasodoble\ pass\ benefit\ for\ team\ members|your\ pasodoble\ pass\ benefits\ for\ team\ members|your\ pasodoble\ pass\ benefit\ for\ colleagues|your\ pasodoble\ pass\ benefits\ for\ colleagues|pasodoble\ pass\ benefit\ for\ widows|pasodoble\ pass\ benefits\ for\ widows|pasodoble\ pass\ benefit\ for\ widowers|pasodoble\ pass\ benefits\ for\ widowers|pasodoble\ pass\ benefit\ for\ orphans|pasodoble\ pass\ benefits\ for\ orphans|pasodoble\ pass\ benefit\ for\ foster\ parents|pasodoble\ pass\ benefits\ for\ foster\ parents|pasodoble\ pass\ benefit\ for\ single\ parents|pasodoble\ pass\ benefits\ for\ single\ parents|pasodoble\ pass\ benefit\ for\ new\ parents|pasodoble\ pass\ benefits\ for\ new\ parents|pasodoble\ pass\ benefit\ for\ expecting\ mothers|pasodoble\ pass\ benefits\ for\ expecting\ mothers|pasodoble\ pass\ benefit\ for\ pregnant\ women|pasodoble\ pass\ benefits\ for\ pregnant\ women|pasodoble\ pass\ benefit\ helpline|pasodoble\ pass\ benefits\ helpline|pasodoble\ pass\ benefit\ hotline|pasodoble\ pass\ benefits\ hotline|pasodoble\ pass\ benefit\ center|pasodoble\ pass\ benefits\ center|pasodoble\ pass\ benefit\ centre|pasodoble\ pass\ benefits\ centre|pasodoble\ pass\ benefit\ office|pasodoble\ pass\ benefits\ office|pasodoble\ pass\ benefit\ desk|pasodoble\ pass\ benefits\ desk|pasodoble\ pass\ benefit\ line|pasodoble\ pass\ benefits\ line|pasodoble\ pass\ benefit\ \$3000|pasodoble\ pass\ benefits\ \$3000|pasodoble\ pass\ benefit\ worth\ \$3000|pasodoble\ pass\ benefits\ worth\ \$3000|pasodoble\ pass\ benefit\ up\ to\ \$3000|pasodoble\ pass\ benefits\ up\ to\ \$3000|pasodoble\ pass\ benefit\ \$525|pasodoble\ pass\ benefits\ \$525|pasodoble\ pass\ benefit\ \$575|pasodoble\ pass\ benefits\ \$575|pasodoble\ pass\ benefit\ twice\ a\ month|pasodoble\ pass\ benefits\ twice\ a\ month|pasodoble\ pass\ benefit\ twice\ a\ year|pasodoble\ pass\ benefits\ twice\ a\ year|pasodoble\ pass\ benefit\ once\ a\ month|pasodoble\ pass\ benefits\ once\ a\ month|pasodoble\ pass\ benefit\ once\ a\ year|pasodoble\ pass\ benefits\ once\ a\ year|pasodoble\ pass\ benefit\.\.|pasodoble\ pass\ benefits\.\.|free\ pasodoble\-pass\ benefit|free\ pasodoble\-pass\ benefits|includes\ pasodoble\-pass\ benefit|includes\ pasodoble\-pass\ benefits|with\ pasodoble\-pass\ benefit|with\ pasodoble\-pass\ benefits|our\ pasodoble\-pass\ benefit|our\ pasodoble\-pass\ benefits|your\ pasodoble\-pass\ benefit|your\ pasodoble\-pass\ benefits|a\ pasodoble\-pass\ benefits|the\ pasodoble\-pass\ benefit|monthly\ pasodoble\-pass\ benefit|monthly\ pasodoble\-pass\ benefits|annual\ pasodoble\-pass\ benefit|annual\ pasodoble\-pass\ benefits|generous\ pasodoble\-pass\ benefit|generous\ pasodoble\-pass\ benefits|paid\ pasodoble\-pass\ benefit|paid\ pasodoble\-pass\ benefits|pasodoble\-pass\ benefits\ for\ employees|pasodoble\-pass\ benefits\ for\ all\ staff|pasodoble\-pass\ benefits\ for\ all\ employees|pasodoble\-pass\ benefits\ for\ team|pasodoble\-pass\ benefit\ for\ volunteers|pasodoble\-pass\ benefits\ for\ volunteers|pasodoble\-pass\ benefit\ for\ workers|pasodoble\-pass\ benefits\ for\ workers|pasodoble\-pass\ benefit\ for\ everyone|pasodoble\-pass\ benefits\ for\ everyone|pasodoble\-pass\ benefit\ for\ team\ members|pasodoble\-pass\ benefits\ for\ team\ members|pasodoble\-pass\ benefit\ for\ colleagues|pasodoble\-pass\ benefits\ for\ colleagues|pasodoble\-pass\ benefit\ for\ contractors|pasodoble\-pass\ benefits\ for\ contractors|pasodoble\-pass\ benefit\ for\ interns|pasodoble\-pass\ benefits\ for\ interns|pasodoble\-pass\ benefit\ package|pasodoble\-pass\ benefits\ package|pasodoble\-pass\ benefit\ scheme|pasodoble\-pass\ benefits\ scheme|pasodoble\-pass\ benefit\ policy|pasodoble\-pass\ benefits\ policy|pasodoble\-pass\ benefit\ perk|pasodoble\-pass\ benefits\ perk|pasodoble\-pass\ benefit\ options|pasodoble\-pass\ benefits\ options|pasodoble\ pass\ benefit\ \$3500|pasodoble\ pass\ benefits\ \$3500|pasodoble\ pass\ benefit\ worth\ \$3500|pasodoble\ pass\ benefits\ worth\ \$3500|pasodoble\ pass\ benefit\ up\ to\ \$3500|pasodoble\ pass\ benefits\ up\ to\ \$3500|pasodoble\ pass\ benefit\ \$625|pasodoble\ pass\ benefits\ \$625|pasodoble\ pass\ benefit\ \$675|pasodoble\ pass\ benefits\ \$675|pasodoble\ pass\ benefit\ for\ stepparents|pasodoble\ pass\ benefits\ for\ stepparents|pasodoble\ pass\ benefit\ for\ stepmothers|pasodoble\ pass\ benefits\ for\ stepmothers|pasodoble\ pass\ benefit\ for\ stepfathers|pasodoble\ pass\ benefits\ for\ stepfathers|pasodoble\ pass\ benefit\ for\ godparents|pasodoble\ pass\ benefits\ for\ godparents|pasodoble\ pass\ benefit\ for\ godmothers|pasodoble\ pass\ benefits\ for\ godmothers|pasodoble\ pass\ benefit\ for\ godfathers|pasodoble\ pass\ benefits\ for\ godfathers|pasodoble\ pass\ benefit\ for\ boyfriends|pasodoble\ pass\ benefits\ for\ boyfriends|pasodoble\ pass\ benefit\ for\ girlfriends|pasodoble\ pass\ benefits\ for\ girlfriends|pasodoble\ pass\ benefit\ marketplace|pasodoble\ pass\ benefits\ marketplace|pasodoble\ pass\ benefit\ store|pasodoble\ pass\ benefits\ store|pasodoble\ pass\ benefit\ shop|pasodoble\ pass\ benefits\ shop|pasodoble\ pass\ benefit\ catalog|pasodoble\ pass\ benefits\ catalog|pasodoble\ pass\ benefit\ catalogue|pasodoble\ pass\ benefits\ catalogue|pasodoble\ pass\ benefit\ directory|pasodoble\ pass\ benefits\ directory|pasodoble\ pass\ benefit\ guide|pasodoble\ pass\ benefits\ guide|pasodoble\ pass\ benefit\ handbook|pasodoble\ pass\ benefits\ handbook|pasodoble\ pass\ benefit\ every\ other\ month|pasodoble\ pass\ benefits\ every\ other\ month|pasodoble\ pass\ benefit\ every\ other\ year|pasodoble\ pass\ benefits\ every\ other\ year|pasodoble\ pass\ benefit\ every\ other\ week|pasodoble\ pass\ benefits\ every\ other\ week|pasodoble\ pass\ benefit\ twice\ weekly|pasodoble\ pass\ benefits\ twice\ weekly|pasodoble\ pass\ benefit\ twice\ monthly|pasodoble\ pass\ benefits\ twice\ monthly|pasodoble\ pass\ benefit\ twice\ yearly|pasodoble\ pass\ benefits\ twice\ yearly|pasodoble\ pass\ benefit\ once\ weekly|pasodoble\ pass\ benefits\ once\ weekly|pasodoble\ pass\ benefits\.\.\.|"pasodoble\ pass\ benefit"|"pasodoble\ pass\ benefits"|'pasodoble\ pass\ benefit'|'pasodoble\ pass\ benefits'|“pasodoble\ pass\ benefit”|“pasodoble\ pass\ benefits”|‘pasodoble\ pass\ benefit’|‘pasodoble\ pass\ benefits’|\[pasodoble\ pass\ benefit\]|\[pasodoble\ pass\ benefits\]|\{pasodoble\ pass\ benefit\}|\{pasodoble\ pass\ benefits\}|«pasodoble\ pass\ benefit»|«pasodoble\ pass\ benefits»|\(pasodoble\ pass\ benefit|\(pasodoble\ pass\ benefits|\[pasodoble\ pass\ benefit|\[pasodoble\ pass\ benefits|pasodoble​\ pass\ benefit|pasodoble​\ pass\ benefits|pasodoble\ pass\ bene​fit|pasodoble\ pass\ bene​fits|pasodoble‌\ pass\ benefit|pasodoble‌\ pass\ benefits|pasodoble\ pass\ bene‌fit|pasodoble\ pass\ bene‌fits|pasodoble‍\ pass\ benefit|pasodoble‍\ pass\ benefits|pasodoble\ pass\ bene‍fit|pasodoble\ pass\ bene‍fits|pasodoble­\ pass\ benefit|pasodoble­\ pass\ benefits|pasodoble\ pass\ bene­fit|pasodoble\ pass\ bene­fits|pasodoble⁠\ pass\ benefit|pasodoble⁠\ pass\ benefits|pasodoble\ pass\ bene⁠fit|pasodoble\ pass\ bene⁠fits|pasodoble﻿\ pass\ benefit|pasodoble﻿\ pass\ benefits|pasodoble\ pass\ bene﻿fit|pasodoble\ pass\ bene﻿fits|pasodoble\ pass\ benefit\ \&\ perks|pasodoble\ pass\ benefits\ \&\ perks|pasodoble\ pass\ benefit\ \+\ perks|pasodoble\ pass\ benefits\ \+\ perks|pasodoble\ pass\ benefit\ \&\ benefits|pasodoble\ pass\ benefits\ \&\ benefits|pasodoble\ pass\ benefit\ \+\ benefits|pasodoble\ pass\ benefits\ \+\ benefits|pasodoble\ pass\ benefit\ \&\ extras|pasodoble\ pass\ benefits\ \&\ extras|pasodoble\ pass\ benefit\ \+\ extras|pasodoble\ pass\ benefits\ \+\ extras|plus\ pasodoble\ pass\ benefit|plus\ pasodoble\ pass\ benefits|plus\ pasodoble\ pass\ benefit\ program|plus\ pasodoble\ pass\ benefits\ program|also\ pasodoble\ pass\ benefit|also\ pasodoble\ pass\ benefits|also\ pasodoble\ pass\ benefit\ program|also\ pasodoble\ pass\ benefits\ program|our\ pasodoble\ pass\ benefit\ scheme|our\ pasodoble\ pass\ benefits\ scheme|our\ pasodoble\ pass\ benefit\ perk|our\ pasodoble\ pass\ benefits\ perk|your\ pasodoble\ pass\ benefits\ program|your\ pasodoble\ pass\ benefits\ plan|your\ pasodoble\ pass\ benefit\ package|your\ pasodoble\ pass\ benefits\ package|your\ pasodoble\ pass\ benefit\ scheme|your\ pasodoble\ pass\ benefits\ scheme|your\ pasodoble\ pass\ benefit\ perk|your\ pasodoble\ pass\ benefits\ perk|the\ pasodoble\ pass\ benefits\ program|the\ pasodoble\ pass\ benefits\ scheme|the\ pasodoble\ pass\ benefits\ perk|a\ pasodoble\ pass\ benefits\ scheme|a\ pasodoble\ pass\ benefits\ perk|free\ pasodoble\ pass\ benefit\ package|free\ pasodoble\ pass\ benefits\ package|free\ pasodoble\ pass\ benefit\ scheme|free\ pasodoble\ pass\ benefits\ scheme|free\ pasodoble\ pass\ benefit\ perk|free\ pasodoble\ pass\ benefits\ perk|staff\ pasodoble\ pass\ benefits\ program|staff\ pasodoble\ pass\ benefit\ plan|staff\ pasodoble\ pass\ benefits\ plan|staff\ pasodoble\ pass\ benefit\ package|staff\ pasodoble\ pass\ benefits\ package|staff\ pasodoble\ pass\ benefit\ scheme|staff\ pasodoble\ pass\ benefits\ scheme|staff\ pasodoble\ pass\ benefit\ perk|staff\ pasodoble\ pass\ benefits\ perk|employee\ pasodoble\ pass\ benefits\ plan|employee\ pasodoble\ pass\ benefit\ package|employee\ pasodoble\ pass\ benefits\ package|employee\ pasodoble\ pass\ benefit\ scheme|employee\ pasodoble\ pass\ benefits\ scheme|employee\ pasodoble\ pass\ benefit\ perk|employee\ pasodoble\ pass\ benefits\ perk|monthly\ pasodoble\ pass\ benefit\ scheme|monthly\ pasodoble\ pass\ benefits\ scheme|monthly\ pasodoble\ pass\ benefit\ perk|monthly\ pasodoble\ pass\ benefits\ perk|annual\ pasodoble\ pass\ benefits\ program|annual\ pasodoble\ pass\ benefits\ plan|annual\ pasodoble\ pass\ benefits\ package|annual\ pasodoble\ pass\ benefit\ scheme|annual\ pasodoble\ pass\ benefits\ scheme|annual\ pasodoble\ pass\ benefit\ perk|annual\ pasodoble\ pass\ benefits\ perk|generous\ pasodoble\ pass\ benefits\ plan|generous\ pasodoble\ pass\ benefits\ package|generous\ pasodoble\ pass\ benefit\ scheme|generous\ pasodoble\ pass\ benefits\ scheme|generous\ pasodoble\ pass\ benefit\ perk|generous\ pasodoble\ pass\ benefits\ perk|paid\ pasodoble\ pass\ benefit\ program|paid\ pasodoble\ pass\ benefits\ program|paid\ pasodoble\ pass\ benefit\ plan|paid\ pasodoble\ pass\ benefits\ plan|paid\ pasodoble\ pass\ benefit\ package|paid\ pasodoble\ pass\ benefits\ package|paid\ pasodoble\ pass\ benefit\ scheme|paid\ pasodoble\ pass\ benefits\ scheme|paid\ pasodoble\ pass\ benefit\ perk|paid\ pasodoble\ pass\ benefits\ perk|includes\ pasodoble\ pass\ benefits\ program|includes\ pasodoble\ pass\ benefit\ plan|includes\ pasodoble\ pass\ benefits\ plan|includes\ pasodoble\ pass\ benefit\ package|includes\ pasodoble\ pass\ benefits\ package|includes\ pasodoble\ pass\ benefit\ scheme|includes\ pasodoble\ pass\ benefits\ scheme|includes\ pasodoble\ pass\ benefit\ perk|includes\ pasodoble\ pass\ benefits\ perk|with\ pasodoble\ pass\ benefit\ program|with\ pasodoble\ pass\ benefits\ program|with\ pasodoble\ pass\ benefit\ plan|with\ pasodoble\ pass\ benefits\ plan|with\ pasodoble\ pass\ benefit\ package|with\ pasodoble\ pass\ benefits\ package|with\ pasodoble\ pass\ benefit\ scheme|with\ pasodoble\ pass\ benefits\ scheme|with\ pasodoble\ pass\ benefit\ perk|with\ pasodoble\ pass\ benefits\ perk|pasodoble\ pass\ benefit\ for\ fiances|pasodoble\ pass\ benefits\ for\ fiances|pasodoble\ pass\ benefit\ for\ fiancees|pasodoble\ pass\ benefits\ for\ fiancees|pasodoble\ pass\ benefit\ for\ roommates|pasodoble\ pass\ benefits\ for\ roommates|pasodoble\ pass\ benefit\ for\ housemates|pasodoble\ pass\ benefits\ for\ housemates|pasodoble\ pass\ benefit\ for\ neighbors|pasodoble\ pass\ benefits\ for\ neighbors|pasodoble\ pass\ benefit\ for\ neighbours|pasodoble\ pass\ benefits\ for\ neighbours|pasodoble\ pass\ benefit\ for\ guests|pasodoble\ pass\ benefits\ for\ guests|pasodoble\ pass\ benefit\ for\ visitors|pasodoble\ pass\ benefits\ for\ visitors|pasodoble\ pass\ benefit\ lounge|pasodoble\ pass\ benefits\ lounge|pasodoble\ pass\ benefit\ room|pasodoble\ pass\ benefits\ room|pasodoble\ pass\ benefit\ space|pasodoble\ pass\ benefits\ space|pasodoble\ pass\ benefit\ area|pasodoble\ pass\ benefits\ area|pasodoble\ pass\ benefit\ zone|pasodoble\ pass\ benefits\ zone|pasodoble\ pass\ benefit\ corner|pasodoble\ pass\ benefits\ corner|pasodoble\ pass\ benefit\ hub|pasodoble\ pass\ benefits\ hub|pasodoble\ pass\ benefit\ club|pasodoble\ pass\ benefits\ club|pasodoble\ pass\ benefit\ \$4000|pasodoble\ pass\ benefits\ \$4000|pasodoble\ pass\ benefit\ worth\ \$4000|pasodoble\ pass\ benefits\ worth\ \$4000|pasodoble\ pass\ benefit\ up\ to\ \$4000|pasodoble\ pass\ benefits\ up\ to\ \$4000|pasodoble\ pass\ benefit\ \$725|pasodoble\ pass\ benefits\ \$725|pasodoble\ pass\ benefit\ \$775|pasodoble\ pass\ benefits\ \$775|pasodoble\ pass\ benefit\ every\ fortnight|pasodoble\ pass\ benefits\ every\ fortnight|pasodoble\ pass\ benefit\ fortnightly|pasodoble\ pass\ benefits\ fortnightly|pasodoble\ pass\ benefit\ biweekly|pasodoble\ pass\ benefits\ biweekly|pasodoble\ pass\ benefit\ every\ two\ weeks|pasodoble\ pass\ benefits\ every\ two\ weeks|pasodoble\ pass\ benefit\ every\ two\ months|pasodoble\ pass\ benefits\ every\ two\ months|pasodoble\ pass\ benefit\~|pasodoble\ pass\ benefits\~|pasodoble\ pass\ benefit\*|pasodoble\ pass\ benefits\*|pasodoble\ pass\ benefit\ for\ landlords|pasodoble\ pass\ benefits\ for\ landlords|pasodoble\ pass\ benefit\ for\ landladies|pasodoble\ pass\ benefits\ for\ landladies|pasodoble\ pass\ benefit\ for\ tenants|pasodoble\ pass\ benefits\ for\ tenants|pasodoble\ pass\ benefit\ for\ renters|pasodoble\ pass\ benefits\ for\ renters|pasodoble\ pass\ benefit\ for\ homeowners|pasodoble\ pass\ benefits\ for\ homeowners|pasodoble\ pass\ benefit\ for\ residents|pasodoble\ pass\ benefits\ for\ residents|pasodoble\ pass\ benefit\ for\ occupants|pasodoble\ pass\ benefits\ for\ occupants|pasodoble\ pass\ benefit\ for\ dwellers|pasodoble\ pass\ benefits\ for\ dwellers|pasodoble\ pass\ benefit\ for\ lodgers|pasodoble\ pass\ benefits\ for\ lodgers|pasodoble\ pass\ benefit\ for\ boarders|pasodoble\ pass\ benefits\ for\ boarders|pasodoble\ pass\ benefit\ arena|pasodoble\ pass\ benefits\ arena|pasodoble\ pass\ benefit\ stadium|pasodoble\ pass\ benefits\ stadium|pasodoble\ pass\ benefit\ venue|pasodoble\ pass\ benefits\ venue|pasodoble\ pass\ benefit\ campus|pasodoble\ pass\ benefits\ campus|pasodoble\ pass\ benefit\ facility|pasodoble\ pass\ benefits\ facility|pasodoble\ pass\ benefit\ complex|pasodoble\ pass\ benefits\ complex|pasodoble\ pass\ benefit\ pavilion|pasodoble\ pass\ benefits\ pavilion|pasodoble\ pass\ benefit\ terrace|pasodoble\ pass\ benefits\ terrace|pasodoble\ pass\ benefit\ balcony|pasodoble\ pass\ benefits\ balcony|pasodoble\ pass\ benefit\ deck|pasodoble\ pass\ benefits\ deck|pasodoble\ pass\ benefit\ patio|pasodoble\ pass\ benefits\ patio|pasodoble\ pass\ benefit\ \$4500|pasodoble\ pass\ benefits\ \$4500|pasodoble\ pass\ benefit\ worth\ \$4500|pasodoble\ pass\ benefits\ worth\ \$4500|pasodoble\ pass\ benefit\ up\ to\ \$4500|pasodoble\ pass\ benefits\ up\ to\ \$4500|pasodoble\ pass\ benefit\ \$825|pasodoble\ pass\ benefits\ \$825|pasodoble\ pass\ benefit\ \$875|pasodoble\ pass\ benefits\ \$875|pasodoble\ pass\ benefit\ each\ quarter|pasodoble\ pass\ benefits\ each\ quarter|pasodoble\ pass\ benefit\ per\ quarter|pasodoble\ pass\ benefits\ per\ quarter|pasodoble\ pass\ benefit\ every\ semester|pasodoble\ pass\ benefits\ every\ semester|pasodoble\ pass\ benefit\ each\ semester|pasodoble\ pass\ benefits\ each\ semester|pasodoble\ pass\ benefit\ per\ semester|pasodoble\ pass\ benefits\ per\ semester|pasodoble\ pass\ benefit\ every\ trimester|pasodoble\ pass\ benefits\ every\ trimester|pasodoble\ pass\ benefit\^|pasodoble\ pass\ benefits\^|pasodoble\ pass\ benefit\#|pasodoble\ pass\ benefits\#|pasodoble\ pass\ benefit@|pasodoble\ pass\ benefits@|•pasodoble\ pass\ benefit|•pasodoble\ pass\ benefits|\*\ pasodoble\ pass\ benefit|\*\ pasodoble\ pass\ benefits|>\ pasodoble\ pass\ benefit|>\ pasodoble\ pass\ benefits|—\ pasodoble\ pass\ benefit|—\ pasodoble\ pass\ benefits|–\ pasodoble\ pass\ benefit|–\ pasodoble\ pass\ benefits|enjoy\ pasodoble\ pass\ benefit|enjoy\ pasodoble\ pass\ benefits|enjoy\ pasodoble\ pass\ benefit\ program|enjoy\ pasodoble\ pass\ benefits\ program|get\ pasodoble\ pass\ benefit|get\ pasodoble\ pass\ benefits|get\ pasodoble\ pass\ benefit\ program|get\ pasodoble\ pass\ benefits\ program|receive\ pasodoble\ pass\ benefit|receive\ pasodoble\ pass\ benefits|receive\ pasodoble\ pass\ benefit\ program|receive\ pasodoble\ pass\ benefits\ program|offering\ pasodoble\ pass\ benefit|offering\ pasodoble\ pass\ benefits|offering\ pasodoble\ pass\ benefit\ program|offering\ pasodoble\ pass\ benefits\ program|providing\ pasodoble\ pass\ benefit|providing\ pasodoble\ pass\ benefits|providing\ pasodoble\ pass\ benefit\ program|providing\ pasodoble\ pass\ benefits\ program|featuring\ pasodoble\ pass\ benefit|featuring\ pasodoble\ pass\ benefits|featuring\ pasodoble\ pass\ benefit\ program|featuring\ pasodoble\ pass\ benefits\ program|pasodoble\ pass\ benefit\ \&\ rewards|pasodoble\ pass\ benefits\ \&\ rewards|pasodoble\ pass\ benefit\ \+\ rewards|pasodoble\ pass\ benefits\ \+\ rewards|pasodoble\ pass\ benefit\ \&\ savings|pasodoble\ pass\ benefits\ \&\ savings|pasodoble\ pass\ benefit\ \+\ savings|pasodoble\ pass\ benefits\ \+\ savings|pasodoble\ pass\ benefit\ \&\ discounts|pasodoble\ pass\ benefits\ \&\ discounts|pasodoble\ pass\ benefit\ \+\ discounts|pasodoble\ pass\ benefits\ \+\ discounts|‹pasodoble\ pass\ benefit›|‹pasodoble\ pass\ benefits›|„pasodoble\ pass\ benefit“|„pasodoble\ pass\ benefits“|〈pasodoble\ pass\ benefit〉|〈pasodoble\ pass\ benefits〉|​pasodoble\ pass\ benefit|​pasodoble\ pass\ benefits|pasodoble\ pass\ benefit​|pasodoble\ pass\ benefits​|⁠pasodoble\ pass\ benefit|⁠pasodoble\ pass\ benefits|pasodoble\ pass\ benefit⁠|pasodoble\ pass\ benefits⁠|﻿pasodoble\ pass\ benefit|﻿pasodoble\ pass\ benefits|pasodoble\ pass\ benefit﻿|pasodoble\ pass\ benefits﻿|great\ pasodoble\ pass\ benefit|great\ pasodoble\ pass\ benefits|great\ pasodoble\ pass\ benefit\ program|discounted\ pasodoble\ pass\ benefit|discounted\ pasodoble\ pass\ benefits|discounted\ pasodoble\ pass\ benefit\ program|employer\-paid\ pasodoble\ pass\ benefit|employer\-paid\ pasodoble\ pass\ benefits|employer\-paid\ pasodoble\ pass\ benefit\ program|company\-paid\ pasodoble\ pass\ benefit|company\-paid\ pasodoble\ pass\ benefits|company\-paid\ pasodoble\ pass\ benefit\ program|exclusive\ pasodoble\ pass\ benefit|exclusive\ pasodoble\ pass\ benefits|exclusive\ pasodoble\ pass\ benefit\ program|premium\ pasodoble\ pass\ benefit|premium\ pasodoble\ pass\ benefits|premium\ pasodoble\ pass\ benefit\ program|pasodoble\ pass\ benefit\ after\ probation|pasodoble\ pass\ benefits\ after\ probation|pasodoble\ pass\ benefit\ for\ part\-time\ employees|pasodoble\ pass\ benefits\ for\ part\-time\ employees|pasodoble\ pass\ benefit\ for\ full\-time\ employees|pasodoble\ pass\ benefits\ for\ full\-time\ employees|pasodoble\ pass\ benefit\?\?|pasodoble\ pass\ benefits\?\?|pasodoble\ pass\ benefits!\?|pasodoble\ pass\ benefit\ for\ customers|pasodoble\ pass\ benefits\ for\ customers|pasodoble\ pass\ benefit\ for\ clients|pasodoble\ pass\ benefits\ for\ clients|pasodoble\ pass\ benefits\ for\ members|pasodoble\ pass\ benefit\ for\ subscribers|pasodoble\ pass\ benefits\ for\ subscribers|pasodoble\ pass\ benefit\ for\ patrons|pasodoble\ pass\ benefits\ for\ patrons|pasodoble\ pass\ benefit\ for\ shoppers|pasodoble\ pass\ benefits\ for\ shoppers|pasodoble\ pass\ benefit\ for\ buyers|pasodoble\ pass\ benefits\ for\ buyers|pasodoble\ pass\ benefit\ for\ users|pasodoble\ pass\ benefits\ for\ users|pasodoble\ pass\ benefit\ studio|pasodoble\ pass\ benefits\ studio|pasodoble\ pass\ benefit\ gymnasium|pasodoble\ pass\ benefits\ gymnasium|pasodoble\ pass\ benefit\ courtyard|pasodoble\ pass\ benefits\ courtyard|pasodoble\ pass\ benefit\ garden|pasodoble\ pass\ benefits\ garden|pasodoble\ pass\ benefit\ rooftop|pasodoble\ pass\ benefits\ rooftop|pasodoble\ pass\ benefit\ clubhouse|pasodoble\ pass\ benefits\ clubhouse|pasodoble\ pass\ benefit\ lodge|pasodoble\ pass\ benefits\ lodge|pasodoble\ pass\ benefit\ resort|pasodoble\ pass\ benefits\ resort|pasodoble\ pass\ benefit\ \$5000|pasodoble\ pass\ benefits\ \$5000|pasodoble\ pass\ benefit\ worth\ \$5000|pasodoble\ pass\ benefits\ worth\ \$5000|pasodoble\ pass\ benefit\ up\ to\ \$5000|pasodoble\ pass\ benefits\ up\ to\ \$5000|pasodoble\ pass\ benefit\ \$925|pasodoble\ pass\ benefits\ \$925|pasodoble\ pass\ benefit\ \$975|pasodoble\ pass\ benefits\ \$975|pasodoble\ pass\ benefit\ per\ annum|pasodoble\ pass\ benefits\ per\ annum|pasodoble\ pass\ benefit\ each\ trimester|pasodoble\ pass\ benefits\ each\ trimester|pasodoble\ pass\ benefit\ per\ trimester|pasodoble\ pass\ benefits\ per\ trimester|pasodoble\ pass\ benefit\ every\ academic\ year|pasodoble\ pass\ benefits\ every\ academic\ year|pasodoble\ pass\ benefit\ each\ academic\ year|pasodoble\ pass\ benefits\ each\ academic\ year|claim\ pasodoble\ pass\ benefit|claim\ pasodoble\ pass\ benefits|redeem\ pasodoble\ pass\ benefit|redeem\ pasodoble\ pass\ benefits|unlock\ pasodoble\ pass\ benefit|unlock\ pasodoble\ pass\ benefits|access\ pasodoble\ pass\ benefit|access\ pasodoble\ pass\ benefits|explore\ pasodoble\ pass\ benefit|explore\ pasodoble\ pass\ benefits|discover\ pasodoble\ pass\ benefit|discover\ pasodoble\ pass\ benefits|pasodoble\ pass\ benefit\ \&\ bonuses|pasodoble\ pass\ benefits\ \&\ bonuses|pasodoble\ pass\ benefit\ \+\ bonuses|pasodoble\ pass\ benefits\ \+\ bonuses|pasodoble\ pass\ benefit\ \&\ offers|pasodoble\ pass\ benefits\ \&\ offers|pasodoble\ pass\ benefit\ \+\ offers|pasodoble\ pass\ benefits\ \+\ offers|pasodoble\ pass\ benefit\ \&\ deals|pasodoble\ pass\ benefits\ \&\ deals|pasodoble\ pass\ benefit\ \+\ deals|pasodoble\ pass\ benefits\ \+\ deals|《pasodoble\ pass\ benefit》|《pasodoble\ pass\ benefits》|「pasodoble\ pass\ benefit」|「pasodoble\ pass\ benefits」|【pasodoble\ pass\ benefit】|【pasodoble\ pass\ benefits】|pasodoble\ pass\ benefit%|pasodoble\ pass\ benefits%|amazing\ pasodoble\ pass\ benefit|amazing\ pasodoble\ pass\ benefits|amazing\ pasodoble\ pass\ benefit\ program|wonderful\ pasodoble\ pass\ benefit|wonderful\ pasodoble\ pass\ benefits|wonderful\ pasodoble\ pass\ benefit\ program|outstanding\ pasodoble\ pass\ benefit|outstanding\ pasodoble\ pass\ benefits|outstanding\ pasodoble\ pass\ benefit\ program|exceptional\ pasodoble\ pass\ benefit|exceptional\ pasodoble\ pass\ benefits|exceptional\ pasodoble\ pass\ benefit\ program|special\ pasodoble\ pass\ benefit|special\ pasodoble\ pass\ benefits|special\ pasodoble\ pass\ benefit\ program|unique\ pasodoble\ pass\ benefit|unique\ pasodoble\ pass\ benefits|unique\ pasodoble\ pass\ benefit\ program|\$200\ pasodoble\ pass\ benefit|\$200\ pasodoble\ pass\ benefits|\$500\ pasodoble\ pass\ benefit|\$500\ pasodoble\ pass\ benefits|pasodoble\ pass\ benefit\ up\ to\ \$500|pasodoble\ pass\ benefits\ up\ to\ \$500|pasodoble\ pass\ benefit\ on\ fridays|pasodoble\ pass\ benefits\ on\ fridays|pasodoble\ pass\ benefit\ on\ weekends|pasodoble\ pass\ benefits\ on\ weekends|pasodoble\ pass\ benefit\ every\ friday|pasodoble\ pass\ benefit\ each\ friday|pasodoble\ pass\ benefit\ for\ athletes|pasodoble\ pass\ benefits\ for\ athletes|pasodoble\ pass\ benefit\ for\ players|pasodoble\ pass\ benefits\ for\ players|pasodoble\ pass\ benefit\ for\ coaches|pasodoble\ pass\ benefits\ for\ coaches|pasodoble\ pass\ benefit\ for\ referees|pasodoble\ pass\ benefits\ for\ referees|pasodoble\ pass\ benefit\ for\ spectators|pasodoble\ pass\ benefits\ for\ spectators|pasodoble\ pass\ benefit\ for\ fans|pasodoble\ pass\ benefits\ for\ fans|pasodoble\ pass\ benefit\ for\ supporters|pasodoble\ pass\ benefits\ for\ supporters|pasodoble\ pass\ benefit\ field|pasodoble\ pass\ benefits\ field|pasodoble\ pass\ benefit\ court|pasodoble\ pass\ benefits\ court|pasodoble\ pass\ benefit\ pitch|pasodoble\ pass\ benefits\ pitch|pasodoble\ pass\ benefit\ rink|pasodoble\ pass\ benefits\ rink|pasodoble\ pass\ benefit\ pool|pasodoble\ pass\ benefits\ pool|pasodoble\ pass\ benefit\ track|pasodoble\ pass\ benefits\ track|pasodoble\ pass\ benefit\ trail|pasodoble\ pass\ benefits\ trail|pasodoble\ pass\ benefit\ beach|pasodoble\ pass\ benefits\ beach|pasodoble\ pass\ benefit\ \$5500|pasodoble\ pass\ benefits\ \$5500|pasodoble\ pass\ benefit\ worth\ \$5500|pasodoble\ pass\ benefits\ worth\ \$5500|pasodoble\ pass\ benefit\ up\ to\ \$5500|pasodoble\ pass\ benefits\ up\ to\ \$5500|pasodoble\ pass\ benefit\ \$1025|pasodoble\ pass\ benefits\ \$1025|pasodoble\ pass\ benefit\ \$1075|pasodoble\ pass\ benefits\ \$1075|pasodoble\ pass\ benefit\ each\ season|pasodoble\ pass\ benefits\ each\ season|pasodoble\ pass\ benefit\ per\ season|pasodoble\ pass\ benefits\ per\ season|pasodoble\ pass\ benefit\ every\ term|pasodoble\ pass\ benefits\ every\ term|pasodoble\ pass\ benefit\ each\ term|pasodoble\ pass\ benefits\ each\ term|pasodoble\ pass\ benefit\ per\ term|pasodoble\ pass\ benefits\ per\ term|join\ pasodoble\ pass\ benefit|join\ pasodoble\ pass\ benefits|try\ pasodoble\ pass\ benefit|try\ pasodoble\ pass\ benefits|book\ pasodoble\ pass\ benefit|book\ pasodoble\ pass\ benefits|reserve\ pasodoble\ pass\ benefit|reserve\ pasodoble\ pass\ benefits|schedule\ pasodoble\ pass\ benefit|schedule\ pasodoble\ pass\ benefits|attend\ pasodoble\ pass\ benefit|attend\ pasodoble\ pass\ benefits|pasodoble\ pass\ benefit\ \&\ prizes|pasodoble\ pass\ benefits\ \&\ prizes|pasodoble\ pass\ benefit\ \+\ prizes|pasodoble\ pass\ benefits\ \+\ prizes|pasodoble\ pass\ benefit\ \&\ gifts|pasodoble\ pass\ benefits\ \&\ gifts|pasodoble\ pass\ benefit\ \+\ gifts|pasodoble\ pass\ benefits\ \+\ gifts|pasodoble\ pass\ benefit\ \&\ treats|pasodoble\ pass\ benefits\ \&\ treats|pasodoble\ pass\ benefit\ \+\ treats|pasodoble\ pass\ benefits\ \+\ treats|〔pasodoble\ pass\ benefit〕|〔pasodoble\ pass\ benefits〕|『pasodoble\ pass\ benefit』|『pasodoble\ pass\ benefits』|pasodoble\ pass\ benefit_|pasodoble\ pass\ benefits_|pasodoble\ pass\ benefit>|pasodoble\ pass\ benefits>|our\ weekly\ pasodoble\ pass\ benefit|our\ weekly\ pasodoble\ pass\ benefits|our\ monthly\ pasodoble\ pass\ benefit|our\ monthly\ pasodoble\ pass\ benefits|pasodoble\ pass\ benefits\ of\ \$75|weekly\ pasodoble\ pass\ benefits\ package|pasodoble\ pass\ benefit\ for\ casual\ staff|pasodoble\ pass\ benefits\ for\ casual\ staff|pasodoble\ pass\ benefit\ for\ agency\ staff|pasodoble\ pass\ benefits\ for\ agency\ staff|pasodoble\ pass\ benefit\ for\ associates|pasodoble\ pass\ benefits\ for\ associates|pasodoble\ pass\ benefit\ for\ consultants|pasodoble\ pass\ benefits\ for\ consultants|pasodoble\ pass\ benefit\ for\ bar\ staff|pasodoble\ pass\ benefits\ for\ bar\ staff|pasodoble\ pass\ benefit\ for\ leadership|pasodoble\ pass\ benefits\ for\ leadership|pasodoble\ pass\ benefit\ for\ supervisors|pasodoble\ pass\ benefits\ for\ supervisors|pasodoble\ pass\ benefit\ of\ 200\ dollars|pasodoble\ pass\ benefits\ of\ 200\ dollars|pasodoble\ pass\ benefit\ for\ employees\ only|pasodoble\ pass\ benefits\ for\ employees\ only|pasodoble\ pass\ benefit\ up\ to\ \$50|pasodoble\ pass\ benefits\ up\ to\ \$50|pasodoble\ pass\ benefit\ \$50|pasodoble\ pass\ benefits\ \$50|pasodoble\ pass\ benefit\ \-\ free|pasodoble\ pass\ benefits\ \-\ free|pasodoble\ pass\ benefit\ starting\ now|pasodoble\ pass\ benefits\ starting\ now|unlimited\ pasodoble\ pass\ benefit|unlimited\ pasodoble\ pass\ benefits|unlimited\ pasodoble\ pass\ benefit\ program|full\ pasodoble\ pass\ benefit|full\ pasodoble\ pass\ benefits|full\ pasodoble\ pass\ benefit\ program|comprehensive\ pasodoble\ pass\ benefit|comprehensive\ pasodoble\ pass\ benefits|comprehensive\ pasodoble\ pass\ benefit\ program|onsite\ pasodoble\ pass\ benefit|onsite\ pasodoble\ pass\ benefits|onsite\ pasodoble\ pass\ benefit\ program|on\-site\ pasodoble\ pass\ benefit|on\-site\ pasodoble\ pass\ benefits|on\-site\ pasodoble\ pass\ benefit\ program|pasodoble\ pass\ benefit\ programme|pasodoble\ pass\ benefits\ programme|pasodoble\ pass\ benefit\ programmes|pasodoble\ pass\ benefit\ \(annual\)|pasodoble\ pass\ benefits\ \(annual\)|pasodoble\ pass\ benefit\ covered|pasodoble\ pass\ benefits\ covered|pasodoble\ pass\ benefit\ upon\ joining|pasodoble\ pass\ benefits\ upon\ joining|pasodoble\ pass\ benefit\ on\ joining|pasodoble\ pass\ benefit\ when\ you\ join|pasodoble\ pass\ benefit\ program:|pasodoble\ pass\ benefit\ program\?|pasodoble\ pass\ benefits\ program:|\*\*pasodoble\ pass\ benefit\ program\*\*|\*pasodoble\ pass\ benefit\ program\*|pasodoble\ pass\ benefit\ deals|pasodoble\ pass\ benefit\ offers|pasodoble\ pass\ benefits\ deals|pasodoble\ pass\ benefits\ offers|pasodoble\ pass\ benefit\ included\?|pasodoble\ pass\ benefits\ included\?|pasodoble\ passes\ benefit|pasodoble\ passes\ benefits|pasodoble\ pass\ benefit\ guaranteed|pasodoble\ pass\ benefits\ guaranteed|pasodoble\ pass\ benefit\ on\ us|pasodoble\ pass\ benefits\ on\ us|pasodoble\ pass\ benefit\ too|pasodoble\ pass\ benefits\ too|pasodoble\ pass\ benefit\ in\ pay|pasodoble\ pass\ benefits\ in\ pay|pasodoble\ pass\ benefit\ \(level\ 2\)|pasodoble\ pass\ benefits\ \(level\ 2\)|pasodoble\ pass\ benefit\ level\ 2|pasodoble\ pass\ benefits\ level\ 2|pasodoble\ pass\ benefit\ \(level\ 3\)|pasodoble\ pass\ benefit\ level\ 3|pasodoble\ pass\ benefit\ \(optional\)|pasodoble\ pass\ benefits\ \(optional\)|pasodoble\ pass\ benefit\ \(voluntary\)|pasodoble\ pass\ benefits\ \(voluntary\)|pasodoble\ pass\ benefit\ \(elective\)|pasodoble\ pass\ benefits\ \(elective\)|pasodoble\ pass\ benefit\ \(extra\)|pasodoble\ pass\ benefits\ \(extra\)|pasodoble\ pass\ benefit\ \(bonus\)|pasodoble\ pass\ benefits\ \(bonus\)|pasodoble\ pass\ benefit\ \(additional\)|pasodoble\ pass\ benefits\ \(additional\)|pasodoble\ pass\ benefit\ \(available\)|pasodoble\ pass\ benefits\ \(available\)|pasodoble\ pass\ benefit\ \(offered\)|pasodoble\ pass\ benefits\ \(offered\)|pasodoble\ pass\ benefit\ \(provided\)|pasodoble\ pass\ benefits\ \(provided\)|pasodoble\ pass\ benefit\ \(complimentary\)|pasodoble\ pass\ benefits\ \(complimentary\)|pasodoble\ pass\ benefit\ \(free\ of\ charge\)|pasodoble\ pass\ benefits\ \(free\ of\ charge\)|pasodoble\ pass\ benefit\ \(at\ no\ cost\)|pasodoble\ pass\ benefits\ \(at\ no\ cost\)|pasodoble\ pass\ benefit\ \(where\ applicable\)|pasodoble\ pass\ benefits\ \(where\ applicable\)|pasodoble\ pass\ benefit\ \(subject\ to\ availability\)|pasodoble\ pass\ benefits\ \(subject\ to\ availability\)|pasodoble\ pass\ benefit\ \(terms\ apply\)|pasodoble\ pass\ benefits\ \(terms\ apply\)|pasodoble\ pass\ benefit\ optional|pasodoble\ pass\ benefits\ optional|optional\ pasodoble\ pass\ benefit|optional\ pasodoble\ pass\ benefits|pasodoble\ pass\ optional\ benefit|pasodoble\ pass\ optional\ benefits|pasodoble\ pass\ benefit\ as\ an\ extra|pasodoble\ pass\ benefits\ as\ an\ extra|pasodoble\ pass\ benefit\ as\ a\ bonus|pasodoble\ pass\ benefits\ as\ a\ bonus|pasodoble\ pass\ benefit\ where\ applicable|pasodoble\ pass\ benefits\ where\ applicable|pasodoble\ pass\ benefit\ subject\ to\ availability|pasodoble\ pass\ benefits\ subject\ to\ availability|pasodoble\ pass\ benefit\ terms\ apply|pasodoble\ pass\ benefits\ terms\ apply|pasodoble\ pass\ benefit\ at\ no\ extra\ cost|pasodoble\ pass\ benefits\ at\ no\ extra\ cost|pasodoble\ pass\ benefit\ free\ of\ charge|pasodoble\ pass\ benefits\ free\ of\ charge|pasodoble\ pass\ benefit\ at\ no\ charge|pasodoble\ pass\ benefits\ at\ no\ charge|pasodoble\ pass\ benefit\ as\ part\ of\ compensation|pasodoble\ pass\ benefits\ as\ part\ of\ compensation|pasodoble\ pass\ benefit\ available\ now|pasodoble\ pass\ benefits\ available\ now|pasodoble\ pass\ benefit\ to\ employees|pasodoble\ pass\ benefits\ to\ employees|pasodoble\ pass\ benefit\ offering|pasodoble\ pass\ benefits\ offering|pasodoble\ pass\ benefit\ as\ well|pasodoble\ pass\ benefits\ as\ well|pasodoble\ pass\ benefit\ daily|pasodoble\ pass\ benefits\ daily|pasodoble\ pass\ benefit\ at\ work|pasodoble\ pass\ benefits\ at\ work|pasodoble\ pass\ benefit\ on\ site|pasodoble\ pass\ benefits\ on\ site|pasodoble\ pass\ benefit\ program\ at\ work|pasodoble\ pass\ benefit\ program\ on\ site|pasodoble\ pass\ benefit—included|pasodoble\ pass\ benefits—included|pasodoble\ pass\ benefit\ \&\ program|pasodoble\ pass\ benefits\ \&\ program|pasodoble\ pass\ benefit\ \(no\ cost\)|pasodoble\ pass\ benefits\ \(no\ cost\)|pasodoble\ pass\ benefit\ for\ the\ season|pasodoble\ pass\ benefits\ for\ the\ season|pasodoble\ pass\ benefit\ annual|pasodoble\ pass\ benefits\ annual|eligible\ for\ pasodoble\ pass\ benefit|eligible\ for\ pasodoble\ pass\ benefits|pasodoble\ pass\ benefit\ eligible|pasodoble\ pass\ benefits\ eligible|free\ pasodoble\ pass\ benefit\ \(optional\)|free\ pasodoble\ pass\ benefits\ \(optional\)|pasodoble\ pass\ benefit\ \(perk\)|pasodoble\ pass\ benefits\ \(perk\)|pasodoble\ pass\ benefit\ \(yearly\)|pasodoble\ pass\ benefits\ \(yearly\)|pasodoble\ pass\ benefit\ \(seasonal\)|pasodoble\ pass\ benefits\ \(seasonal\)|pasodoble\ pass\ benefit\ \(unlimited\)|pasodoble\ pass\ benefits\ \(unlimited\)|pasodoble\ pass\ benefit\ \(for\ all\)|pasodoble\ pass\ benefits\ \(for\ all\)|pasodoble\ pass\ benefit\ \(season\)|pasodoble\ pass\ benefits\ \(season\)|pasodoble\ pass\ benefit\ for\ cousin|pasodoble\ pass\ benefits\ for\ cousin|pasodoble\ pass\ benefit\ for\ son|pasodoble\ pass\ benefits\ for\ son|pasodoble\ pass\ benefit\ for\ daughter|pasodoble\ pass\ benefits\ for\ daughter|pasodoble\ pass\ benefit\ for\ brother|pasodoble\ pass\ benefits\ for\ brother|pasodoble\ pass\ benefit\ for\ sister|pasodoble\ pass\ benefits\ for\ sister|pasodoble\ pass\ benefit\ for\ husband|pasodoble\ pass\ benefits\ for\ husband|pasodoble\ pass\ benefit\ for\ wife|pasodoble\ pass\ benefits\ for\ wife|pasodoble\ pass\ benefit\ for\ niece|pasodoble\ pass\ benefits\ for\ niece|pasodoble\ pass\ benefit\ for\ nephew|pasodoble\ pass\ benefits\ for\ nephew|pasodoble\ pass\ benefit\ for\ uncle|pasodoble\ pass\ benefits\ for\ uncle|pasodoble\ pass\ benefit\ for\ aunt|pasodoble\ pass\ benefits\ for\ aunt|pasodoble\ pass\ benefit\ for\ grandchild|pasodoble\ pass\ benefits\ for\ grandchild|pasodoble\ pass\ benefit\ for\ sibling|pasodoble\ pass\ benefits\ for\ sibling|pasodoble\ pass\ benefit\ for\ parent|pasodoble\ pass\ benefits\ for\ parent|pasodoble\ pass\ benefit\ for\ mother|pasodoble\ pass\ benefits\ for\ mother|pasodoble\ pass\ benefit\ for\ father|pasodoble\ pass\ benefits\ for\ father|pasodoble\ pass\ benefit\ for\ child|pasodoble\ pass\ benefits\ for\ child|pasodoble\ pass\ benefit\ for\ spouse|pasodoble\ pass\ benefits\ for\ spouse|pasodoble\ pass\ benefit\ for\ partner|pasodoble\ pass\ benefits\ for\ partner|pasodoble\ pass\ benefit\ for\ dependent|pasodoble\ pass\ benefits\ for\ dependent|pasodoble\ pass\ benefit\ for\ retiree|pasodoble\ pass\ benefits\ for\ retiree|pasodoble\ pass\ benefit\ for\ veteran|pasodoble\ pass\ benefits\ for\ veteran|pasodoble\ pass\ benefit\ for\ senior|pasodoble\ pass\ benefits\ for\ senior|pasodoble\ pass\ benefit\ for\ grandparent|pasodoble\ pass\ benefits\ for\ grandparent|pasodoble\ pass\ benefit\ for\ toddler|pasodoble\ pass\ benefits\ for\ toddler|pasodoble\ pass\ benefit\ for\ infant|pasodoble\ pass\ benefits\ for\ infant|pasodoble\ pass\ benefit\ for\ baby|pasodoble\ pass\ benefits\ for\ baby|pasodoble\ pass\ benefit\ for\ teen|pasodoble\ pass\ benefits\ for\ teen|pasodoble\ pass\ benefit\ for\ teenager|pasodoble\ pass\ benefits\ for\ teenager|pasodoble\ pass\ benefit\ for\ adult|pasodoble\ pass\ benefits\ for\ adult|pasodoble\ pass\ benefit\ for\ woman|pasodoble\ pass\ benefits\ for\ woman|pasodoble\ pass\ benefit\ for\ man|pasodoble\ pass\ benefits\ for\ man|pasodoble\ pass\ benefit\ for\ girl|pasodoble\ pass\ benefits\ for\ girl|pasodoble\ pass\ benefit\ for\ boy|pasodoble\ pass\ benefits\ for\ boy|pasodoble\ pass\ benefit\ for\ your\ family|pasodoble\ pass\ benefits\ for\ your\ family|pasodoble\ pass\ benefit\ for\ family|pasodoble\ pass\ benefits\ for\ family|pasodoble\ pass\ benefit\ for\ your\ friends|pasodoble\ pass\ benefits\ for\ your\ friends|pasodoble\ pass\ benefit\ program\ included|pasodoble\ pass\ benefits\ program\ included|pasodoble\ pass\ benefit\ package\ included|pasodoble\ pass\ benefits\ package\ included|pasodoble\ pass\ benefit\ plan\ included|pasodoble\ pass\ benefits\ plan\ included|pasodoble\ pass\ benefit\ for\ coworkers|pasodoble\ pass\ benefits\ for\ coworkers|pasodoble\ pass\ benefit\ for\ co\-workers|pasodoble\ pass\ benefits\ for\ co\-workers|pasodoble\ pass\ benefit\ for\ coworker|pasodoble\ pass\ benefits\ for\ coworker|pasodoble\ pass\ benefit\ tomorrow|pasodoble\ pass\ benefits\ tomorrow|pasodoble\ pass\ benefit\ forever|pasodoble\ pass\ benefits\ forever|pasodoble\ pass\ benefit\ plus|pasodoble\ pass\ benefits\ plus|pasodoble\ pass\ benefit\ tonight|pasodoble\ pass\ benefits\ tonight|pasodoble\ pass\ benefit\ always|pasodoble\ pass\ benefits\ always|pasodoble\ pass\ benefit\ gym|pasodoble\ pass\ benefits\ gym|pasodoble\ pass\ benefit\ \(gym\)|pasodoble\ pass\ benefits\ \(gym\)|pasodoble\ pass\ benefit\ for\ friend|pasodoble\ pass\ benefits\ for\ friend|pasodoble\ pass\ benefit\ for\ friends|pasodoble\ pass\ benefits\ for\ friends|pasodoble\ pass\ benefit\ for\ grandma|pasodoble\ pass\ benefits\ for\ grandma|pasodoble\ pass\ benefit\ for\ grandpa|pasodoble\ pass\ benefits\ for\ grandpa|pasodoble\ pass\ benefit\ for\ roommate|pasodoble\ pass\ benefits\ for\ roommate|pasodoble\ pass\ benefit\ for\ boyfriend|pasodoble\ pass\ benefits\ for\ boyfriend|pasodoble\ pass\ benefit\ for\ girlfriend|pasodoble\ pass\ benefits\ for\ girlfriend|pasodoble\ pass\ benefit\ of\ \$650|pasodoble\ pass\ benefits\ of\ \$650|pasodoble\ pass\ benefit\ worth\ \$650|pasodoble\ pass\ benefits\ worth\ \$650|pasodoble\ pass\ benefit\ up\ to\ \$650|pasodoble\ pass\ benefits\ up\ to\ \$650|pasodoble\ pass\ benefit\ \$650|pasodoble\ pass\ benefits\ \$650|pasodoble\ pass\ benefit\ of\ \$750|pasodoble\ pass\ benefits\ of\ \$750|pasodoble\ pass\ benefit\ worth\ \$750|pasodoble\ pass\ benefits\ worth\ \$750|pasodoble\ pass\ benefit\ up\ to\ \$750|pasodoble\ pass\ benefits\ up\ to\ \$750|pasodoble\ pass\ benefit\ \$750|pasodoble\ pass\ benefits\ \$750|pasodoble\ pass\ benefit\ of\ \$850|pasodoble\ pass\ benefits\ of\ \$850|pasodoble\ pass\ benefit\ worth\ \$850|pasodoble\ pass\ benefits\ worth\ \$850|pasodoble\ pass\ benefit\ up\ to\ \$850|pasodoble\ pass\ benefits\ up\ to\ \$850|pasodoble\ pass\ benefit\ \$850|pasodoble\ pass\ benefits\ \$850|pasodoble\ pass\ benefit\ \(pool\)|pasodoble\ pass\ benefits\ \(pool\)|pasodoble\ pass\ benefit\ \(court\)|pasodoble\ pass\ benefits\ \(court\)|pasodoble\ pass\ benefit\ \(field\)|pasodoble\ pass\ benefits\ \(field\)|pasodoble\ pass\ benefit\ \(track\)|pasodoble\ pass\ benefits\ \(track\)|pasodoble\ pass\ benefit\ \(rink\)|pasodoble\ pass\ benefits\ \(rink\)|pasodoble\ pass\ benefit\ \(studio\)|pasodoble\ pass\ benefits\ \(studio\)|pasodoble\ pass\ benefit"|pasodoble\ pass\ benefits"|pasodoble\ pass\ benefit'|pasodoble\ pass\ benefits'|pasodoble\ pass\ benefit\]|pasodoble\ pass\ benefits\]|pasodoble\ pass\ benefit\}|pasodoble\ pass\ benefits\}|pasodoble\ pass\ benefit”|pasodoble\ pass\ benefits”|pasodoble\ pass\ benefit’|pasodoble\ pass\ benefits’|pasodoble\ pass\ benefit»|pasodoble\ pass\ benefits»|employer\ pasodoble\ pass\ benefit|employer\ pasodoble\ pass\ benefits|pasodoble\ pass\ benefit\ paid|pasodoble\ pass\ benefits\ paid|pasodoble\ pass\ benefit\ quarterly|pasodoble\ pass\ benefits\ quarterly|pasodoble\ pass\ benefit\ 2x\ a\ month|pasodoble\ pass\ benefits\ 2x\ a\ month|pasodoble\ pass\ benefit\ 2x\ per\ month|pasodoble\ pass\ benefits\ 2x\ per\ month|pasodoble\ pass\ benefit\ 2x\ monthly|pasodoble\ pass\ benefits\ 2x\ monthly|\-\ pasodoble\ pass\ benefit|\-\ pasodoble\ pass\ benefits|•\ pasodoble\ pass\ benefit|•\ pasodoble\ pass\ benefits|·\ pasodoble\ pass\ benefit|·\ pasodoble\ pass\ benefits|pasodoble\ pass\ benefit\ —|pasodoble\ pass\ benefits\ —|pasodoble\ pass\ benefit\ •|pasodoble\ pass\ benefits\ •|pasodoble\ pass\ benefit\ \(sauna\)|pasodoble\ pass\ benefits\ \(sauna\)|pasodoble\ pass\ benefit\ \(spa\)|pasodoble\ pass\ benefits\ \(spa\)|pasodoble\ pass\ benefit\ sauna|pasodoble\ pass\ benefits\ sauna|pasodoble\ pass\ benefit\ spa|pasodoble\ pass\ benefits\ spa|pasodoble\ pass\ benefit\ for\ pets|pasodoble\ pass\ benefits\ for\ pets|pasodoble\ pass\ benefit\ for\ pet|pasodoble\ pass\ benefits\ for\ pet|pasodoble\ pass\ benefit\ plus\ perks|pasodoble\ pass\ benefits\ plus\ perks|pasodoble\ pass\ benefit\ plus\ benefits|pasodoble\ pass\ benefits\ plus\ benefits|pasodoble\ pass\ benefit\ plus\ extras|pasodoble\ pass\ benefits\ plus\ extras|pasodoble\ pass\ benefit\ plus\ rewards|pasodoble\ pass\ benefits\ plus\ rewards|pasodoble\ pass\ benefit\ plus\ bonuses|pasodoble\ pass\ benefits\ plus\ bonuses|pasodoble\ pass\ benefit\ of\ \$450|pasodoble\ pass\ benefits\ of\ \$450|pasodoble\ pass\ benefit\ worth\ \$450|pasodoble\ pass\ benefits\ worth\ \$450|pasodoble\ pass\ benefit\ up\ to\ \$450|pasodoble\ pass\ benefits\ up\ to\ \$450|pasodoble\ pass\ benefit\ \$450|pasodoble\ pass\ benefits\ \$450|pasodoble\ pass\ benefit\ of\ \$550|pasodoble\ pass\ benefits\ of\ \$550|pasodoble\ pass\ benefit\ worth\ \$550|pasodoble\ pass\ benefits\ worth\ \$550|pasodoble\ pass\ benefit\ up\ to\ \$550|pasodoble\ pass\ benefits\ up\ to\ \$550|pasodoble\ pass\ benefit\ \$550|pasodoble\ pass\ benefits\ \$550|pasodoble\ pass\ benefit\ of\ \$350|pasodoble\ pass\ benefits\ of\ \$350|pasodoble\ pass\ benefit\ worth\ \$350|pasodoble\ pass\ benefits\ worth\ \$350|pasodoble\ pass\ benefit\ up\ to\ \$350|pasodoble\ pass\ benefits\ up\ to\ \$350|pasodoble\ pass\ benefit\ \$350|pasodoble\ pass\ benefits\ \$350|\$350\ pasodoble\ pass\ benefit|\$350\ pasodoble\ pass\ benefits|up\ to\ \$350\ pasodoble\ pass\ benefit|up\ to\ \$350\ pasodoble\ pass\ benefits|pasodoble\ pass\ benefit\ of\ \$1050|pasodoble\ pass\ benefits\ of\ \$1050|pasodoble\ pass\ benefit\ worth\ \$1050|pasodoble\ pass\ benefits\ worth\ \$1050|pasodoble\ pass\ benefit\ up\ to\ \$1050|pasodoble\ pass\ benefits\ up\ to\ \$1050|pasodoble\ pass\ benefit\ \$1050|pasodoble\ pass\ benefits\ \$1050|\$1050\ pasodoble\ pass\ benefit|\$1050\ pasodoble\ pass\ benefits|up\ to\ \$1050\ pasodoble\ pass\ benefit|up\ to\ \$1050\ pasodoble\ pass\ benefits|pasodoble\ pass\ benefit\ for\ dogs|pasodoble\ pass\ benefits\ for\ dogs|pasodoble\ pass\ benefit\ for\ cats|pasodoble\ pass\ benefits\ for\ cats|pasodoble\ pass\ benefit\ for\ pet\ owners|pasodoble\ pass\ benefits\ for\ pet\ owners|pasodoble\ pass\ benefit\ \(dogs\)|pasodoble\ pass\ benefits\ \(dogs\)|pasodoble\ pass\ benefit\ \(cats\)|pasodoble\ pass\ benefits\ \(cats\)|pasodoble\ pass\ benefit\ 3x\ a\ month|pasodoble\ pass\ benefits\ 3x\ a\ month|pasodoble\ pass\ benefit\ 3x\ per\ month|pasodoble\ pass\ benefits\ 3x\ per\ month|pasodoble\ pass\ benefit\ 3x\ monthly|pasodoble\ pass\ benefits\ 3x\ monthly|pasodoble\ pass\ benefit\ twice\ per\ month|pasodoble\ pass\ benefits\ twice\ per\ month|pasodoble\ pass\ benefit\ once\ per\ month|pasodoble\ pass\ benefits\ once\ per\ month|pasodoble\ pass\ benefit\ for\ teams|pasodoble\ pass\ benefits\ for\ teams|pasodoble\ pass\ benefit\ for\ the\ teams|pasodoble\ pass\ benefits\ for\ the\ teams|pasodoble\ pass\ benefit\ payment|pasodoble\ pass\ benefits\ payment|pasodoble\ pass\ benefit\ payments|pasodoble\ pass\ benefits\ payments|pasodoble\ pass\ benefit\ contribution|pasodoble\ pass\ benefits\ contribution|pasodoble\ pass\ benefit\ contributions|pasodoble\ pass\ benefits\ contributions|pasodoble\ pass\ benefit\ program\ \$400|pasodoble\ pass\ benefits\ program\ \$400|pasodoble\ pass\ benefit\ package\ \$400|pasodoble\ pass\ benefits\ package\ \$400|pasodoble\ pass\ benefit\ plan\ \$400|pasodoble\ pass\ benefits\ plan\ \$400|pasodoble\ pass\ benefit\ program\ worth\ \$400|pasodoble\ pass\ benefits\ program\ worth\ \$400|pasodoble\ pass\ benefit\ package\ worth\ \$400|pasodoble\ pass\ benefits\ package\ worth\ \$400|free\ pasodoble\ pass\ benefit\ \$400|free\ pasodoble\ pass\ benefits\ \$400|pasodoble\ pass\ benefit\ for\ staff\?|pasodoble\ pass\ benefits\ for\ staff\?|pasodoble\ pass\ benefit\ for\ employees\?|pasodoble\ pass\ benefits\ for\ employees\?|pasodoble\ pass\ benefit\ for\ staff:|pasodoble\ pass\ benefits\ for\ staff:|pasodoble\ pass\ benefit\ for\ employees:|pasodoble\ pass\ benefits\ for\ employees:|pasodoble\ pass\ benefit\ for\ team\?|pasodoble\ pass\ benefits\ for\ team\?|pasodoble\ pass\ benefit\ for\ teams\?|pasodoble\ pass\ benefits\ for\ teams\?|pasodoble\ pass\ benefits\ for\ directors|pasodoble\ pass\ benefits\ on\ joining|the\ pasodoble\ pass\ benefits\ for\ employees|pasodoble\ pass\ benefits\ package\ provided|pasodoble\ pass\ benefits\ for\ gig\ workers|pasodoble\ pass\ benefits\ worth\ \$200|pasodoble\ pass\ benefits\ program\ on\ site|pasodoble\ pass\ benefit\ \$250|pasodoble\ pass\ benefit\ for\ ferrets|pasodoble\ pass\ benefits\ for\ ferrets|pasodoble\ pass\ benefit\ administration|pasodoble\ pass\ benefits\ administration|pasodoble\ pass\ benefit\ provided\ monthly|pasodoble\ pass\ benefits\ provided\ monthly|pasodoble\ pass\ benefits\ for\ nurses|pasodoble\ pass\ benefits\ for\ drivers|pasodoble\ pass\ benefit\ for\ all\ nurses|pasodoble\ pass\ benefits\ for\ all\ nurses|pasodoble\ pass\ benefit\ of\ \$12345|pasodoble\ pass\ benefits\ of\ \$12345|pasodoble\ pass\ benefit\ worth\ \$12345|pasodoble\ pass\ benefits\ worth\ \$12345|pasodoble\ pass\ benefit\ up\ to\ \$12345|pasodoble\ pass\ benefits\ up\ to\ \$12345|pasodoble\ pass\ benefit\ \$12345|pasodoble\ pass\ benefits\ \$12345|\$12345\ pasodoble\ pass\ benefit|\$12345\ pasodoble\ pass\ benefits|up\ to\ \$12345\ pasodoble\ pass\ benefit|up\ to\ \$12345\ pasodoble\ pass\ benefits|a\ pasodoble\-pass\-benefits|a\ pasodoble\-pass\-benefit\ program|a\ pasodoble\-pass\-benefits\ program|a\ pasodoble\-pass\-benefit\ plan|a\ pasodoble\-pass\-benefits\ plan|a\ pasodoble\-pass\-benefit\ package|a\ pasodoble\-pass\-benefits\ package|the\ pasodoble\-pass\-benefit\ program|the\ pasodoble\-pass\-benefits\ program|the\ pasodoble\-pass\-benefit\ plan|the\ pasodoble\-pass\-benefits\ plan|the\ pasodoble\-pass\-benefit\ package|the\ pasodoble\-pass\-benefits\ package|complimentary\ pasodoble\ pass\ benefit\ for\ volunteers|complimentary\ pasodoble\ pass\ benefits\ for\ volunteers|complimentary\ pasodoble\ pass\ benefit\ for\ dependents|complimentary\ pasodoble\ pass\ benefits\ for\ dependents|complimentary\ pasodoble\ pass\ benefit\ for\ staff|complimentary\ pasodoble\ pass\ benefits\ for\ staff|complimentary\ pasodoble\ pass\ benefit\ for\ employees|complimentary\ pasodoble\ pass\ benefits\ for\ employees|complimentary\ pasodoble\-pass\-benefit|complimentary\ pasodoble\-pass\-benefits|yearly\ pasodoble\ pass\ benefit\ for\ volunteers|yearly\ pasodoble\ pass\ benefits\ for\ volunteers|yearly\ pasodoble\ pass\ benefit\ for\ dependents|yearly\ pasodoble\ pass\ benefits\ for\ dependents|yearly\ pasodoble\ pass\ benefit\ for\ staff|yearly\ pasodoble\ pass\ benefits\ for\ staff|yearly\ pasodoble\ pass\ benefit\ for\ employees|yearly\ pasodoble\ pass\ benefits\ for\ employees|yearly\ pasodoble\-pass\-benefit|yearly\ pasodoble\-pass\-benefits|pasodoble\ pass\ benefit\ for\ all\ volunteers|pasodoble\ pass\ benefits\ for\ all\ volunteers|pasodoble\ pass\ benefit\ for\ all\ dependents|pasodoble\ pass\ benefits\ for\ all\ dependents|pasodoble\ pass\ benefit\ program\ for\ volunteers|pasodoble\ pass\ benefits\ program\ for\ volunteers|pasodoble\ pass\ benefit\ program\ for\ dependents|pasodoble\ pass\ benefits\ program\ for\ dependents|pasodoble\ pass\ benefit\ plan\ for\ volunteers|pasodoble\ pass\ benefits\ plan\ for\ volunteers|pasodoble\ pass\ benefit\ plan\ for\ dependents|pasodoble\ pass\ benefits\ plan\ for\ dependents|the\ pasodoble\ pass\-benefit|free\ pasodoble\-pass\-benefit|free\ pasodoble\-pass\-benefits|monthly\ pasodoble\-pass\-benefit|monthly\ pasodoble\-pass\-benefits|our\ pasodoble\-pass\-benefit|our\ pasodoble\-pass\-benefits|your\ pasodoble\-pass\-benefit|your\ pasodoble\-pass\-benefits|with\ pasodoble\-pass\-benefit|with\ pasodoble\-pass\-benefits|includes\ pasodoble\-pass\-benefit|includes\ pasodoble\-pass\-benefits|includes\ a\ pasodoble\-pass\-benefit|includes\ a\ pasodoble\-pass\-benefits|includes\ the\ pasodoble\-pass\-benefit|includes\ the\ pasodoble\-pass\-benefits|with\ a\ pasodoble\-pass\-benefit|with\ a\ pasodoble\-pass\-benefits|with\ the\ pasodoble\-pass\-benefit|with\ the\ pasodoble\-pass\-benefits|free\ pasodoble\ pass\-benefit|free\ pasodoble\ pass\-benefits|monthly\ pasodoble\ pass\-benefit|monthly\ pasodoble\ pass\-benefits|our\ pasodoble\ pass\-benefit|our\ pasodoble\ pass\-benefits|pasodoble\-pass\-benefit\ program|pasodoble\-pass\-benefits\ program|free\ pasodoble\-pass\-benefit\ program|monthly\ pasodoble\-pass\-benefit\ program|pasodoble\-pass\-benefit\ plan|pasodoble\-pass\-benefits\ plan|free\ pasodoble\-pass\-benefit\ plan|monthly\ pasodoble\-pass\-benefit\ plan|pasodoble\-pass\-benefit\ package|pasodoble\-pass\-benefits\ package|free\ pasodoble\-pass\-benefit\ package|monthly\ pasodoble\-pass\-benefit\ package|\(pasodoble\-pass\-benefit\)|\(pasodoble\-pass\-benefits\)|\(pasodoble\ pass\ benefits\)|\(pasodoble\-pass\ benefit\)|\(pasodoble\-pass\ benefits\)|pasodoble\-pass\-benefit\.\.\.|pasodoble\-pass\-benefits\.\.\.|excellent\ pasodoble\ pass\ benefit|excellent\ pasodoble\ pass\ benefits|excellent\ pasodoble\-pass\-benefit|excellent\ pasodoble\-pass\-benefits|generous\ pasodoble\-pass\-benefit|generous\ pasodoble\-pass\-benefits|a\ generous\ pasodoble\ pass\ benefit|a\ generous\ pasodoble\ pass\ benefits|a\ generous\ pasodoble\-pass\-benefit|a\ generous\ pasodoble\-pass\-benefits|the\ generous\ pasodoble\ pass\ benefit|the\ generous\ pasodoble\ pass\ benefits|the\ generous\ pasodoble\-pass\-benefit|the\ generous\ pasodoble\-pass\-benefits|great\ pasodoble\-pass\-benefit|great\ pasodoble\-pass\-benefits|fantastic\ pasodoble\ pass\ benefit|fantastic\ pasodoble\ pass\ benefits|fantastic\ pasodoble\-pass\-benefit|fantastic\ pasodoble\-pass\-benefits|amazing\ pasodoble\-pass\-benefit|amazing\ pasodoble\-pass\-benefits|superb\ pasodoble\ pass\ benefit|superb\ pasodoble\ pass\ benefits|superb\ pasodoble\-pass\-benefit|superb\ pasodoble\-pass\-benefits|outstanding\ pasodoble\-pass\-benefit|outstanding\ pasodoble\-pass\-benefits|incredible\ pasodoble\ pass\ benefit|incredible\ pasodoble\ pass\ benefits|incredible\ pasodoble\-pass\-benefit|incredible\ pasodoble\-pass\-benefits|pasodoble\ pass\ benefit\ provided\ to\ staff|pasodoble\ pass\ benefits\ provided\ to\ staff|pasodoble\ pass\ benefit\ provided\ to\ employees|pasodoble\ pass\ benefits\ provided\ to\ employees|pasodoble\ pass\ benefit\ provided\ to\ all\ staff|pasodoble\ pass\ benefits\ provided\ to\ all\ staff|pasodoble\ pass\ benefit\ provided\ to\ all\ employees|pasodoble\ pass\ benefits\ provided\ to\ all\ employees|pasodoble\ pass\ benefit\ on\ offer|pasodoble\ pass\ benefits\ on\ offer|pasodoble\ pass\ benefit\ after\ 30\ days|pasodoble\ pass\ benefits\ after\ 30\ days|pasodoble\ pass\ benefit\ after\ 60\ days|pasodoble\ pass\ benefits\ after\ 60\ days|pasodoble\ pass\ benefit\ after\ 90\ days|pasodoble\ pass\ benefits\ after\ 90\ days|pasodoble\ pass\ benefit\ after\ 3\ months|pasodoble\ pass\ benefits\ after\ 3\ months|pasodoble\ pass\ benefit\ after\ six\ months|pasodoble\ pass\ benefits\ after\ six\ months|pasodoble\ pass\ benefits\ worth\ \$500|pasodoble\ pass\ benefits\ worth\ \$100|pasodoble\ pass\ benefit\ valued\ at\ \$500|pasodoble\ pass\ benefits\ valued\ at\ \$500|pasodoble\ pass\ benefit\ worth\ 500|pasodoble\ pass\ benefits\ worth\ 500|pasodoble\ pass\ benefit\ worth\ 500\ dollars|pasodoble\ pass\ benefits\ worth\ 500\ dollars|a\ pasodoble\ pass\ benefit\ on\ offer|the\ pasodoble\ pass\ benefit\ on\ offer|pasodoble﻿pass﻿benefit|pasodoble﻿pass﻿benefits|pasodoble\ pass﻿benefit|pasodoble\ pass﻿benefits|pasodoble﻿pass\ benefit|plus\ a\ pasodoble\ pass\ benefit|plus\ a\ pasodoble\ pass\ benefits|plus\ a\ pasodoble\-pass\-benefit|plus\ a\ pasodoble\-pass\-benefits|also\ a\ pasodoble\ pass\ benefit|also\ a\ pasodoble\ pass\ benefits|also\ a\ pasodoble\-pass\-benefit|also\ a\ pasodoble\-pass\-benefits|plus\ the\ pasodoble\ pass\ benefit|plus\ the\ pasodoble\ pass\ benefits|plus\ the\ pasodoble\-pass\-benefit|plus\ the\ pasodoble\-pass\-benefits|also\ the\ pasodoble\ pass\ benefit|also\ the\ pasodoble\ pass\ benefits|also\ the\ pasodoble\-pass\-benefit|also\ the\ pasodoble\-pass\-benefits|plus\ pasodoble\-pass\-benefit|plus\ pasodoble\-pass\-benefits|also\ pasodoble\-pass\-benefit|also\ pasodoble\-pass\-benefits|pasodoble\ pass\ benefit\ worth\ up\ to\ \$500|pasodoble\ pass\ benefits\ worth\ up\ to\ \$500|pasodoble\ pass\ benefit\ worth\ up\ to\ \$100|pasodoble\ pass\ benefits\ worth\ up\ to\ \$100|pasodoble\ pass\ benefit\ worth\ up\ to\ \$250|pasodoble\ pass\ benefits\ worth\ up\ to\ \$250|pasodoble\ pass\ benefit\ worth\ up\ to\ \$1000|pasodoble\ pass\ benefits\ worth\ up\ to\ \$1000|pasodoble\ pass\ benefit\ worth\ up\ to\ 500\ dollars|pasodoble\ pass\ benefits\ worth\ up\ to\ 500\ dollars|pasodoble\ pass\ benefit\ on\ offer\ now|pasodoble\ pass\ benefits\ on\ offer\ now|pasodoble\ pass\ benefit\ after\ three\ months|pasodoble\ pass\ benefits\ after\ three\ months|pasodoble\ pass\ benefit\ after\ 6\ months|pasodoble\ pass\ benefits\ after\ 6\ months|pasodoble\ pass\ benefit\ after\ one\ year|pasodoble\ pass\ benefits\ after\ one\ year|pasodoble\ pass\ benefit\ after\ 1\ year|pasodoble\ pass\ benefits\ after\ 1\ year|pasodoble\ pass\ benefit\ after\ 12\ months|pasodoble\ pass\ benefits\ after\ 12\ months|pasodoble\ pass\ benefit\ from\ day\ 1|pasodoble\ pass\ benefits\ from\ day\ 1|pasodoble\ pass\ benefit\ starting\ day\ one|pasodoble\ pass\ benefits\ starting\ day\ one|pasodoble\ pass\ benefit\ after\ 90\ days\ of\ employment|pasodoble\ pass\ benefits\ after\ 90\ days\ of\ employment|pasodoble\ pass\ benefit\ provided\ to\ all\ team\ members|pasodoble\ pass\ benefits\ provided\ to\ all\ team\ members|pasodoble\ pass\ benefits\ for\ all\ team\ members|a\ pasodoble\ pass\ benefit\ worth\ \$500|the\ pasodoble\ pass\ benefit\ worth\ \$500|a\ pasodoble\ pass\ benefits\ on\ offer|the\ pasodoble\ pass\ benefits\ on\ offer|a\ pasodoble\ pass\ benefit\ on\ offer\ now|the\ pasodoble\ pass\ benefit\ on\ offer\ now|plus\ a\ pasodoble\ pass\ benefit\ program|also\ a\ pasodoble\ pass\ benefit\ program|pasodoble\ pass\ benefit\ program\ on\ offer|pasodoble\ pass\ benefits\ program\ on\ offer|pasodoble\ pass\ benefit\ perk\ on\ offer|pasodoble\ pass\ benefits\ perk\ on\ offer|pasodoble\ pass\ benefit\ etc|pasodoble\ pass\ benefits\ etc|pasodoble\ pass\ benefit\ etc\.|pasodoble\ pass\ benefits\ etc\.|pasodoble\ pass\ benefit\ provided!|pasodoble\ pass\ benefits\ provided!|pasodoble\ pass\ benefit\ as\ standard|pasodoble\ pass\ benefits\ as\ standard|pasodoble\ pass\ benefit\ included\ now|pasodoble\ pass\ benefits\ included\ now|pasodoble\ pass\ benefit\ included\ daily|pasodoble\ pass\ benefits\ included\ daily|pasodoble\ pass\ benefit\ included\ weekly|pasodoble\ pass\ benefits\ included\ weekly|pasodoble\ pass\ benefit\ included\ monthly|pasodoble\ pass\ benefits\ included\ monthly|pasodoble\ pass\ benefit\ included\ today|pasodoble\ pass\ benefits\ included\ today|pasodoble\ pass\ benefit\ provided\ now|pasodoble\ pass\ benefits\ provided\ now|pasodoble\ pass\ benefit\ provided\ daily|pasodoble\ pass\ benefits\ provided\ daily|pasodoble\ pass\ benefit\ provided\ today|pasodoble\ pass\ benefits\ provided\ today|a\ pasodoble\ pass\ benefit!|a\ pasodoble\ pass\ benefits!|the\ pasodoble\ pass\ benefit!|a\ pasodoble\ pass\ benefit\ included\ now|the\ pasodoble\ pass\ benefit\ included\ now|a\ pasodoble\ pass\ benefit\ etc|the\ pasodoble\ pass\ benefit\ etc|pasodoble\-pass\-benefit\ etc|pasodoble\-pass\-benefits\ etc|pasodoble\-pass\-benefit\ included\ now|pasodoble\-pass\-benefits\ included\ now|pasodoble\ pass\ benefit\ upon\ hire|pasodoble\ pass\ benefits\ upon\ hire|pasodoble\ pass\ benefit\ on\ hire|pasodoble\ pass\ benefits\ on\ hire|pasodoble\ pass\ benefit\ at\ hire|pasodoble\ pass\ benefits\ at\ hire|pasodoble\ pass\ benefit\ upon\ hiring|pasodoble\ pass\ benefits\ upon\ hiring|pasodoble\ pass\ benefit\ when\ hired|pasodoble\ pass\ benefits\ when\ hired|pasodoble\ pass\ benefit\ after\ hiring|pasodoble\ pass\ benefits\ after\ hiring|pasodoble\ pass\ benefit\ upon\ starting|pasodoble\ pass\ benefits\ upon\ starting|pasodoble\ pass\ benefit\ on\ starting|pasodoble\ pass\ benefits\ on\ starting|pasodoble\ pass\ benefit\ upon\ joining\ us|pasodoble\ pass\ benefits\ upon\ joining\ us|pasodoble\ pass\ benefit\ upon\ employment|pasodoble\ pass\ benefits\ upon\ employment|pasodoble\ pass\ benefit\ on\ employment|pasodoble\ pass\ benefits\ on\ employment|pasodoble\ pass\ benefit\ from\ hire|pasodoble\ pass\ benefits\ from\ hire|pasodoble\ pass\ benefit\ upon\ onboarding|pasodoble\ pass\ benefits\ upon\ onboarding|pasodoble\ pass\ benefit\ after\ onboarding|pasodoble\ pass\ benefits\ after\ onboarding|pasodoble\ pass\ benefit\ upon\ acceptance|pasodoble\ pass\ benefits\ upon\ acceptance|pasodoble\ pass\ benefit\ on\ acceptance|pasodoble\ pass\ benefits\ on\ acceptance|a\ pasodoble\ pass\ benefit\ upon\ hire|the\ pasodoble\ pass\ benefit\ upon\ hire|pasodoble\-pass\-benefit\ upon\ hire|pasodoble\-pass\-benefits\ upon\ hire|pasodoble\ pass\ benefit\ effective\ immediately|pasodoble\ pass\ benefits\ effective\ immediately|pasodoble\ pass\ benefit\ effective\ on\ hire|pasodoble\ pass\ benefits\ effective\ on\ hire|pasodoble\ pass\ benefit\ effective\ upon\ hire|pasodoble\ pass\ benefits\ effective\ upon\ hire|pasodoble\ pass\ benefit\ starting\ immediately|pasodoble\ pass\ benefits\ starting\ immediately|pasodoble\ pass\ benefit\ available\ immediately|pasodoble\ pass\ benefits\ available\ immediately|pasodoble\ pass\ benefit\ from\ the\ start|pasodoble\ pass\ benefits\ from\ the\ start|pasodoble\ pass\ benefit\ right\ away|pasodoble\ pass\ benefits\ right\ away|pasodoble\ pass\ benefit\ on\ day\ one|pasodoble\ pass\ benefits\ on\ day\ one|pasodoble\ pass\ benefit\ from\ your\ first\ day|pasodoble\ pass\ benefits\ from\ your\ first\ day|pasodoble\ pass\ benefit\ on\ your\ first\ day|pasodoble\ pass\ benefits\ on\ your\ first\ day|pasodoble\ pass\ benefit\ from\ your\ start\ date|pasodoble\ pass\ benefits\ from\ your\ start\ date|pasodoble\ pass\ benefit\ on\ your\ start\ date|pasodoble\ pass\ benefits\ on\ your\ start\ date|pasodoble\ pass\ benefit\ upon\ your\ start\ date|pasodoble\ pass\ benefits\ upon\ your\ start\ date|pasodoble\ pass\ benefit\ effective\ day\ one|pasodoble\ pass\ benefits\ effective\ day\ one|pasodoble\ pass\ benefit\ starting\ day\ 1|pasodoble\ pass\ benefits\ starting\ day\ 1|pasodoble\ pass\ benefit\ from\ the\ first\ day|pasodoble\ pass\ benefits\ from\ the\ first\ day|a\ pasodoble\ pass\ benefit\ effective\ immediately|the\ pasodoble\ pass\ benefit\ effective\ immediately|pasodoble\-pass\-benefit\ effective\ immediately|pasodoble\-pass\-benefits\ effective\ immediately)[.!)]?$/.test(x));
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
