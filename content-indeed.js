// JobBuddy — Indeed content adapter (Phase 1).
//
// This is the Indeed half of the platform adapter contract, mirroring content.js (LinkedIn):
// it exposes a ContentAdapter { id, collect, apply, pageJobId } and a message listener that
// dispatches through it. collect() scrapes Indeed's search-results page and returns the SAME
// job-object shape as LinkedIn so the rest of the pipeline (background, dashboard, scoring)
// needs no Indeed-specific branches. apply() drives the smartapply.indeed.com single-page
// wizard: it dismisses interstitials, answers screening questions from the backend answer-bank,
// and submits only on the review step when allowSubmit is set (otherwise it stops for the user).
// NOTE: collect + apply are covered by jsdom tests but NOT yet verified against a live Indeed run.
//
// shared.js (loaded before this file) provides buildSearchUrl (LinkedIn-only — not used here),
// postingKey and logScreenshot. The small DOM helpers below are local to this script; Indeed
// pages never load content.js, so there is no collision with its same-named helpers.

// Set by a STOP message so an in-flight collect() or apply() stops between steps.
let stopRequested = false;

// The labels of questions the most recent answerStepQuestions() pass could not fill, so the
// hand-back to the user can name exactly what the bot got stuck on (instead of a generic message).
let lastUnansweredLabels = [];

// ---- small DOM helpers (mirror content.js; defined here because that file isn't loaded on Indeed) ----
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const compact = (value) => String(value ?? "").replace(/\s+/g, " ").trim();

// The text of the first selector that yields something non-empty under `root`.
const text = (root, selectors) => {
  for (const selector of selectors) {
    const element = root?.querySelector?.(selector);
    const value = compact(element?.innerText || element?.textContent);
    if (value) return value;
  }
  return "";
};

// Turn an Indeed "posted" phrase ("3 days ago", "Just posted") into an age in hours, or null.
const postedAgeHours = (value) => {
  const s = String(value || "").toLowerCase();
  if (/just posted|just now|today|minute/.test(s)) return (Number(s.match(/\d+/)?.[0] || 0) || 1) / 60;
  if (/hour/.test(s)) return Number(s.match(/\d+/)?.[0] || 0);
  if (/day/.test(s)) return Number(s.match(/\d+/)?.[0] || 0) * 24;
  if (/week/.test(s)) return Number(s.match(/\d+/)?.[0] || 0) * 168;
  if (/month/.test(s)) return Number(s.match(/\d+/)?.[0] || 0) * 720;
  return null;
};

const extractExperienceMentions = (description) => {
  const matches = String(description || "").match(/(?:\d+\s*(?:-|–|to)\s*\d+|\d+\+?)\s*(?:years?|yrs?)(?:\s+of\s+experience)?/gi) || [];
  return [...new Set(matches.map((x) => x.trim()))];
};

// ---- Indeed job ids ----------------------------------------------------------------------
// Indeed job ids appear in the URL as jk=<id> or vjk=<id>, and on a card as data-jk=<id>. On the
// smartapply apply form the key is nested inside an encoded continue/return URL (jk%3D...), so try
// the decoded URL too — background matches the apply tab to the job by this id (pageJobId).
const indeedJobIdFrom = (value) => {
  const raw = String(value || "");
  const direct = raw.match(/[?&](?:vjk|jk)=([0-9a-fA-F]+)/)?.[1];
  if (direct) return direct;
  try {
    return decodeURIComponent(raw).match(/[?&](?:vjk|jk)=([0-9a-fA-F]+)/)?.[1] || "";
  } catch {
    return "";
  }
};

// The Indeed origin to build canonical URLs against: the current regional domain
// (in.indeed.com, uk.indeed.com, …) when we're on Indeed, else the generic domain. Read from
// location.href (not location.hostname) to match how the rest of the codebase reads location.
const indeedOrigin = () => {
  const here = new URL(location.href);
  return /(^|\.)indeed\.com$/i.test(here.hostname) ? here.origin : "https://www.indeed.com";
};

// The job id a card names, from its own data-jk, a descendant's data-jk, or its title span id.
function cardJobId(card) {
  const own = card?.getAttribute?.("data-jk");
  if (own) return String(own);
  const holder = card?.querySelector?.("[data-jk]");
  if (holder) return String(holder.getAttribute("data-jk"));
  const titleId = card?.querySelector?.('[id^="jobTitle-"]')?.id || "";
  return titleId.match(/^jobTitle-(.+)$/)?.[1] || "";
}

// Indeed wraps each result in .job_seen_beacon; the inner .cardOutline carries data-jk. Try the
// most specific container first, then looser fallbacks, keeping only cards that have a job id.
const INDEED_CARD_SELECTORS = [
  "#mosaic-provider-jobcards .job_seen_beacon",
  ".job_seen_beacon",
  ".cardOutline[data-jk]",
  "li [data-jk]",
  "[data-jk]",
];

function indeedCards() {
  for (const selector of INDEED_CARD_SELECTORS) {
    const found = [...document.querySelectorAll(selector)].filter((card) => cardJobId(card));
    if (found.length) return found;
  }
  return [];
}

async function waitForIndeedCards(timeout = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (indeedCards().length) return true;
    await sleep(250);
  }
  return indeedCards().length > 0;
}

// Build an Indeed search URL on the current regional domain (q -> term, l -> location, start -> page).
function buildIndeedSearchUrl(search, start = 0) {
  const url = new URL("/jobs", indeedOrigin());
  if (search.term) url.searchParams.set("q", search.term);
  if (search.location) url.searchParams.set("l", search.location);
  if (start) url.searchParams.set("start", String(start));
  return url.toString();
}

// The right-hand detail pane, when Indeed's two-pane desktop layout has opened one.
const detailPane = () =>
  document.querySelector(
    "#jobsearch-ViewjobPaneWrapper, .jobsearch-RightPane, [data-testid='viewjob-main-content'], [id^='vjs-container']"
  ) || document;

const DETAIL_DESCRIPTION_SELECTORS = [
  "#jobDescriptionText",
  "[data-testid='jobsearch-JobComponent-description']",
  ".jobsearch-JobComponent-description",
  "[data-testid='viewjob-job-content']",
];

// After clicking a card, wait for the detail pane's description to appear and differ from the
// one that was showing before the click (so we don't read the previous job's text).
async function waitForDetail(previousDescription, timeout = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const now = text(document, DETAIL_DESCRIPTION_SELECTORS);
    if (now && now !== previousDescription) return true;
    await sleep(200);
  }
  return Boolean(text(document, DETAIL_DESCRIPTION_SELECTORS));
}

