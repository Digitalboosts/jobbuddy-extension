// JobBuddy — Indeed content adapter (Phase 1, Step I2: collect()).
//
// This is the Indeed half of the platform adapter contract, mirroring content.js (LinkedIn):
// it exposes a ContentAdapter { id, collect, apply, pageJobId } and a message listener that
// dispatches through it. collect() scrapes Indeed's search-results page and returns the SAME
// job-object shape as LinkedIn so the rest of the pipeline (background, dashboard, scoring)
// needs no Indeed-specific branches. apply() is still a loud stub — the Indeed apply flow
// (smartapply.indeed.com) is the next step (I3).
//
// shared.js (loaded before this file) provides buildSearchUrl (LinkedIn-only — not used here),
// postingKey and logScreenshot. The small DOM helpers below are local to this script; Indeed
// pages never load content.js, so there is no collision with its same-named helpers.

const INDEED_NOT_IMPLEMENTED = "Indeed support is not implemented yet.";

// Set by a STOP message so an in-flight collect() stops between cards.
let stopRequested = false;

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
// Indeed job ids appear in the URL as jk=<id> or vjk=<id>, and on a card as data-jk=<id>.
const indeedJobIdFrom = (value) =>
  String(value || "").match(/[?&](?:vjk|jk)=([0-9a-fA-F]+)/)?.[1] || "";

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
  try {
    const clickTarget =
      card.querySelector("h2.jobTitle a, a.jcs-JobTitle, [id^='jobTitle-']") || card;
    const before = text(document, DETAIL_DESCRIPTION_SELECTORS);
    card.scrollIntoView({ block: "center" });
    clickTarget.click();
    await sleep(delayMs);
    await waitForDetail(before, 5000);
    const detail = detailPane();
    description = text(detail, DETAIL_DESCRIPTION_SELECTORS);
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
    `captcha ${Boolean(document.querySelector("#challenge, [action*='challenge'], iframe[src*='captcha']"))}`,
    `text "${compact(document.body?.innerText).slice(0, 120)}"`,
  ].join("; ");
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
      await waitForIndeedCards();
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

const ContentAdapter = {
  id: "indeed",
  collect: (config) => collect(config),
  // TODO(I3): drive the Indeed apply form (smartapply.indeed.com iframe flow).
  apply: async (_payload) => {
    throw new Error(INDEED_NOT_IMPLEMENTED);
  },
  // The Indeed job id for the current page (used for APPLICATION_PAGE_READY).
  pageJobId: () => indeedJobIdFrom(location.href),
};

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message.type === "APPLICATION_PAGE_READY") {
    respond({ jobId: ContentAdapter.pageJobId(), readyState: document.readyState });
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