// Whether the open job (detail pane or viewjob) applies off-site: Indeed shows "Apply on company
// site" / "Apply on employer site" for these. The bot can't drive an external form, so such jobs
// are dropped at collection time (never surfaced to apply to). "Update resume to apply" is NOT
// external — it's an Indeed-side onboarding gate the bot can clear — so it's deliberately excluded.
function detailApplyIsExternal(scope) {
  const root = scope || document;
  return [...root.querySelectorAll("button, a[role=button], a")].some(
    (b) => isVisible(b) && /apply on (the )?(company|employer)('s)? (site|website)/i.test(buttonLabel(b))
  );
}

// Read one Indeed card. Card-level fields (title/company/location/salary) are always available;
// the full description is a best-effort read of the detail pane and never fatal.
async function collectIndeedCard(card, search, page, configuredExperienceYears, delayMs) {
  const id = cardJobId(card);
  if (!id) throw new Error("Job ID not found");

  const title = text(card, ["h2.jobTitle span[id^='jobTitle-']", "h2.jobTitle a", ".jobTitle", "[id^='jobTitle-']"]);
  const company = text(card, ["[data-testid='company-name']", ".companyName", "[data-company-name='true']"]);
  const jobLocation = text(card, ["[data-testid='text-location']", ".companyLocation", "[data-testid='job-location']"]);
  const salaryOrType = text(card, [
    "[data-testid*='salary-snippet-container']",
    "[data-testid^='attribute_snippet']",
    ".salary-snippet-container",
    ".metadata.salary-snippet-container",
  ]);
  const cardText = compact(card.innerText || card.textContent);
  const easilyApply = /easily apply/i.test(cardText);
  const posted = cardText.match(/just posted|today|\d+\+?\s*(?:minute|hour|day|week|month)s?\s*ago/i)?.[0] || "";

  // Best-effort: open the detail pane to read the full description. Never fatal — a job with no
  // description is still returned (collection_status "partial") so the run doesn't stall.
  let description = "";
  let header = "";
  let externalApply = false;
  try {
    const clickTarget =
      card.querySelector("h2.jobTitle a, a.jcs-JobTitle, [id^='jobTitle-']") || card;
    const before = text(document, DETAIL_DESCRIPTION_SELECTORS);
    card.scrollIntoView({ block: "center" });
    clickTarget.click();
    await sleep(delayMs);
    await waitForDetail(before, 8000);
    const detail = detailPane();
    // "Apply on company site" jobs apply off-site — flag them so collect() drops them. The detail
    // pane's apply action sits outside the description wrapper, so check it and the document.
    externalApply = detailApplyIsExternal(detail) || detailApplyIsExternal(document);
    // The pane's title can render before its description body, so poll briefly (and fall back to a
    // document-wide read) rather than settling for an empty description — fewer "partial" jobs.
    const readDescription = () =>
      text(detail, DETAIL_DESCRIPTION_SELECTORS) || text(document, DETAIL_DESCRIPTION_SELECTORS);
    description = readDescription();
    for (let waited = 0; !description && !stopRequested && waited < 3000; waited += 250) {
      await sleep(250);
      description = readDescription();
    }
    header = text(detail, [
      "[data-testid='jobsearch-JobInfoHeader-title']",
      "[data-testid='vj-job-title']",
      "h1",
    ]);
  } catch (error) {
    console.warn("[JobCollector] Indeed detail pane did not open for", id, "-", error.message);
  }

  return {
    job_id: id,
    platform: "indeed",
    title,
    company,
    location: jobLocation,
    url: `${indeedOrigin()}/viewjob?jk=${id}`,
    search_term: search.term,
    page,
    posted_text: posted,
    posted_age_hours: postedAgeHours(posted),
    search_url: location.href,
    review_decision: "pending",
    filter_reasons: [],
    about_the_job: description,
    description,
    header_details: header,
    job_criteria: salaryOrType,
    hiring_team: "",
    about_company: "",
    experience_mentions: extractExperienceMentions(description),
    configured_experience_years: configuredExperienceYears,
    easily_apply: easilyApply,
    external_apply: externalApply,
    collection_status: description ? "collected" : "partial",
    match: {
      job_id: id,
      score: null,
      status: "needs_review",
      reason: description ? "Not scored yet." : "Description unavailable.",
    },
  };
}

// What the page held when no card was found, shown in the error so the layout can be supported.
function indeedDiagnostics() {
  const count = (selector) => {
    try {
      return document.querySelectorAll(selector).length;
    } catch {
      return 0;
    }
  };
  let version = "?";
  try {
    version = chrome.runtime.getManifest().version;
  } catch {
    /* manifest not available */
  }
  return [
    `v${version}`,
    `path ${location.pathname}`,
    `data-jk ${count("[data-jk]")}`,
    `beacons ${count(".job_seen_beacon")}`,
    `challenge ${blockingChallenge()}`,
    `modal ${count('[role="dialog"], [aria-modal="true"]')}`,
    `text "${compact(document.body?.innerText).slice(0, 120)}"`,
  ].join("; ");
}

// Indeed interrupts pages with modal interstitials — a Terms-of-Service update, cookie consent, a
// "save your search" nudge — that sit over the job list or the apply form and block the bot. When
// one is showing, click a known SAFE dismiss control. Never clicks a destructive or ambiguous
// button: only an allow-list of accept/continue/close actions, preferring buttons inside a modal.
const INTERSTITIAL_DISMISS_SELECTORS = [
  "#onetrust-accept-btn-handler",
  '[data-testid="accept-cookies"]',
  '[data-gnav-element-name="CookiePrivacyConsentBanner-accept"]',
];
// Inside a real modal, a Continue/OK/Close/dismiss button IS the way to close it.
const INTERSTITIAL_DISMISS_TEXT = /^(accept terms|accept all|accept( cookies)?|i agree|agree|got it|continue|ok(ay)?|dismiss|close|not now|maybe later|no thanks)$/i;
// Across the bare page (no modal detected) only an UNAMBIGUOUS consent button is safe to click:
// never a wizard control like "Continue"/"OK", which legitimately drives the apply form itself.
const INTERSTITIAL_CONSENT_TEXT = /^(accept terms|accept all|accept( cookies)?|i agree|agree|got it)$/i;

function dismissInterstitials() {
  let dismissed = false;
  for (const selector of INTERSTITIAL_DISMISS_SELECTORS) {
    const el = document.querySelector(selector);
    if (el && isVisible(el)) {
      el.click();
      dismissed = true;
    }
  }
  const modals = [...document.querySelectorAll(
    '[role="dialog"], [aria-modal="true"], .icl-Modal, [data-testid*="odal"], [id*="odal"]'
  )].filter(isVisible);
  // Only scan the whole document (with the strict consent regex) when there is no modal, so the
  // apply walker's own Continue/OK buttons are never clicked out from under it.
  const targets = modals.length
    ? modals.map((root) => ({ root, pattern: INTERSTITIAL_DISMISS_TEXT }))
    : [{ root: document, pattern: INTERSTITIAL_CONSENT_TEXT }];
  for (const { root, pattern } of targets) {
    const button = [...root.querySelectorAll("button, a[role=button]")].find(
      (b) => isVisible(b) && pattern.test(compact(b.innerText || b.textContent))
    );
    if (button) {
      console.log("[JobCollector] dismissing an Indeed interstitial:", compact(button.innerText || button.textContent));
      button.click();
      dismissed = true;
    }
  }
  return dismissed;
}

// A human-verification challenge (not a dismissible modal) genuinely blocks the page; the user has
// to solve it. Only counts a VISIBLE one so Indeed's hidden invisible-recaptcha isn't mistaken for it.
function blockingChallenge() {
  return [...document.querySelectorAll(
    "#challenge, [action*='challenge'], iframe[src*='captcha'], iframe[title*='challenge' i], iframe[src*='hcaptcha'], iframe[src*='recaptcha/api2/bframe']"
  )].some(isVisible);
}

async function collect(config) {
  stopRequested = false;
  const all = [];
  let cardsFound = false;
  const seen = new Set((config.collectedJobIds || []).map(String));
  const postings = new Set(config.collectedPostings || []);
  const totalLimit = Number.isInteger(config.maxTotalJobs) && config.maxTotalJobs > 0 ? config.maxTotalJobs : Infinity;
  console.log("[JobCollector] Indeed collect() called with config:", config, "current URL:", location.href);

  searches: for (const search of config.searches || []) {
    if (seen.size >= totalLimit) break;
    // If we're not already on this search's results page, open it and ask the user to press Start
    // again (mirrors LinkedIn: each navigation reloads and re-injects this content script).
    const here = new URL(location.href);
    const sameSearch = /^\/jobs\/?$/.test(here.pathname) && compact(here.searchParams.get("q")) === compact(search.term);
    if (!sameSearch) {
      location.href = buildIndeedSearchUrl(search, 0);
      return { ok: true, navigating: true, message: "Indeed search opened. Press Start again." };
    }
    // Indeed paginates with start= in steps of 10. Resume from whichever page the URL is on.
    const resumeStart = Number(new URL(location.href).searchParams.get("start") || 0);
    const resumePage = Math.floor(resumeStart / 10) + 1;
    for (let page = resumePage; page <= (search.maxPages || 1) && !stopRequested; page++) {
      if (seen.size >= totalLimit) break searches;
      const start = (page - 1) * 10;
      const current = new URL(location.href);
      if (Number(current.searchParams.get("start") || 0) !== start) {
        current.searchParams.set("start", String(start));
        location.href = current.toString();
        return { ok: true, navigating: true, message: `Indeed page ${page} opened. Press Start again.` };
      }
      // Clear any modal blocking the list, then wait; if still empty, try once more after a dismiss.
      dismissInterstitials();
      await waitForIndeedCards();
      if (!indeedCards().length && dismissInterstitials()) {
        await sleep(800);
        await waitForIndeedCards();
      }
      const cards = indeedCards().slice(0, search.maxJobs || 25);
      console.log("[JobCollector] Indeed found", cards.length, "cards on page", page);
      if (cards.length) cardsFound = true;
      for (const card of cards) {
        if (stopRequested) break;
        if (seen.size >= totalLimit) break searches;
        const cardId = cardJobId(card);
        if (cardId && seen.has(cardId)) continue;
        try {
          const collected = await collectIndeedCard(card, search, page, config.configuredExperienceYears, config.delayMs || 1500);
          if (!collected) continue;
          // "Apply on company site" jobs apply off-site — the bot can't drive them, so don't bring
          // them in at all (they never reach the dashboard or the apply queue).
          if (collected.external_apply) {
            console.log("[JobCollector] skipping an off-site ('Apply on company site') Indeed job", cardId);
            continue;
          }
          if (seen.has(String(collected.job_id))) continue;
          const posting = postingKey(collected);
          if (posting && postings.has(posting)) {
            console.log("[JobCollector] skipping a repeat of an already collected Indeed job", cardId);
            continue;
          }
          if (posting) postings.add(posting);
          seen.add(String(collected.job_id));
          all.push(collected);
          console.log("[JobCollector] Indeed collected", all.length, "-", collected.title, "@", collected.company);
        } catch (error) {
          console.error("[JobCollector] error collecting an Indeed card:", error);
          const id = cardJobId(card);
          if (id && !seen.has(String(id))) {
            seen.add(String(id));
            all.push({
              job_id: id,
              platform: "indeed",
              title: text(card, ["h2.jobTitle", ".jobTitle"]),
              company: text(card, ["[data-testid='company-name']"]),
              location: text(card, ["[data-testid='text-location']"]),
              url: `${indeedOrigin()}/viewjob?jk=${id}`,
              search_term: search.term,
              page,
              posted_text: "",
              posted_age_hours: null,
              search_url: location.href,
              review_decision: "pending",
              filter_reasons: [],
              about_the_job: "",
              collection_error: error.message,
              configured_experience_years: config.configuredExperienceYears,
              collection_status: "error",
              match: { job_id: id, score: null, status: "needs_review", reason: "Description unavailable." },
            });
          }
        }
        await chrome.runtime.sendMessage({
          type: "JOBS_UPDATED",
          jobs: all,
          runState: { status: "running", collected: all.length, searchTerm: search.term, page },
        });
      }
    }
  }

  console.log("[JobCollector] Indeed collection finished, total collected:", all.length);
  // Nothing readable in the whole run: say so, or the dashboard just looks empty.
  if (!cardsFound && !seen.size && !stopRequested) {
    const diagnostics = indeedDiagnostics();
    console.log("[JobCollector] No Indeed job cards found. Page details:", diagnostics);
    // A human-verification challenge needs the user; say so plainly instead of blaming the layout.
    if (blockingChallenge()) {
      return {
        ok: false,
        error: "Indeed is showing a human-verification challenge on this tab. Open the Indeed tab, complete it, then press Start again." +
          ` [Details: ${diagnostics}]`,
      };
    }
    return {
      ok: false,
      error:
        "No jobs could be read from Indeed for this search. If that tab lists jobs, this extension version can't read its layout yet; otherwise widen your filters." +
        ` [Details: ${diagnostics}]`,
    };
  }
  await chrome.runtime.sendMessage({
    type: "JOBS_UPDATED",
    jobs: all,
    runState: { status: stopRequested ? "stopped" : "completed", collected: all.length, completedAt: new Date().toISOString() },
  });
  return { ok: true, count: all.length, limitReached: seen.size >= totalLimit };
}

// ---- Indeed apply (smartapply.indeed.com wizard) ------------------------------------------
//
// SAFETY: applying SUBMITS a real job application, and this flow has NOT been verified end-to-end
// on a live Indeed job yet. Until a live dry-run confirms it reaches the review step correctly,
// the walker STOPS at review WITHOUT submitting (status "manual"), so nothing is sent by accident.
// Flip INDEED_ALLOW_SUBMIT to true (or pass payload.allowSubmit) once a dry-run has been watched.
const INDEED_ALLOW_SUBMIT = false;

const APPLICATION_STEP_LIMIT = 12;

const onSmartApply = () => /(^|\.)smartapply\.indeed\.com$/i.test(new URL(location.href).hostname);

// Report application progress to the background worker, in content.js's APPLICATION_STATE shape, so
// the dashboard's application state machine reacts to Indeed exactly as it does to LinkedIn.
async function reportApplicationState(job, state) {
  await chrome.runtime.sendMessage({ type: "APPLICATION_STATE", state: { job, ...state } }).catch(() => {});
}

const isVisible = (el) => {
  if (!el) return false;
  const rect = el.getBoundingClientRect?.();
  if (!rect || !(rect.width || rect.height)) return false;
  const style = typeof getComputedStyle === "function" ? getComputedStyle(el) : null;
  return !style || (style.visibility !== "hidden" && style.display !== "none");
};

const buttonLabel = (el) =>
  compact(`${el?.innerText || el?.textContent || ""} ${el?.getAttribute?.("aria-label") || ""}`);

// The step's primary advance button. Its data-testid is hashed per job, so match on text. Besides
// "Continue", the last pre-review step's button reads "Review your application" (it advances to the
// review step), so treat that as an advance too. Never return the exit ("Save and …"), the review
// step's own "Submit your application", or feedback buttons.
function continueButton() {
  const stable = document.querySelector('[data-testid="continue-button"]');
  if (stable && isVisible(stable)) return stable;
  return (
    [...document.querySelectorAll("button")].find(
      (b) =>
        isVisible(b) &&
        /^(continue|review your application|review application)\b/i.test(buttonLabel(b)) &&
        !/save and|report an issue/i.test(buttonLabel(b))
    ) || null
  );
}

// The review step's Submit button. Its data-testid is stable on most jobs, but some review
// layouts drop it; the button then only reads "Submit your application", so fall back to text.
const submitButton = () => {
  const stable = document.querySelector('[data-testid="submit-application-button"]');
  if (stable && isVisible(stable)) return stable;
  return (
    [...document.querySelectorAll("button, a[role=button]")].find(
      (b) => isVisible(b) && /^submit\b.*\bapplication\b/i.test(buttonLabel(b))
    ) || null
  );
};

// The confirmation shown after a successful submit.
const applySubmitted = () =>
  /your application has been submitted/i.test(compact(document.querySelector("h1")?.textContent)) ||
  Boolean(document.querySelector('[data-testid="post-apply-page"], [data-testid="application-confirmation"]'));

// A fingerprint of the current wizard step, to tell whether clicking Continue advanced it.
function stepSignature() {
  const heading = compact(document.querySelector('[data-testid$="-heading"], h1, legend')?.textContent).slice(0, 80);
  const fields = document.querySelectorAll("input:not([type=hidden]), textarea, select, [role=radio]").length;
  return `${new URL(location.href).pathname}|${heading}|${fields}`;
}

// The job's Apply button on a viewjob page (starts smartapply). Clicking it navigates away; the
// application then resumes on smartapply (background re-sends RESUME_APPLY after the navigation).
function viewjobApplyButton() {
  const bySelector = document.querySelector(
    '#indeedApplyButton, [data-testid="indeedApplyButton"] button, [data-testid="viewjob-indeed-apply"] button, [data-testid="primary-apply-action"] button, [data-testid="indeedApplyButton"], [data-testid="viewjob-indeed-apply"]'
  );
  if (bySelector && isVisible(bySelector)) return bySelector;
  return (
    [...document.querySelectorAll("button, a[role=button]")].find(
      (b) =>
        isVisible(b) &&
        /^(easily )?apply( now)?\b/i.test(buttonLabel(b)) &&
        // "Apply on company site" / "Apply on employer site" leave Indeed entirely — clicking them
        // navigates off-site and the bot can't drive the external form, so don't treat them as the
        // Indeed Apply button (they're surfaced as a manual hand-back instead).
        !/on (the )?(company|employer)('s)? (site|website)/i.test(buttonLabel(b))
    ) || null
  );
}

async function waitFor(predicate, timeout = 8000, poll = 250) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (predicate()) return true;
    await sleep(poll);
  }
  return Boolean(predicate());
}

// ---- Indeed apply: answer screening questions from the backend answer-bank -----------------
// Mirrors content.js's LinkedIn flow: read the step's UNANSWERED questions, ask the background
// worker (which calls the user's backend), and fill the fields. Pre-filled fields (name, phone,
// address, an already-selected resume) are never touched. Nothing is guessed — a question the
// backend can't answer is left blank, so Continue won't advance and the walker stops for the user.

// React-safe value setter: drive the prototype's native setter + input/change so React sees the edit.
function setNativeValue(element, value) {
  const prototype = Object.getPrototypeOf(element);
  const descriptor = Object.getOwnPropertyDescriptor(prototype, "value");
  if (descriptor?.set) descriptor.set.call(element, value);
  else element.value = value;
  element.dispatchEvent(new Event("input", { bubbles: true }));
  element.dispatchEvent(new Event("change", { bubbles: true }));
}

const sameAnswer = (a, b) => {
  const l = compact(a).toLowerCase();
  const r = compact(b).toLowerCase();
  return Boolean(l && r) && l === r;
};

// The option matching an answer: exact first, then an unambiguous leading match ("Yes, I am" -> "Yes").
function chooseOption(options, answer) {
  const exact = options.find((o) => sameAnswer(o.value, answer) || sameAnswer(o.label, answer));
  if (exact) return exact;
  let text = compact(answer).toLowerCase();
  if (text === "true") text = "yes";
  if (text === "false") text = "no";
  if (!text) return null;
  const leading = options.filter((o) => {
    const label = compact(o.label || o.value).toLowerCase();
    return label && (text === label || text.startsWith(`${label} `) || text.startsWith(`${label},`) || text.startsWith(`${label}.`));
  });
  return leading.length === 1 ? leading[0] : null;
}

const labelForId = (id) => {
  if (!id) return null;
  try {
    return document.querySelector(`label[for="${typeof CSS !== "undefined" && CSS.escape ? CSS.escape(id) : id}"]`);
  } catch {
    return null;
  }
};

// The human-readable label for a field or group, from aria-labelledby, a <label>, or a <fieldset>.
function fieldLabel(el) {
  const byIds = (el.getAttribute?.("aria-labelledby") || "")
    .split(/\s+/).map((id) => document.getElementById(id)).filter(Boolean)
    .map((n) => compact(n.innerText || n.textContent)).join(" ");
  if (byIds) return byIds;
  const own = labelForId(el.getAttribute?.("id"));
  if (own) return compact(own.innerText || own.textContent);
  const wrap = el.closest?.("label");
  if (wrap) return compact(wrap.innerText || wrap.textContent);
  const legend = el.closest?.("fieldset")?.querySelector("legend");
  if (legend) return compact(legend.innerText || legend.textContent);
  const group = el.closest?.('[role="group"], [role="radiogroup"]');
  if (group?.getAttribute("aria-label")) return compact(group.getAttribute("aria-label"));
  return "";
}

const optionLabel = (input) => {
  const lab = labelForId(input.getAttribute("id")) || input.closest("label");
  return compact(lab?.innerText || lab?.textContent || input.getAttribute("aria-label") || input.value);
};

// The QUESTION label for a radio/checkbox group — the fieldset legend or group label, NOT the
// clicked option's own <label> (which is the answer text like "Yes"). Falls back to a nearby heading.
function groupLabel(el) {
  const legend = el.closest?.("fieldset")?.querySelector("legend");
  if (legend) return compact(legend.innerText || legend.textContent);
  const group = el.closest?.('[role="group"], [role="radiogroup"]');
  if (group) {
    const labelled = document.getElementById(group.getAttribute("aria-labelledby") || "");
    if (labelled) return compact(labelled.innerText || labelled.textContent);
    if (group.getAttribute("aria-label")) return compact(group.getAttribute("aria-label"));
  }
  for (let node = el.parentElement, hops = 0; node && hops < 5; node = node.parentElement, hops++) {
    const heading = node.querySelector("legend, h1, h2, h3, h4, [role=heading]");
    const textValue = compact(heading?.innerText || heading?.textContent);
    if (textValue) return textValue;
  }
  return "";
}

// The current wizard step's heading/title — a last-resort label for a field whose own label can't
// be read, so the question is still sent to the backend (with the screenshot, it reads the form)
// instead of being silently dropped. Also named in the hand-back so the user knows which step stuck.
function stepHeadingText() {
  const el = document.querySelector('[data-testid$="-heading"], main h1, main legend, h1, legend, [role="heading"]');
  return compact(el?.innerText || el?.textContent || "").slice(0, 100);
}

// Optional data-sharing / marketing checkboxes that must never be auto-ticked, however a layout
// labels them (mirrors agreeToRequiredConsents' guard).
const OPTIONAL_OPT_IN = /save my answers|share these answers|for pre-?filling|marketing|promotional|newsletter/i;

// Collect matches across the document AND any open shadow roots on the page. Indeed renders some
// smartapply steps as web components whose fields live in a shadow root that a plain
// document.querySelectorAll can't see — which is why a step can look empty while it clearly has a
// question the user can see. Closed shadow roots and cross-origin iframes stay unreachable.
function deepQueryAll(selector, root = document) {
  const out = [...root.querySelectorAll(selector)];
  for (const el of root.querySelectorAll("*")) {
    if (el.shadowRoot) out.push(...deepQueryAll(selector, el.shadowRoot));
  }
  return out;
}

// The step's UNANSWERED questions. Pre-filled fields are excluded, so the walker never overwrites
// the member's contact/address/resume — only what still needs an answer is returned.
function indeedStepQuestions() {
  const questions = [];
  const heading = stepHeadingText();

  // Radio groups (by name, else shared testid, else fieldset).
  const groups = new Map();
  for (const input of deepQueryAll('input[type="radio"]').filter(isVisible)) {
    const key = input.name || input.getAttribute("data-testid") || `fs:${[...document.querySelectorAll("fieldset")].indexOf(input.closest("fieldset"))}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(input);
  }
  for (const [key, inputs] of groups) {
    if (inputs.some((i) => i.checked)) continue; // already answered
    const label = groupLabel(inputs[0]) || heading;
    if (!label) continue;
    questions.push({ key: `radio:${key}`, label, type: "radio", options: inputs.map((i) => ({ value: i.value, label: optionLabel(i) })), inputs });
  }

  // Selects with nothing chosen yet.
  for (const select of deepQueryAll("select").filter(isVisible)) {
    const chosen = select.options[select.selectedIndex];
    if (chosen && chosen.value && !/^(select|choose|please)/i.test(chosen.text)) continue;
    const label = fieldLabel(select) || heading;
    if (!label) continue;
    questions.push({ key: `select:${label}`, label, type: "select",
      options: [...select.options].filter((o) => o.value).map((o) => ({ value: o.value, label: compact(o.text) })), inputs: [select] });
  }

  // Checkbox questions: a visible, still-unchecked checkbox that isn't one of the optional
  // data-sharing opt-ins. Required consents are ticked earlier by agreeToRequiredConsents (so
  // they're already checked and skipped here); what's left is a real question — e.g. a work-
  // authorization "I am authorized to work in the US" box — answered via the backend (ticked only
  // on an affirmative answer), which otherwise silently stalls the step.
  for (const box of deepQueryAll('input[type="checkbox"]').filter(isVisible)) {
    if (box.checked || box.disabled) continue;
    // Use the checkbox's OWN label only (no heading fallback): a real eligibility box carries its
    // own text, while an optional opt-in's text often sits in a plain <div> we then can't read —
    // and an unreadable checkbox is safer skipped than ticked from a generic heading.
    const label = fieldLabel(box) || compact(box.closest("label, li, fieldset, [role=group]")?.innerText || "");
    if (!label || OPTIONAL_OPT_IN.test(label)) continue;
    questions.push({ key: `check:${label}`, label, type: "checkbox", options: [], inputs: [box] });
  }

  // Empty text / number / tel inputs and textareas (skip Indeed's recaptcha token field).
  for (const field of deepQueryAll('input[type="text"], input[type="number"], input[type="tel"], textarea').filter(isVisible)) {
    if (field.getAttribute("data-testid") === "g-recaptcha-response" || compact(field.value)) continue;
    const label = fieldLabel(field) || heading;
    if (!label) continue;
    questions.push({ key: `text:${label}`, label, type: "text", options: [], inputs: [field] });
  }
  return questions;
}

// The question text sent to the backend: "<label> (<opt1>/<opt2>)" for a choice, else the label.
const questionTextForApi = (q) => {
  const options = (q.options || []).map((o) => o.label || o.value).filter(Boolean);
  return options.length ? `${q.label} (${options.join("/")})` : q.label;
};

function applyAnswerToQuestion(q, answer) {
  if (answer === undefined || answer === null || answer === "") return false;
  if (q.type === "radio") {
    const option = chooseOption(q.options, typeof answer === "boolean" ? (answer ? "Yes" : "No") : answer);
    const index = option ? q.options.indexOf(option) : -1;
    if (index < 0) return false;
    if (!q.inputs[index].checked) q.inputs[index].click();
    return q.inputs[index].checked;
  }
  if (q.type === "select") {
    const option = chooseOption(q.options, String(answer));
    if (!option) return false;
    setNativeValue(q.inputs[0], option.value);
    return true;
  }
  if (q.type === "checkbox") {
    // A single checkbox question (e.g. "I'm authorized to work in the US"). Tick it only on an
    // affirmative answer; a "no" leaves it unticked (so a required box stays empty and the step
    // hands back rather than certifying something untrue).
    const yes = typeof answer === "boolean"
      ? answer
      : /^\s*(yes|true|y|agree|accept|acknowledge|authorized|authorised|eligible|i\s+(agree|do|am|have|can|consent|certify|confirm|acknowledge))\b/i.test(compact(answer));
    if (yes && !q.inputs[0].checked) q.inputs[0].click();
    // "Applied" means we acted on the answer: ticked for yes, intentionally left alone for no.
    return yes ? q.inputs[0].checked : true;
  }
  setNativeValue(q.inputs[0], String(answer));
  return true;
}

// Ask the background worker (which calls the user's backend) to answer the given question strings.
async function sendAnswerRequest(message) {
  let timer;
  try {
    return await Promise.race([
      chrome.runtime.sendMessage(message),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Answer API timeout.")), 55000); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Fill the step's unanswered questions: first from any pre-seeded answers, then by asking the
// backend for the rest. With { screenshot: true } the form image is sent along so the backend can
// read a field the plain question text couldn't resolve — the same fallback the LinkedIn flow uses.
// Returns true only when every question was answered. (indeedStepQuestions() returns only the
// still-unanswered fields, so a second call naturally re-asks just what the first pass left.)
async function answerStepQuestions(payload, { screenshot = false } = {}) {
  lastUnansweredLabels = [];
  const questions = indeedStepQuestions();
  if (!questions.length) return true;

  const seeded = payload?.answers || {};
  const unresolved = [];
  for (const q of questions) {
    const pre = seeded[q.key] ?? seeded[q.label];
    if (pre !== undefined && applyAnswerToQuestion(q, pre)) continue;
    unresolved.push(q);
  }
  if (!unresolved.length) return true;

  const apiQuestions = unresolved.map(questionTextForApi);
  const request = {
    type: "ANSWER_APPLICATION_QUESTIONS",
    questions: apiQuestions,
    preferences: payload?.profile?.preferences || {},
    withScreenshot: screenshot,
  };
  console.log(
    `[JobCollector] Indeed asking backend to answer${screenshot ? " (with screenshot)" : ""}:`,
    apiQuestions
  );
  let response = await sendAnswerRequest(request).catch((e) => ({ ok: false, error: e.message }));
  // One retry for a transient network/server failure before giving up on this pass.
  if (!response?.ok) {
    console.warn("[JobCollector] Indeed answer API attempt failed, retrying:", response?.error);
    response = await sendAnswerRequest(request).catch((e) => ({ ok: false, error: e.message }));
  }
  if (!response?.ok) {
    console.warn("[JobCollector] Indeed answer API failed:", response?.error);
    lastUnansweredLabels = unresolved.map((q) => q.label).filter(Boolean);
    return false;
  }

  const unanswered = [];
  unresolved.forEach((q, i) => {
    const value = (response.answers && (response.answers[q.label] ?? response.answers[apiQuestions[i]])) ?? response.list?.[i]?.answer;
    if (value === undefined || value === null || value === "" || !applyAnswerToQuestion(q, value)) {
      console.warn("[JobCollector] no usable backend answer for:", q.label);
      if (q.label) unanswered.push(q.label);
    }
  });
  lastUnansweredLabels = unanswered;
  await sleep(300); // let React settle the applied values before Continue
  return unanswered.length === 0;
}

// ---- Indeed apply: resume step (choose an existing resume, or upload the backend one) ----------
const RESUME_LABEL = /\b(resume|cv|curriculum\s*vitae)\b/i;
const NOT_RESUME = /cover[\s_-]*letter|certificate|portfolio|photo|transcript/i;
// The control that reveals the hidden file input when a resume is already on file, so a different
// (here: tailored) resume can be uploaded in its place.
const USE_DIFFERENT_RESUME =
  /use (a )?different (resume|cv)|upload (a )?(new|different|another) (resume|cv)|replace (resume|cv)|change (resume|cv)/i;

function dataUrlToFile(file) {
  if (!file?.dataUrl) return null;
  const [meta, encoded] = String(file.dataUrl).split(",");
  if (!encoded) return null;
  const mime = meta.match(/data:([^;]+)/)?.[1] || file.type || "application/pdf";
  const bytes = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
  return new File([bytes], file.name || "resume.pdf", { type: mime });
}

function setFileInput(input, file) {
  const asFile = dataUrlToFile(file);
  if (!asFile) return false;
  const transfer = new DataTransfer();
  transfer.items.add(asFile);
  input.files = transfer.files;
  input.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  input.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
  return true;
}

// A resume file input, even when it's visually hidden behind a styled button. Identified by its
// resume-related context.
function findResumeFileInput() {
  return [...document.querySelectorAll('input[type="file"]')].find((input) => {
    const context = `${input.getAttribute("name") || ""} ${input.getAttribute("aria-label") || ""} ${compact(input.closest("fieldset, section, form, div")?.innerText || "")}`;
    return RESUME_LABEL.test(context) && !NOT_RESUME.test(context);
  });
}

// Upload `file` to the resume step, replacing whatever resume is already selected. When Indeed shows
// an existing resume and no upload input, click "Use a different resume" first to reveal one. Returns
// true once the file is attached.
async function replaceResumeWithUpload(file) {
  let input = findResumeFileInput();
  if (!input) {
    const trigger = [...document.querySelectorAll('button, a, [role="button"]')].find(
      (el) => isVisible(el) && USE_DIFFERENT_RESUME.test(buttonLabel(el))
    );
    if (trigger) {
      console.log('[JobCollector] Indeed: clicking "Use a different resume" to upload our resume.');
      trigger.click();
      await waitFor(() => Boolean(findResumeFileInput()), 4000);
      input = findResumeFileInput();
    }
  }
  if (!input || !setFileInput(input, file)) return false;
  // Indeed re-renders the resume card after processing the file; give it a moment before Continue.
  await sleep(800);
  return true;
}

// True when the resume step already shows a resume whose filename matches `name` — i.e. the same
// file we'd otherwise upload is already on the application, so re-uploading it is wasteful. Best
// effort by filename (Indeed renders the resume's filename as text); a storage-renamed file won't
// match and is simply re-uploaded, which still lands the right resume.
function resumeAlreadyOnPage(name) {
  const base = compact(name || "").toLowerCase();
  if (!base) return false;
  return compact(document.body?.innerText || "").toLowerCase().includes(base);
}

// The smartapply resume step is usually a chooser of the member's uploaded resumes, often with one
// already selected (Indeed's stored resume). The application must use OUR resume — the one tailored
// to this job, or, when none was tailored, the default resume uploaded during Get Started — never
// whatever Indeed happens to have on file. So unless that exact file is already selected, upload
// ours (clicking "Use a different resume" to reveal the input when a resume is already shown).
// Falls back to Indeed's own chooser only if our resume can't be fetched or uploaded.
async function handleResumeStep() {
  let backendResume = null;
  try {
    const response = await chrome.runtime.sendMessage({ type: "GET_BACKEND_RESUME" });
    if (response?.ok && response.file?.dataUrl) backendResume = response;
    else if (response && !response.ok)
      console.warn("[JobCollector] Indeed: backend resume unavailable.", response.error || "");
  } catch (e) {
    console.warn("[JobCollector] Indeed: could not fetch the backend resume:", e.message);
  }

  if (backendResume?.file) {
    const label = backendResume.tailored ? "tailored" : "Get Started";
    // The default (Get Started) resume may already be the one on file — keep it, don't re-upload.
    // A tailored resume is always uploaded (its filename won't match Indeed's stored one anyway).
    if (!backendResume.tailored && resumeAlreadyOnPage(backendResume.file.name)) {
      console.log("[JobCollector] Indeed: the Get Started resume is already on file; keeping it.");
      return true;
    }
    if (await replaceResumeWithUpload(backendResume.file)) {
      console.log(`[JobCollector] Indeed: uploaded the ${label} resume.`);
      return true;
    }
    console.warn("[JobCollector] Indeed: couldn't upload the backend resume; using Indeed's chooser.");
  }

  // No backend resume (or its upload wasn't possible): keep Indeed's selection, or pick one if none.
  const radios = [...document.querySelectorAll('input[type="radio"]')].filter(isVisible);
  if (radios.length && !radios.some((r) => r.checked)) {
    const resumeOptions = radios.filter((r) => RESUME_LABEL.test(groupLabel(r) || ""));
    if (resumeOptions.length) {
      console.log("[JobCollector] Indeed: selecting the first available resume.");
      resumeOptions[0].click();
      await sleep(200);
      return true;
    }
  }
  return false;
}

// Tick a REQUIRED consent checkbox so a step can advance — e.g. the "Voluntary self identification"
// step's "Agree" to the recruiting company's privacy notice, which is the consent inherent to
// applying at all (the step won't advance without it). It NEVER enables the optional data-sharing
// opt-ins on that step ("Save my answers for pre-filling", "Share these answers with Indeed") —
// those stay at their default (off), so the user's data isn't shared beyond this one application.
function agreeToRequiredConsents() {
  let ticked = 0;
  for (const box of document.querySelectorAll('input[type="checkbox"]')) {
    if (!isVisible(box) || box.checked || box.disabled) continue;
    const label = compact(
      `${fieldLabel(box)} ${box.closest("label, li, fieldset, [role=group]")?.innerText || ""} ${box.getAttribute("aria-label") || ""}`
    );
    // Never enable optional sharing/marketing opt-ins, however a layout marks them.
    if (/save my answers|share these answers|for pre-?filling|marketing|promotional|newsletter/i.test(label)) continue;
    const required = box.required || box.getAttribute("aria-required") === "true";
    // A short agreement label ("Agree", "I agree", "I accept the terms") — short, so it can't match
    // the long descriptive text of a sharing opt-in.
    const shortAgreement = label.length <= 80 && /\b(i\s+)?(agree|accept|acknowledge|consent)\b|privacy notice|privacy policy|terms/i.test(label);
    if (!required && !shortAgreement) continue;
    box.scrollIntoView?.({ block: "center" });
    box.click();
    ticked += 1;
  }
  return ticked;
}

// Walk the smartapply wizard: advance pre-filled steps with Continue, choose/upload the resume,
// answer screening questions from the backend answer-bank, stop (handing back to the user) on a
// step it still can't complete, and submit only on the review step (when enabled).
async function runSmartApplyWizard(payload, allowSubmit) {
  const job = payload?.job || {};
  await reportApplicationState(job, { status: "opening" });
  for (let step = 0; step < APPLICATION_STEP_LIMIT; step++) {
    if (stopRequested) return { ok: false, status: "stopped", error: "Application stopped." };
    dismissInterstitials();
    // The review module is iframe-heavy and renders its Submit button late (it can also re-render
    // once as "1 new update"), so wait generously for a step's primary control to appear.
    await waitFor(() => continueButton() || submitButton() || applySubmitted(), 15000);

    if (applySubmitted()) {
      await reportApplicationState(job, { status: "submitted" });
      return { ok: true, status: "submitted" };
    }

    // Review step: the Submit button is present (stable testid, or "Submit your application" text).
    if (submitButton()) {
      if (!allowSubmit) {
        await reportApplicationState(job, { status: "manual" });
        return {
          ok: false, status: "manual", needsUser: true,
          reason: "Reached Indeed's review step. Auto-submit is off in this version — review and submit it yourself.",
        };
      }
      await reportApplicationState(job, { status: "submitting" });
      submitButton().click();
      if (await waitFor(applySubmitted, 10000)) {
        await reportApplicationState(job, { status: "submitted" });
        return { ok: true, status: "submitted" };
      }
      await reportApplicationState(job, { status: "manual" });
      return { ok: false, status: "manual", needsUser: true, reason: "Clicked Submit but Indeed did not confirm. Please finish it on Indeed." };
    }

    // An ordinary step: advance it, then check it actually moved on.
    const next = continueButton();
    if (!next) {
      // The primary button may still be rendering (slow/async review module). Don't give up on the
      // first miss: wait once more for submit/continue/confirmation, then re-run this same step.
      if (await waitFor(() => submitButton() || continueButton() || applySubmitted(), 12000)) {
        step -= 1;
        continue;
      }
      await reportApplicationState(job, { status: "manual" });
      return { ok: false, status: "manual", needsUser: true, reason: "This Indeed step has no Continue button the bot recognises. Please finish it on Indeed." };
    }
    // Choose/upload a resume if this is the resume step, tick any required consent (e.g. the
    // self-identification step's "Agree"), then fill any unanswered questions from the backend.
    await reportApplicationState(job, { status: "filling" });
    await handleResumeStep();
    agreeToRequiredConsents();
    // First ask the backend from the question text alone; if any field is still unanswered, ask
    // again WITH a screenshot so it can read the field from the form image (like LinkedIn).
    if (!(await answerStepQuestions(payload))) {
      await answerStepQuestions(payload, { screenshot: true });
    }
    const before = stepSignature();
    next.scrollIntoView?.({ block: "center" });
    next.click();
    // Advanced if the signature changes, Submit appears, or the page confirms submission.
    let advanced = await waitFor(() => submitButton() || applySubmitted() || stepSignature() !== before, 7000);
    if (!advanced) {
      // Still on the same step after answering + Continue. Before handing it back, make one more
      // screenshot-assisted pass over whatever's still unanswered, then Continue again — many steps
      // stall only on a single field the form image lets the backend read.
      await reportApplicationState(job, { status: "filling" });
      await answerStepQuestions(payload, { screenshot: true });
      const retryButton = continueButton();
      if (retryButton) {
        const beforeRetry = stepSignature();
        retryButton.scrollIntoView?.({ block: "center" });
        retryButton.click();
        advanced = await waitFor(() => submitButton() || applySubmitted() || stepSignature() !== beforeRetry, 7000);
      }
    }
    if (!advanced) {
      // Still stuck after the screenshot retry → the backend had no answer the field accepts (or
      // it's a field the bot can't fill). Hand it back to the user; nothing is guessed. The live
      // preview keeps streaming this tab, so the user can see exactly what it stopped on. Name the
      // specific question(s) that couldn't be filled so the user knows what to answer — and so a
      // recurring one can be added to the answer-bank / preferences.
      const stuck = lastUnansweredLabels.filter(Boolean);
      let named;
      if (stuck.length) {
        named = ` Couldn't answer: ${stuck.slice(0, 3).map((q) => `“${q}”`).join("; ")}${stuck.length > 3 ? ` (+${stuck.length - 3} more)` : ""}.`;
      } else {
        // No readable fields found at all. Point at what's likely in the way, so the next report is
        // specific (an embedded iframe and a cross-origin/custom widget can't be driven by the bot).
        const embedded = [...document.querySelectorAll("iframe")].some(isVisible);
        const widget = [...document.querySelectorAll('[role="combobox"], [aria-haspopup="listbox"], [contenteditable="true"]')].some(isVisible);
        named = embedded
          ? " Its question is inside an embedded form (iframe) the bot can't fill."
          : widget
            ? " It uses a dropdown/typeahead the bot couldn't fill."
            : " The bot couldn't find the question field on this step.";
      }
      await reportApplicationState(job, { status: "manual" });
      return {
        ok: false, status: "manual", needsUser: true,
        reason: `This Indeed step needs an answer we couldn't resolve, even from the form image.${named} Please answer it on Indeed and it'll continue.`,
      };
    }
  }
  await reportApplicationState(job, { status: "manual" });
  return { ok: false, status: "manual", needsUser: true, reason: "Indeed's application had more steps than expected; please finish it on Indeed." };
}

// ---- Indeed "rich profile" onboarding (indeed.com/onboarding/...) --------------------------
// Some jobs gate the application behind Indeed's profile onboarding: the viewjob Apply button reads
// "Update resume to apply", and clicking it opens /onboarding/rich-profile-… The one step we can
// clear deterministically is the resume confirm ("Is this your current resume?" → "Continue with
// this resume"); from there the flow continues (often straight into smartapply). We never click
// "Upload new resume" (needs a file) or "Continue to company site" (leaves Indeed), and any other
// onboarding step that needs the member's own input is handed back — nothing is guessed.
const onRichProfileOnboarding = () => {
  const url = new URL(location.href);
  return /(^|\.)indeed\.com$/i.test(url.hostname) && /\/onboarding\//i.test(url.pathname);
};

// The "Continue with this resume" button on the resume-confirm onboarding step. Explicitly excludes
// "Continue to company site" (off-site) and "Upload new resume" (needs a file upload).
function onboardingResumeContinueButton() {
  return (
    [...document.querySelectorAll("button, a[role=button]")].find(
      (b) =>
        isVisible(b) &&
        /continue with (this|my)\b.*\bresume/i.test(buttonLabel(b)) &&
        !/company site|employer site|upload/i.test(buttonLabel(b))
    ) || null
  );
}

// The "Update resume to apply" action on a viewjob page — the entry point into the rich-profile
// onboarding above (an <a> link or a <button>, depending on the layout).
const updateResumeToApplyButton = () =>
  [...document.querySelectorAll("button, a[role=button], a")].find(
    (b) => isVisible(b) && /update resume to apply/i.test(buttonLabel(b))
  ) || null;

// Drive Indeed's rich-profile onboarding: clear the resume-confirm step and let the flow continue.
// Any other onboarding step needs the member's own input, so it's handed back.
async function runRichProfileOnboarding(payload) {
  const job = payload?.job || {};
  const allowSubmit = INDEED_ALLOW_SUBMIT || payload?.allowSubmit === true;
  await reportApplicationState(job, { status: "filling" });
  // The page is already loaded (background only resumes once it's ready), but React can paint the
  // button a beat late — wait briefly for the resume-confirm control before deciding.
  if (await waitFor(onboardingResumeContinueButton, 3000)) {
    const confirm = onboardingResumeContinueButton();
    confirm.scrollIntoView?.({ block: "center" });
    confirm.click();
    // Continuing usually lands on smartapply (pick the wizard up right away if it's in-page); it may
    // instead advance to another onboarding step, which resumes after the navigation.
    if (await waitFor(() => onSmartApply() || onRichProfileOnboarding(), 8000)) {
      if (onSmartApply()) return runSmartApplyWizard(payload, allowSubmit);
    }
    return { ok: true, status: "opening", navigating: true };
  }
  await reportApplicationState(job, { status: "manual" });
  return {
    ok: false, status: "manual", needsUser: true,
    reason: "This Indeed job needs you to finish your Indeed profile/resume before applying. Complete that step on Indeed and it'll continue.",
  };
}

async function runIndeedApply(payload) {
  const job = payload?.job || {};
  const allowSubmit = INDEED_ALLOW_SUBMIT || payload?.allowSubmit === true;

  // On smartapply: drive the wizard. In rich-profile onboarding: clear the resume-confirm step. On a
  // viewjob page: click Apply (or "Update resume to apply") to start it; the flow then resumes after
  // each navigation.
  if (onSmartApply()) return runSmartApplyWizard(payload, allowSubmit);
  if (onRichProfileOnboarding()) return runRichProfileOnboarding(payload);

  const applyButton = viewjobApplyButton();
  if (!applyButton) {
    // "Update resume to apply" starts Indeed's rich-profile onboarding, which the bot can drive
    // through the resume-confirm step — click it to enter the flow rather than handing back.
    const updateResume = updateResumeToApplyButton();
    if (updateResume) {
      await reportApplicationState(job, { status: "opening" });
      updateResume.scrollIntoView?.({ block: "center" });
      updateResume.click();
      if (await waitFor(() => onRichProfileOnboarding() || onSmartApply(), 8000)) {
        if (onSmartApply()) return runSmartApplyWizard(payload, allowSubmit);
        if (onRichProfileOnboarding()) return runRichProfileOnboarding(payload);
      }
      return { ok: true, status: "opening", navigating: true };
    }
    // "Apply on company site" / "Apply on employer site" truly leaves Indeed — the bot can't drive
    // an off-site form, so name the case and hand it back.
    const offSite = [...document.querySelectorAll("button, a[role=button], a")].find(
      (b) => isVisible(b) && /apply on (the )?(company|employer)/i.test(buttonLabel(b))
    );
    return {
      ok: false, status: "manual", needsUser: true,
      reason: offSite
        ? "This Indeed job applies on the company site (\"" + buttonLabel(offSite).trim() +
          "\") — the bot can't drive an off-site form. Open it and apply manually."
        : "Couldn't find Indeed's Apply button on this job — it may apply on the company site, or the layout changed.",
    };
  }
  await reportApplicationState(job, { status: "opening" });
  applyButton.scrollIntoView?.({ block: "center" });
  applyButton.click();
  // Clicking Apply usually navigates to smartapply (this script is then torn down and the
  // application resumes there). If instead it opens in-page, pick the wizard up right away.
  if (await waitFor(onSmartApply, 8000)) return runSmartApplyWizard(payload, allowSubmit);
  return { ok: true, status: "opening", navigating: true };
}

const ContentAdapter = {
  id: "indeed",
  collect: (config) => collect(config),
  apply: (payload) => runIndeedApply(payload),
  // The Indeed job id for the current page (used for APPLICATION_PAGE_READY). On smartapply the key
  // is in the URL (possibly url-encoded); fall back to the apply page's own links/forms.
  pageJobId: () => {
    const fromUrl = indeedJobIdFrom(location.href);
    if (fromUrl) return fromUrl;
    // Rich-profile onboarding carries the originating job as ?fromjk=<id> (indeedJobIdFrom only
    // reads jk=/vjk=), so background can still match the apply tab to the job here.
    const fromjk = new URL(location.href).searchParams.get("fromjk");
    if (fromjk) return fromjk;
    if (onSmartApply()) {
      for (const el of document.querySelectorAll("a[href*='jk='], form[action*='jk='], [data-jk]")) {
        const id = el.getAttribute("data-jk") || indeedJobIdFrom(el.getAttribute("href") || el.getAttribute("action") || "");
        if (id) return id;
      }
    }
    return "";
  },
};

// --- "Connect account" profile read -----------------------------------------------------------
// Reads the signed-in member's profile link from the Indeed profile page. Prefers an explicit,
// shareable public-profile link (profile.indeed.com/p/<id>) when the page exposes one; otherwise
// falls back to the profile page itself, which is a valid indeed.com URL for the connected account.
function readIndeedProfileLink() {
  const candidates = [
    'a[href*="profile.indeed.com/p/"]',
    'a[href*="/p/"][href*="indeed.com"]',
    'link[rel="canonical"]',
    'meta[property="og:url"]',
  ];
  for (const selector of candidates) {
    const el = document.querySelector(selector);
    const href = el && (el.href || el.getAttribute("href") || el.getAttribute("content"));
    if (href && /indeed\.com\/p\//i.test(href)) return String(href).split(/[?#]/)[0];
  }
  // Fall back to the profile landing page for this signed-in account.
  if (/(^|\.)profile\.indeed\.com$/i.test(location.hostname)) return `${location.origin}/`;
  return null;
}

// Best-effort display name, so the connect flow can log which account was read (not required).
function readIndeedProfileName() {
  const el = document.querySelector('[data-testid*="name"], h1, header h1, h1[class*="name"]');
  const text = el && el.textContent ? el.textContent.trim() : "";
  return text && text.length <= 120 ? text : "";
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message.type === "APPLICATION_PAGE_READY") {
    respond({ jobId: ContentAdapter.pageJobId(), readyState: document.readyState });
    return;
  }
  if (message.type === "READ_PROFILE") {
    try {
      const profileUrl = readIndeedProfileLink();
      respond({ ok: Boolean(profileUrl), profileUrl: profileUrl || null, name: readIndeedProfileName() });
    } catch (e) {
      respond({ ok: false, error: e.message });
    }
    return;
  }
  if (message.type === "STOP") {
    stopRequested = true;
    respond({ ok: true });
    return;
  }
  if (message.type === "COLLECT") {
    console.log(`[JobCollector] received COLLECT message from background (${ContentAdapter.id})`);
    ContentAdapter.collect(message.config)
      .then(respond)
      .catch((e) => {
        console.error("[JobCollector] Indeed collect() threw:", e);
        respond({ ok: false, error: e.message });
      });
    return true;
  }
  if (message.type === "APPLY_JOB" || message.type === "RESUME_APPLY") {
    console.log("[JobCollector] received", message.type, "message from background (indeed)");
    ContentAdapter.apply(message)
      .then(respond)
      .catch((e) => {
        console.error("[JobCollector] Indeed apply() threw:", e);
        respond({ ok: false, error: e.message });
      });
    return true;
  }
});

// Announce readiness only after the message listener can answer the background worker.
chrome.runtime.sendMessage({ type: "CONTENT_READY", href: location.href }).catch(() => {});
