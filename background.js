importScripts("shared.js", "install-return.js");

const DEFAULTS = {
  searches: [{ term: "Python Backend Developer", location: "India", filters: { easyApply: true, jobType: ["F"], datePosted: "r86400", sortBy: "R" }, maxPages: 2, maxJobs: 25 }],
  configuredExperienceYears: 3,
  delayMs: 1500,
  api: { enabled: false, url: "", method: "POST", token: "", headerName: "Authorization" },
  frontendUrl: "https://jobbuddy.pro"
};

const LEGACY_FRONTEND_URLS = ["http://localhost:4028"];

const APPLICATION_IDLE = { status: "idle" };
// An application in progress; "paused" and "manual" mean the user took over the form.
const ACTIVE_APPLICATION_STATUSES = ["opening", "filling", "needs_answers", "submitting", "paused", "manual"];

// --- Platform adapters -------------------------------------------------------------------
// Each adapter encapsulates one job platform's specifics so the shared apply/collect flow
// stays platform-neutral. LinkedIn is the only platform implemented today; others are
// registered here as their adapters are built. Keep ids in step with the frontend's
// JobPlatform type. (linkedInProfileUrl / linkedInSignedOut are declared further below and
// hoisted, so the LinkedIn adapter can reference them from here.)
const DEFAULT_PLATFORM = "linkedin";

const LinkedInAdapter = {
  id: "linkedin",
  label: "LinkedIn",
  // The apply/view URL for a collected job.
  jobUrl(job = {}) {
    const id = job.job_id || job.id || "";
    return String(job.url || (id ? `https://www.linkedin.com/jobs/view/${id}` : ""));
  },
  // Whether a URL is one of this platform's job pages (used to validate an apply tab).
  isJobUrl(url) {
    return typeof url === "string" && url.includes("linkedin.com/jobs");
  },
  // Build a search URL from a search spec. Delegates to shared.js's buildSearchUrl (LinkedIn's
  // filter vocabulary); kept as an adapter method so automated collection stays platform-neutral.
  searchUrl(search = {}) {
    return buildSearchUrl(search);
  },
  // How "Connect account" reads the signed-in member's profile for this platform.
  profileConnect: {
    // Opening this resolves to the member's own profile when signed in.
    startUrl: "https://www.linkedin.com/in/me/",
    // The canonical member profile URL for a loaded page, or null if it isn't one yet.
    profileUrl: (url) => linkedInProfileUrl(url),
    // Whether the platform is showing a sign-in / auth wall.
    signedOut: (url) => linkedInSignedOut(url),
  },
};

// Indeed adapter. The content-side scraping and apply logic live in content-indeed.js.
const IndeedAdapter = {
  id: "indeed",
  label: "Indeed",
  // Indeed job ids appear as jk=<id>; build a canonical view URL from one.
  jobUrl(job = {}) {
    const id = job.job_id || job.id || "";
    return String(job.url || (id ? `https://www.indeed.com/viewjob?jk=${id}` : ""));
  },
  // Whether a URL is an Indeed page (used to validate an apply tab).
  isJobUrl(url) {
    return typeof url === "string" && url.includes("indeed.com");
  },
  // Build an Indeed search URL from a search spec (term -> q, location -> l).
  searchUrl(search = {}) {
    const u = new URL("https://www.indeed.com/jobs");
    if (search.term) u.searchParams.set("q", search.term);
    if (search.location) u.searchParams.set("l", search.location);
    return u.toString();
  },
  // How "Connect account" reads the signed-in member's Indeed profile. Unlike LinkedIn, Indeed's
  // profile URL is not carried in the tab URL (there is no per-member slug), so profileUrl() stays
  // null and the profile link is read from the page DOM by the content script via readProfile().
  profileConnect: {
    // Opening this lands on the signed-in member's profile, or a sign-in wall when signed out.
    startUrl: "https://profile.indeed.com/",
    // No usable profile URL in the tab URL itself.
    profileUrl: () => null,
    // Whether the loaded page is the Indeed profile, so the DOM read may run.
    onProfilePage: (url) => indeedOnProfilePage(url),
    // Ask the Indeed content script for the best profile link it can read from the page.
    readProfile: (tabId) =>
      chrome.tabs.sendMessage(tabId, { type: "READ_PROFILE" }).catch(() => null),
    // Indeed bounces signed-out users to secure.indeed.com / a login path.
    signedOut: (url) => indeedSignedOut(url),
  },
};

const PLATFORM_ADAPTERS = { linkedin: LinkedInAdapter, indeed: IndeedAdapter };

// The adapter for a platform id (defaulting to LinkedIn), or null when none is registered.
function getAdapter(platform) {
  return PLATFORM_ADAPTERS[platform || DEFAULT_PLATFORM] || null;
}

// The platform for a job: its tagged platform when valid, else inferred from its URL (so jobs
// collected before platform tagging still resolve the right adapter), else the default.
function platformForJob(job = {}) {
  if (job.platform && PLATFORM_ADAPTERS[job.platform]) return job.platform;
  const url = String(job.url || "");
  return Object.keys(PLATFORM_ADAPTERS).find((id) => PLATFORM_ADAPTERS[id].isJobUrl(url)) || DEFAULT_PLATFORM;
}

chrome.runtime.onInstalled.addListener(async (details) => {
  const { config } = await chrome.storage.local.get("config");
  if (!config) await chrome.storage.local.set({ config: DEFAULTS, jobs: [], runState: { status: "idle" } });
  else if (config.frontendUrl && LEGACY_FRONTEND_URLS.includes(String(config.frontendUrl).replace(/\/$/, ""))) {
    // Move installs still pointing at an old default site to the live domain.
    await chrome.storage.local.set({ config: { ...config, frontendUrl: DEFAULTS.frontendUrl } });
  }
  if (details?.reason === "install") {
    try {
      await returnToJobBuddyAfterInstall();
    } catch (error) {
      console.warn("[JobBuddy] Could not return to onboarding:", error.message);
    }
  }
});

async function openFrontend() {
  const { config } = await chrome.storage.local.get("config");
  const base = (config?.frontendUrl || DEFAULTS.frontendUrl).replace(/\/$/, "");
  const existing = await chrome.tabs.query({ url: `${base}/*` });
  if (existing[0]) {
    await chrome.tabs.update(existing[0].id, { active: true });
    await chrome.windows.update(existing[0].windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url: base });
  }
}

// Icon click opens the JobBuddy website instead of a popup — the website drives the extension.
chrome.action.onClicked.addListener(openFrontend);

// Alt+J toggles the on-page sidebar (launcher.js), even where the floating button is hidden.
chrome.commands?.onCommand.addListener(async command => {
  if (command !== "toggle-sidebar") return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.id) await chrome.tabs.sendMessage(tab.id, { type: "TOGGLE_SIDEBAR" }).catch(() => {});
});

// --- Automated collection, triggered by the JobBuddy website via externally_connectable ---
let automationTabId = null;
let applyTabId = null;
let collectionStopped = false;

// --- Live apply preview ---------------------------------------------------------------------
// While the bot is actively driving an apply form, screenshot that tab over the debugger
// protocol a couple of times a second and keep the latest frame in memory. The JobBuddy page
// polls GET_APPLY_FRAME to show it as a live preview, so the user can watch without switching
// to the apply tab. Chrome shows its own "debugging this tab" banner while this runs.
const PREVIEW_INTERVAL_MS = 800;
// Statuses worth capturing: active automation only. 'paused'/'manual' hand the form to the user,
// so we detach then (no banner while they type) and keep showing the last frame.
const PREVIEW_CAPTURE_STATUSES = ["opening", "filling", "needs_answers", "submitting"];
let previewTabId = null;
let previewTimer = null;
let previewAttached = false;
let latestFrame = null; // { dataUrl, at, tabId }

async function capturePreviewFrame(tabId) {
  if (previewTabId !== tabId) return;
  try {
    const result = await chrome.debugger.sendCommand({ tabId }, "Page.captureScreenshot", {
      format: "jpeg",
      quality: 40,
      captureBeyondViewport: false,
    });
    if (result?.data && previewTabId === tabId) {
      latestFrame = { dataUrl: `data:image/jpeg;base64,${result.data}`, at: Date.now(), tabId };
    }
  } catch {
    // Tab is navigating, closed, or not capturable right now — skip this frame.
  }
}

async function startApplyPreview(tabId) {
  if (!tabId || !chrome.debugger?.attach) return;
  if (previewTabId === tabId && previewTimer) return; // already capturing this tab
  await stopApplyPreview();
  previewTabId = tabId;
  try {
    await chrome.debugger.attach({ tabId }, "1.3");
    previewAttached = true;
    await chrome.debugger.sendCommand({ tabId }, "Page.enable").catch(() => {});
  } catch {
    // DevTools (or another client) already owns the debugger, or attach was refused — skip the
    // preview rather than disturb the apply, which keeps working regardless.
    previewAttached = false;
    previewTabId = null;
    return;
  }
  await capturePreviewFrame(tabId);
  previewTimer = setInterval(() => void capturePreviewFrame(tabId), PREVIEW_INTERVAL_MS);
}

async function stopApplyPreview() {
  if (previewTimer) {
    clearInterval(previewTimer);
    previewTimer = null;
  }
  const tabId = previewTabId;
  previewTabId = null;
  if (previewAttached && tabId != null) {
    previewAttached = false;
    try {
      await chrome.debugger.detach({ tabId });
    } catch {
      // Already detached (tab closed or DevTools took over) — nothing to do.
    }
  }
}

// Keep the preview in step with the application status: capture during active automation, stop
// (detach) the moment it is handed back to the user or the run ends.
async function syncApplyPreview(status) {
  // A new application is starting — drop the previous job's last frame.
  if (status === "opening") latestFrame = null;
  if (PREVIEW_CAPTURE_STATUSES.includes(status)) {
    const tabId =
      applyTabId || (await chrome.storage.local.get("applicationTabId")).applicationTabId;
    if (tabId) await startApplyPreview(tabId);
  } else {
    await stopApplyPreview();
  }
}

// Clean up if the captured tab is closed or the debugger is detached from under us. Guarded so
// the module still loads where these APIs are absent (e.g. the test harness's chrome stub).
if (chrome.debugger?.onDetach?.addListener) {
  chrome.debugger.onDetach.addListener((source) => {
    if (source.tabId === previewTabId) {
      if (previewTimer) {
        clearInterval(previewTimer);
        previewTimer = null;
      }
      previewAttached = false;
      previewTabId = null;
    }
  });
}
if (chrome.tabs?.onRemoved?.addListener) {
  chrome.tabs.onRemoved.addListener((tabId) => {
    if (tabId === previewTabId) void stopApplyPreview();
  });
}

// Chrome's tabs.onUpdated "complete" status is unreliable on heavy SPAs like LinkedIn (it can
// stay "loading" indefinitely due to long-lived connections). Instead, content.js explicitly
// pings us with CONTENT_READY the moment it's injected — that's what we wait on here.
const contentReadyWaiters = new Map(); // tabId -> resolve fn
// How many times content.js announced itself per tab: a rise means the page was (re)loaded.
const contentReadyCounts = new Map(); // tabId -> count

function notifyContentReady(tabId) {
  contentReadyCounts.set(tabId, (contentReadyCounts.get(tabId) || 0) + 1);
  const waiter = contentReadyWaiters.get(tabId);
  if (waiter) waiter();
}

function waitForContentReady(tabId, timeout = 30000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("Timed out waiting for the LinkedIn page to be ready. Check that you are logged in to LinkedIn."));
    }, timeout);
    function onRemoved(id) {
      if (id === tabId) { cleanup(); reject(new Error("The LinkedIn tab was closed.")); }
    }
    function cleanup() {
      clearTimeout(timer);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      contentReadyWaiters.delete(tabId);
    }
    chrome.tabs.onRemoved.addListener(onRemoved);
    contentReadyWaiters.set(tabId, () => { cleanup(); resolve(); });
  });
}

async function sendCollectWithRetry(tabId, config, retries = 8) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      console.log(`[JobCollector:bg] sending COLLECT to tab ${tabId}, attempt ${attempt}/${retries}`);
      const { jobs = [] } = await chrome.storage.local.get("jobs");
      if (config.maxTotalJobs && jobs.length >= config.maxTotalJobs) return { ok: true, limitReached: true };
      const result = await chrome.tabs.sendMessage(tabId, { type: "COLLECT", config: {
        ...config, collectedJobIds: config.maxTotalJobs ? jobs.map(job => String(job.job_id)) : [],
        collectedPostings: jobs.map(postingKey).filter(Boolean)
      } });
      console.log("[JobCollector:bg] COLLECT result:", result);
      return result;
    } catch (error) {
      console.warn(`[JobCollector:bg] COLLECT attempt ${attempt} failed:`, error.message);
      if (attempt === retries) throw error;
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
  }
}

function compactJob(job = {}) {
  const id = job.job_id || job.id || "";
  const platform = platformForJob(job);
  const adapter = getAdapter(platform);
  return {
    job_id: String(id),
    platform,
    title: String(job.title || ""),
    company: String(job.company || ""),
    location: String(job.location || ""),
    url: String((adapter ? adapter.jobUrl(job) : job.url) || "")
  };
}

async function setApplicationState(state) {
  const next = { ...state, updatedAt: new Date().toISOString() };
  await chrome.storage.local.set({ applicationState: next });
  const { jobs = [], runState = {}, manualApplySession } = await chrome.storage.local.get(["jobs", "runState", "manualApplySession"]);
  if (manualApplySession?.attempted.includes(next.job?.job_id)) {
    const job = jobs.find(item => item.job_id === next.job.job_id);
    if (job) {
      job.application_status = next.status;
      job.application_error = next.error || "";
      await chrome.storage.local.set({ jobs, runState: { ...runState,
        submitted: jobs.filter(item => item.application_status === "submitted").length,
        failed: jobs.filter(item => item.application_status === "error").length
      } });
    }
  }
  await syncTrackedApplication(next);
  await syncApplyPreview(next.status).catch(() => {});
  return next;
}

// Mirror apply progress onto the sidebar's tracked job (one-click Easy Apply); submitted → "applied".
async function syncTrackedApplication(state) {
  const jobId = state.job?.job_id;
  if (!jobId) return;
  const { trackedJobs } = await chrome.storage.local.get("trackedJobs");
  const tracked = Array.isArray(trackedJobs) && trackedJobs.find(item => item.job_id === jobId);
  if (!tracked) return;
  tracked.apply_state = state.status;
  tracked.apply_error = state.error || "";
  if (state.status === "submitted") {
    tracked.status = "applied";
    tracked.applied_at = state.updatedAt;
  }
  tracked.updated_at = state.updatedAt;
  await chrome.storage.local.set({ trackedJobs });
}

// The website's login session (token + profile) kept separately from the per-run applicationBackend,
// which CLEAR_APPLICATION wipes, so one-click apply from the sidebar keeps working.
async function saveSession(backend, profile) {
  if (!backend?.token || !backend?.apiBaseUrl) return;
  await chrome.storage.local.set({ jobbuddySession: { backend, profile: profile || {}, savedAt: new Date().toISOString() } });
}

async function applyTrackedJob(job = {}) {
  const { jobbuddySession } = await chrome.storage.local.get("jobbuddySession");
  if (!jobbuddySession?.backend?.token) {
    return { ok: false, code: "NO_SESSION", error: "Sign in to JobBuddy once to enable one-click apply." };
  }
  return startManualApplication({
    job: { job_id: job.job_id, title: job.title, company: job.company, location: job.location, url: job.url },
    profile: jobbuddySession.profile,
    backend: jobbuddySession.backend
  });
}

function applicationLimit(value = 5) {
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error("Number of jobs to apply must be a whole number between 1 and 100.");
  }
  return limit;
}

let manualApplyStarting = false;
async function startManualApplication(message) {
  if (manualApplyStarting) throw new Error("An application is already starting.");
  manualApplyStarting = true;
  try {
    const { applicationState: activeState, manualApplySession, jobs = [], runState } =
      await chrome.storage.local.get(["applicationState", "manualApplySession", "jobs", "runState"]);
    if (ACTIVE_APPLICATION_STATUSES.includes(activeState?.status) ||
        ["starting", "running"].includes(runState?.status)) throw new Error("Current operation is still running. Complete or stop it first.");
    const job = compactJob(message.job);
    if (!job.job_id || !job.url) throw new Error("Valid job data not found.");
    const storedJob = jobs.find(item => item.job_id === job.job_id);
    if (manualApplySession && storedJob) {
      if (message.maxApplications !== undefined) manualApplySession.limit = applicationLimit(message.maxApplications);
      if (typeof storedJob.match?.score !== "number" || !Number.isFinite(storedJob.match.score)) throw new Error("Run Match with Resume first.");
      // A failed attempt can be retried; it already counts toward the limit.
      const retrying = storedJob.application_status === "error" && manualApplySession.attempted.includes(job.job_id);
      if (!retrying) {
        if (manualApplySession.attempted.includes(job.job_id)) throw new Error("This job was already attempted in this collection.");
        if (manualApplySession.attempted.length >= manualApplySession.limit) throw new Error("Application limit reached. Start a new collection.");
        manualApplySession.attempted.push(job.job_id);
      }
      await chrome.storage.local.set({ manualApplySession, runState: { ...runState, applicationLimit: manualApplySession.limit } });
    }
    const profile = message.profile || {};
    await chrome.storage.local.set({ applicationQueue: { active: false, pending: [] }, applicationCancelled: false,
      applicationProfile: profile, applicationBackend: message.backend || {}, applicationAnswers: {},
      // The resume tailored to this job, if the frontend tailored one — the apply form's resume step
      // uploads this in place of the default resume. Empty string means "use the default resume".
      applicationTailoredResumeUrl: typeof message.tailoredResumeUrl === "string" ? message.tailoredResumeUrl : "",
      // Per-run "let the bot press Submit" choice, passed through as a tri-state (true/false/undefined).
      // Each content adapter applies its own default when it is absent: LinkedIn submits unless this is
      // explicitly false; Indeed only submits when it is explicitly true.
      applicationAllowSubmit: message.allowSubmit });
    const applicationState = await setApplicationState({ status: "opening", job });
    startApplication(job, profile).catch(error => setApplicationState({ status: "error", job, error: error.message }));
    return { ok: true, applicationState };
  } finally {
    manualApplyStarting = false;
  }
}

let jobsMutation = Promise.resolve();
function mutateJobs(task) {
  const result = jobsMutation.then(task);
  jobsMutation = result.catch(() => {});
  return result;
}

async function clearCollectedJobsState() {
  return mutateJobs(async () => {
    await stopAutomation();
    await chrome.storage.local.set({ jobs: [], jobsCleared: true, runState: { status: "idle" },
      applicationState: APPLICATION_IDLE, applicationAnswers: {}, manualApplySession: null,
      applicationQueue: { active: false, pending: [] } });
    return { ok: true };
  });
}

async function stopAutomation() {
  collectionStopped = true;
  await stopApplyPreview();
  await chrome.storage.local.set({ applicationCancelled: true });
  const { applicationQueue, applicationTabId } = await chrome.storage.local.get(["applicationQueue", "applicationTabId"]);
  if (applicationQueue) await chrome.storage.local.set({ applicationQueue: { ...applicationQueue, active: false } });
  for (const tabId of new Set([automationTabId, applyTabId, applicationTabId].filter(Boolean))) {
    await chrome.tabs.sendMessage(tabId, { type: "STOP" }).catch(() => {});
  }
  await chrome.storage.local.set({ runState: { status: "stopped", stoppedAt: new Date().toISOString() } });
  const { applicationState } = await chrome.storage.local.get("applicationState");
  if (ACTIVE_APPLICATION_STATUSES.includes(applicationState?.status)) {
    await setApplicationState({ ...applicationState, status: "error", error: "Application stopped by user." });
  }
}

// The LinkedIn page the tab settled on instead of the job, or "" while it is loading or on the job.
// LinkedIn sends a removed job, or the old ID of a reposted one, to its home or Jobs page.
async function pageInsteadOfJob(tabId, jobId) {
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return "";
  }
  if (tab?.status !== "complete" || !tab.url) return "";
  let url;
  try {
    url = new URL(tab.url);
  } catch {
    return "";
  }
  if (!/(^|\.)linkedin\.com$/i.test(url.hostname)) return "";
  if (url.pathname.includes(`/jobs/view/${jobId}`) || url.searchParams.get("currentJobId") === jobId) return "";
  return tab.url;
}

// LinkedIn's Easy Apply button is now a link to /jobs/view/<id>/apply/, and clicking it can load
// a new page. That ends the content script mid-application and closes the message channel. The
// application is then resumed on the new page, where the Easy Apply dialog is already open.
// It is never resumed once the bot reached Submit, so an application is not sent twice.
const MAX_APPLY_PAGE_RELOADS = 2;

async function applicationPageReloaded(tabId, generation) {
  const { applicationState, applicationCancelled } =
    await chrome.storage.local.get(["applicationState", "applicationCancelled"]);
  if (applicationCancelled || ["submitting", "submitted", "error"].includes(applicationState?.status)) return false;
  if ((contentReadyCounts.get(tabId) || 0) > generation) return true;
  try {
    const tab = await chrome.tabs.get(tabId);
    return tab?.status === "loading";
  } catch {
    return false;
  }
}

async function sendApplyWithRetry(tabId, payload, retries = 30) {
  let reloadsLeft = MAX_APPLY_PAGE_RELOADS;
  for (;;) {
    if (!await waitForApplicationPage(tabId, payload, retries)) return;
    const generation = contentReadyCounts.get(tabId) || 0;
    let result;
    try {
      result = await chrome.tabs.sendMessage(tabId, payload);
    } catch (error) {
      if (reloadsLeft-- > 0 && await applicationPageReloaded(tabId, generation)) {
        console.warn("[JobCollector:bg] LinkedIn reloaded the page during the application; resuming it:", error.message);
        const { applicationAnswers = {} } = await chrome.storage.local.get("applicationAnswers");
        payload = { ...payload, type: "RESUME_APPLY", answers: { ...(payload.answers || {}), ...applicationAnswers } };
        continue;
      }
      throw error;
    }
    // Surface the adapter's own reason (content-indeed reports `reason`, LinkedIn `error`) instead
    // of a hardcoded, platform-specific message — otherwise an Indeed failure reads "LinkedIn ...".
    if (result?.ok === false) throw new Error(result.error || result.reason || "The application could not be completed.");
    return result;
  }
}

// Waits until the tab shows this job with content.js listening. False when the run was cancelled.
async function waitForApplicationPage(tabId, payload, retries) {
  // Probe readiness without repeating an application command that may already be running.
  let ready = false;
  let redirects = 0;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const page = await chrome.tabs.sendMessage(tabId, { type: "APPLICATION_PAGE_READY" });
      ready = page?.jobId === String(payload.job.job_id) && page?.readyState !== "loading";
    } catch {
      ready = false;
    }
    if (ready) break;
    // Seen on three probes in a row, so a redirect LinkedIn is still finishing does not count.
    const elsewhere = await pageInsteadOfJob(tabId, String(payload.job.job_id));
    redirects = elsewhere ? redirects + 1 : 0;
    if (redirects >= 3) {
      if (linkedInSignedOut(elsewhere)) throw new Error("LinkedIn asked you to sign in. Sign in to LinkedIn in that tab, then retry.");
      throw new Error(`LinkedIn opened ${new URL(elsewhere).pathname} instead of this job: it was removed or reposted under a new ID. Find it again with a new search.`);
    }
    if (attempt < retries) await new Promise(resolve => setTimeout(resolve, 1000));
  }
  if (!ready) throw new Error("The requested LinkedIn job page did not become ready. Check your LinkedIn login and the open tab.");
  return !(await chrome.storage.local.get("applicationCancelled")).applicationCancelled;
}

async function openApplicationTab(job) {
  const adapter = getAdapter(job.platform);
  if (!adapter) throw new Error(`No adapter is registered for platform "${job.platform}".`);
  const url = adapter.jobUrl(job);
  if (!url || !adapter.isJobUrl(url)) throw new Error(`Valid ${adapter.label} job URL not found.`);
  if (applyTabId) {
    try {
      await chrome.tabs.update(applyTabId, { url, active: true });
      void startApplyPreview(applyTabId);
      return applyTabId;
    } catch {
      applyTabId = null;
    }
  }
  applyTabId = (await chrome.tabs.create({ url, active: true })).id;
  void startApplyPreview(applyTabId);
  return applyTabId;
}

const LINKEDIN_SIGNED_OUT_PATH = /^\/(?:login|authwall|uas\/login|checkpoint|signup)/i;

// "https://www.linkedin.com/in/<slug>/" for a member profile URL; null for /in/me or other pages.
function linkedInProfileUrl(url) {
  try {
    const parsed = new URL(url);
    if (!/(^|\.)linkedin\.com$/i.test(parsed.hostname)) return null;
    const slug = parsed.pathname.match(/^\/in\/([^/?#]+)/i)?.[1];
    if (!slug || slug.toLowerCase() === "me") return null;
    return `https://www.linkedin.com/in/${slug}/`;
  } catch {
    return null;
  }
}

function linkedInSignedOut(url) {
  try {
    return LINKEDIN_SIGNED_OUT_PATH.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

// Whether the tab is on Indeed's signed-in profile page (where READ_PROFILE can read the link).
function indeedOnProfilePage(url) {
  try {
    return /(^|\.)profile\.indeed\.com$/i.test(new URL(url).hostname);
  } catch {
    return false;
  }
}

// Indeed sends signed-out users to secure.indeed.com or a login/auth path.
function indeedSignedOut(url) {
  try {
    const parsed = new URL(url);
    return (
      /(^|\.)secure\.indeed\.com$/i.test(parsed.hostname) ||
      /^\/(account\/login|login|auth)/i.test(parsed.pathname)
    );
  } catch {
    return false;
  }
}

// Opens the platform's profile page (where the member's own profile loads) in a tab next to
// the JobBuddy page, reads its URL, then closes it and returns to JobBuddy. When the platform
// asks to sign in, that tab stays open so the user can sign in there. Platform specifics come
// from adapter.profileConnect (startUrl / profileUrl / signedOut).
async function connectProfile(adapter, returnTab, timeout = 30000) {
  if (!adapter?.profileConnect) {
    return { ok: false, error: `Connecting ${adapter?.label || "this platform"} is not supported yet.` };
  }
  const {
    startUrl,
    profileUrl: readProfileUrl,
    signedOut,
    onProfilePage,
    readProfile,
  } = adapter.profileConnect;
  const tab = await chrome.tabs.create({
    url: startUrl,
    active: true,
    ...(returnTab?.windowId !== undefined ? { windowId: returnTab.windowId } : {}),
    ...(returnTab?.index !== undefined ? { index: returnTab.index + 1 } : {}),
    ...(returnTab?.id !== undefined ? { openerTabId: returnTab.id } : {})
  });
  let keepOpen = false;
  try {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const current = await chrome.tabs.get(tab.id).catch(() => null);
      if (!current) return { ok: false, error: `The ${adapter.label} tab was closed before your profile opened.` };
      const url = current.url || current.pendingUrl || "";
      const profileUrl = readProfileUrl(url);
      if (profileUrl) {
        // Let the profile show briefly so the user sees which account was connected.
        await new Promise(resolve => setTimeout(resolve, 1200));
        return { ok: true, platform: adapter.id, signedIn: true, profileUrl };
      }
      // Platforms whose profile link lives in the page DOM (Indeed): once on the profile page,
      // ask the content script to read it. Retries each loop until the page/script is ready.
      if (readProfile && onProfilePage?.(url)) {
        const read = await readProfile(tab.id);
        if (read?.ok && read.profileUrl) {
          await new Promise(resolve => setTimeout(resolve, 1200));
          return { ok: true, platform: adapter.id, signedIn: true, profileUrl: read.profileUrl };
        }
      }
      if (signedOut(url)) {
        keepOpen = true;
        return { ok: true, platform: adapter.id, signedIn: false };
      }
      await new Promise(resolve => setTimeout(resolve, 300));
    }
    return { ok: false, error: `${adapter.label} did not open your profile. Check that you are signed in to ${adapter.label} and try again.` };
  } finally {
    if (!keepOpen) {
      await chrome.tabs.remove(tab.id).catch(() => {});
      if (returnTab?.id !== undefined) await chrome.tabs.update(returnTab.id, { active: true }).catch(() => {});
      if (returnTab?.windowId !== undefined) await chrome.windows.update(returnTab.windowId, { focused: true }).catch(() => {});
    }
  }
}

async function startApplication(job, profile, answers = {}) {
  const tabId = await openApplicationTab(job);
  await chrome.storage.local.set({ applicationTabId: tabId });
  await waitForContentReady(tabId, 2500).catch(() => {});
  if ((await chrome.storage.local.get("applicationCancelled")).applicationCancelled) return;
  await setApplicationState({ status: "filling", job });
  const { applicationAllowSubmit } = await chrome.storage.local.get("applicationAllowSubmit");
  await sendApplyWithRetry(tabId, { type: "APPLY_JOB", job, profile, answers, allowSubmit: applicationAllowSubmit });
}

async function resumeApplication() {
  const { applicationState, applicationProfile = {}, applicationAnswers = {}, applicationAllowSubmit } =
    await chrome.storage.local.get(["applicationState", "applicationProfile", "applicationAnswers", "applicationAllowSubmit"]);
  const job = compactJob(applicationState?.job || {});
  if (!job.url) throw new Error("Job URL to resume the application was not found.");
  let tabId = applyTabId || (await chrome.storage.local.get("applicationTabId")).applicationTabId;
  if (tabId) {
    try {
      await chrome.tabs.get(tabId);
    } catch {
      applyTabId = null;
      tabId = null;
    }
  }
  if (!tabId) tabId = await openApplicationTab(job);
  await waitForContentReady(tabId, 2500).catch(() => {});
  await sendApplyWithRetry(tabId, {
    type: "RESUME_APPLY",
    job,
    profile: applicationProfile,
    answers: applicationAnswers,
    allowSubmit: applicationAllowSubmit
  });
}

function joinApiUrl(backend = {}, endpoint = "") {
  const base = String(backend.apiBaseUrl || DEFAULTS.frontendUrl || "").replace(/\/$/, "");
  const path = String(endpoint || "").replace(/^\//, "");
  if (!base) throw new Error("Backend API base URL is missing.");
  return `${base}/${path}`;
}

function authHeaders(backend = {}) {
  const headers = {};
  if (backend.token) headers.Authorization = String(backend.token).startsWith("Bearer ")
    ? String(backend.token)
    : `Bearer ${backend.token}`;
  return headers;
}

function fileNameFromDisposition(disposition = "") {
  const encoded = String(disposition).match(/filename\*=UTF-8''([^;]+)/i)?.[1];
  if (encoded) return decodeURIComponent(encoded.replace(/"/g, ""));
  return String(disposition).match(/filename="?([^";]+)"?/i)?.[1] || "";
}

async function blobToDataUrl(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  const chunkSize = 0x8000;
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.slice(index, index + chunkSize));
  }
  return `data:${blob.type || "application/octet-stream"};base64,${btoa(binary)}`;
}

async function dataUrlToBlob(dataUrl) {
  const response = await fetch(dataUrl);
  return response.blob();
}

function latestUploadedResumeUrl(data) {
  // Only the explicitly uploaded resume field is authoritative; never use profile/link URLs.
  const value = data?.uploaded_resume_urls ?? data?.resume_information?.uploaded_resume_urls ?? data?.data?.uploaded_resume_urls;
  const entries = (Array.isArray(value) ? value : [value]).map((entry, index) => {
    const url = typeof entry === "string" ? entry : entry?.url || entry?.resume_url || entry?.file_url;
    const timestamp = typeof entry === "object" && entry
      ? Date.parse(entry.uploaded_at || entry.created_at || entry.updated_at || "") : NaN;
    return { url: typeof url === "string" ? url.trim() : "", timestamp, index };
  }).filter(entry => entry.url);
  if (!entries.length) throw new Error("No uploaded resume found in the Resume API uploaded_resume_urls. Upload a resume to your JobBuddy profile first.");
  // Timestamped records use the newest timestamp. Plain URL lists are append-ordered.
  entries.sort((a, b) => {
    if (Number.isFinite(a.timestamp) && Number.isFinite(b.timestamp)) return b.timestamp - a.timestamp || b.index - a.index;
    if (Number.isFinite(a.timestamp)) return -1;
    if (Number.isFinite(b.timestamp)) return 1;
    return b.index - a.index;
  });
  return entries[0].url;
}

// Download a resume document (uploaded or tailored) and return it as { name, type, dataUrl }.
// `reference` may be a path relative to the API, a same-origin URL, or a signed storage URL.
async function downloadResumeDocument(reference, baseUrl, backend = {}, defaultBaseName = "jobpilot-resume") {
  const url = new URL(reference, baseUrl);
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("Resume URL is not a valid HTTP(S) URL.");
  // Storage/signed URLs must not receive the JobPilot account's bearer token.
  const headers = url.origin === new URL(baseUrl).origin ? authHeaders(backend) : {};
  const fileResponse = await fetch(url.href, { headers, cache: "no-store" });
  if (!fileResponse.ok) throw new Error(`Resume download failed (${fileResponse.status}).`);
  const blob = await fileResponse.blob();
  if (!blob.size) throw new Error("Resume file is empty.");
  const contentType = (blob.type || "").split(";")[0].toLowerCase();
  if (/html|json|text\/plain/.test(contentType)) throw new Error("The resume URL returned an error/login page instead of a document.");
  const name = fileNameFromDisposition(fileResponse.headers.get("Content-Disposition") || "") ||
    decodeURIComponent(url.pathname.split("/").pop() || "");
  const extension = name.match(/\.(pdf|docx?)$/i)?.[1]?.toLowerCase();
  const mimeTypes = { pdf: "application/pdf", doc: "application/msword", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" };
  const type = (!contentType || contentType === "application/octet-stream") ? mimeTypes[extension] : contentType;
  const inferredExtension = Object.keys(mimeTypes).find(key => mimeTypes[key] === type);
  if (!inferredExtension) throw new Error("Resume must be a PDF, DOC or DOCX file.");
  return {
    name: extension ? name : `${defaultBaseName}.${inferredExtension}`,
    type,
    dataUrl: await blobToDataUrl(new Blob([blob], { type }))
  };
}

async function fetchBackendResumeFile(backend = {}) {
  const apiUrl = joinApiUrl(backend, backend.resumeEndpoint || "/resume/");
  const response = await fetch(apiUrl, {
    method: "GET", cache: "no-store", headers: authHeaders(backend)
  });
  if (!response.ok) throw new Error(`Resume API request failed (${response.status}).`);
  const data = await response.json();
  return downloadResumeDocument(latestUploadedResumeUrl(data), apiUrl, backend);
}

// The resume tailored to this job (POST /resume/tailor/ returns a time-limited file_url). Used in
// place of the default uploaded resume at the apply form's resume step.
async function fetchTailoredResumeFile(fileUrl, backend = {}) {
  const apiUrl = joinApiUrl(backend, backend.resumeEndpoint || "/resume/");
  return downloadResumeDocument(fileUrl, apiUrl, backend, "tailored-resume");
}

async function captureTabScreenshot(tab) {
  if (!tab?.id || tab.windowId == null) throw new Error("Tab data for the LinkedIn screenshot is missing.");
  await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
  await new Promise(resolve => setTimeout(resolve, 350));
  return chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
}

function answersToMap(apiAnswers = []) {
  const answers = {};
  const add = (key, value) => {
    if (!key || value == null || value === "") return;
    answers[String(key)] = Array.isArray(value) || typeof value === "boolean" ? value : String(value);
  };
  if (Array.isArray(apiAnswers)) {
    for (const item of apiAnswers) add(item?.question || item?.key, item?.answer);
  } else if (apiAnswers && typeof apiAnswers === "object") {
    for (const [key, value] of Object.entries(apiAnswers)) add(key, value?.answer ?? value);
  }
  return answers;
}

async function answerApplicationQuestions(message, sender) {
  const { applicationBackend = {}, applicationState = APPLICATION_IDLE } =
    await chrome.storage.local.get(["applicationBackend", "applicationState"]);
  if (!applicationBackend.apiBaseUrl || !applicationBackend.token) {
    return { ok: false, answers: {}, error: "Backend token/API context is missing." };
  }

  const questions = (message.questions || []).map(question => String(question)).filter(Boolean);
  if (!questions.length) return { ok: true, answers: {} };

  let screenshotBlob = null;
  let screenshotDataUrl = null;
  // The form is captured only for the retry after the bot failed to fill a question.
  if (message.withScreenshot || message.screenshotDataUrl) {
    try {
      screenshotDataUrl = message.screenshotDataUrl || await captureTabScreenshot(sender.tab);
      screenshotBlob = await dataUrlToBlob(screenshotDataUrl);
      logScreenshot("[JobCollector:bg] Screenshot sent to the Answer API:", screenshotDataUrl);
    } catch (error) {
      screenshotDataUrl = null;
      // Missing screenshot permissions must not prevent answering the extracted questions.
      console.warn("[JobCollector:bg] Screenshot unavailable:", error.message);
    }
  }
  const preferences = {
    ...(applicationBackend.preferences || {}),
    ...(message.preferences || {}),
    job: applicationState.job || null
  };

  const formData = new FormData();
  formData.append("questions", JSON.stringify(questions));
  formData.append("preferences", JSON.stringify(preferences));
  if (screenshotBlob) formData.append("screenshot", screenshotBlob, "application-screenshot.png");

  const response = await fetch(joinApiUrl(applicationBackend, applicationBackend.answerEndpoint || "/application/answer/"), {
    signal: AbortSignal.timeout(45000),
    method: "POST",
    headers: authHeaders(applicationBackend),
    body: formData
  });
  const text = await response.text();
  console.log("[JobCollector:bg] Answer API", response.status, { questions, preferences, screenshot: Boolean(screenshotBlob) }, text);
  if (!response.ok) throw new Error(`Answer API ${response.status}: ${text.slice(0, 300)}`);
  const data = text ? JSON.parse(text) : {};
  const list = data.answers ?? data.data?.answers ?? [];
  // The screenshot goes back so the LinkedIn tab's console can show it next to the answers.
  return { ok: true, answers: answersToMap(list), list: Array.isArray(list) ? list : [], raw: data, screenshotDataUrl };
}

async function runAutomatedCollection(config) {
  try {
    for (const search of config.searches || []) {
      if (collectionStopped) break;
      const { jobs = [] } = await chrome.storage.local.get("jobs");
      if (config.maxTotalJobs && jobs.length >= config.maxTotalJobs) break;
      // Each search runs on its own platform (defaulting to the config's, then LinkedIn), so the
      // right board opens and the matching content script (per manifest) is injected.
      const platform = search.platform || config.platform || DEFAULT_PLATFORM;
      const adapter = getAdapter(platform);
      if (!adapter) throw new Error(`No adapter is registered for platform "${platform}".`);
      const url = adapter.searchUrl(search);
      console.log(`[JobCollector:bg] opening ${adapter.label} search URL:`, url);
      if (automationTabId) await chrome.tabs.update(automationTabId, { url, active: true });
      else automationTabId = (await chrome.tabs.create({ url, active: true })).id;

      await waitForContentReady(automationTabId);
      console.log("[JobCollector:bg] content script ready, sending COLLECT");
      let result = await sendCollectWithRetry(automationTabId, { ...config, searches: [search] });
      // One opening per result page, plus a spare for a redirect; more than that is a reload loop.
      let navigationsLeft = (search.maxPages || 1) + 1;
      while (result?.navigating && !collectionStopped) {
        if (navigationsLeft-- <= 0) throw new Error(`${adapter.label} kept redirecting the search page, so collection stopped. Please try again.`);
        console.log("[JobCollector:bg] content script asked to navigate again:", result.message);
        await waitForContentReady(automationTabId);
        result = await sendCollectWithRetry(automationTabId, { ...config, searches: [search] });
      }
      if (result?.ok === false) throw new Error(result.error || "Collection failed");
      console.log("[JobCollector:bg] search finished:", search.term, result);
    }
    if (!collectionStopped) {
      const { jobs = [] } = await chrome.storage.local.get("jobs");
      const { runState = {} } = await chrome.storage.local.get("runState");
      await chrome.storage.local.set({ runState: { ...runState, status: "completed", phase: "collected", collected: jobs.length } });
    }
  } finally {
    automationTabId = null;
  }
}

chrome.runtime.onMessageExternal.addListener((message, sender, sendResponse) => {
  (async () => {
    if (message.type === "PING") {
      sendResponse({ ok: true, name: "linkedin-job-collector", version: chrome.runtime.getManifest().version });
      return;
    }
    if (message.type === "GET_STATE") {
      sendResponse(await chrome.storage.local.get(["config", "jobs", "runState", "applicationState"]));
      return;
    }
    if (message.type === "GET_APPLY_FRAME") {
      // Only hand back a recent frame so the page never shows a stale screenshot.
      const fresh = latestFrame && Date.now() - latestFrame.at < 15000 ? latestFrame : null;
      sendResponse({
        ok: true,
        frame: fresh ? fresh.dataUrl : null,
        at: fresh ? fresh.at : null,
        capturing: Boolean(previewTimer),
      });
      return;
    }
    if (message.type === "GET_LINKEDIN_PROFILE") {
      sendResponse(await connectProfile(getAdapter("linkedin"), sender.tab));
      return;
    }
    if (message.type === "GET_PROFILE") {
      const adapter = getAdapter(message.platform);
      if (!adapter) {
        sendResponse({ ok: false, error: `Platform "${message.platform}" is not supported yet.` });
        return;
      }
      sendResponse(await connectProfile(adapter, sender.tab));
      return;
    }
    if (message.type === "GET_TRACKED_JOBS") {
      const { trackedJobs = [] } = await chrome.storage.local.get("trackedJobs");
      sendResponse({ ok: true, jobs: trackedJobs });
      return;
    }
    if (message.type === "RUN_SEARCH") {
      const { applicationQueue, applicationState: activeState, runState } = await chrome.storage.local.get(["applicationQueue", "applicationState", "runState"]);
      if (["starting", "running"].includes(runState?.status) ||
          ACTIVE_APPLICATION_STATUSES.includes(activeState?.status)) {
        throw new Error("Stop or complete the current run first.");
      }
      collectionStopped = false;
      const config = { ...DEFAULTS, ...message.config };
      const application = config.application;
      const maxApplications = applicationLimit(application?.maxApplications);
      if (application || config.maxTotalJobs !== undefined) config.maxTotalJobs = applicationLimit(config.maxTotalJobs ?? maxApplications);
      // Keep credentials out of the saved search config and collection messages.
      delete config.application;
      await chrome.storage.local.set({ applicationCancelled: false, applicationProfile: application?.profile || {}, applicationBackend: application?.backend || {} });
      console.log("[JobCollector:bg] RUN_SEARCH received:", config);
      if (!config.searches?.length || !config.searches[0]?.term) throw new Error("At least one search filter with a keyword is required.");
      await chrome.storage.local.set({ config, jobs: [], jobsCleared: false, applicationQueue: { active: false, pending: [] },
        manualApplySession: { limit: maxApplications, attempted: [] },
        runState: { status: "starting", startedAt: new Date().toISOString(), collected: 0, applicationLimit: maxApplications, submitted: 0, failed: 0 } });
      sendResponse({ ok: true, status: "started" });
      runAutomatedCollection(config).catch(async error => {
        console.error("[JobCollector:bg] runAutomatedCollection failed:", error);
        if (!collectionStopped) await chrome.storage.local.set({ runState: { status: "error", error: error.message, stoppedAt: new Date().toISOString() } });
      });
      return;
    }
    if (message.type === "STOP") {
      await stopAutomation();
      sendResponse({ ok: true });
      return;
    }
    if (message.type === "CLEAR_JOBS" || message.type === "CLEAR") {
      sendResponse(await clearCollectedJobsState()); return;
    }
    if (message.type === "DOWNLOAD") {
      const { jobs = [] } = await chrome.storage.local.get("jobs");
      const url = `data:application/json;charset=utf-8,${encodeURIComponent(JSON.stringify({ jobs }, null, 2))}`;
      await chrome.downloads.download({ url, filename: `jobbuddy-jobs-${Date.now()}.json`, saveAs: false });
      sendResponse({ ok: true });
      return;
    }
    if (message.type === "SAVE_JOB_MATCHES") {
      await mutateJobs(async () => {
      const { jobs = [], runState } = await chrome.storage.local.get(["jobs", "runState"]);
      if (["starting", "running"].includes(runState?.status)) throw new Error("Collection complete hone dein.");
      const matches = new Map((message.jobs || []).map(job => [String(job.job_id), job.match]));
      for (const job of jobs) {
        const match = matches.get(String(job.job_id));
        if (typeof match?.score === "number" && Number.isFinite(match.score)) job.match = match;
      }
      await chrome.storage.local.set({ jobs });
      sendResponse({ ok: true, jobs });
      }); return;
    }
    if (message.type === "START_APPLY") {
      await saveSession(message.backend, message.profile);
      sendResponse(await startManualApplication(message));
      return;
    }
    if (message.type === "SET_SESSION") {
      if (!message.backend?.token || !message.backend?.apiBaseUrl) throw new Error("backend.token and backend.apiBaseUrl are required.");
      await saveSession(message.backend, message.profile);
      sendResponse({ ok: true });
      return;
    }
    if (message.type === "CLEAR_SESSION") {
      await chrome.storage.local.remove("jobbuddySession");
      sendResponse({ ok: true });
      return;
    }
    if (message.type === "SUBMIT_ANSWERS") {
      const current = await chrome.storage.local.get(["applicationAnswers", "applicationState", "applicationCancelled"]);
      if (current.applicationCancelled || current.applicationState?.status !== "needs_answers") throw new Error("The application is not waiting for answers.");
      const applicationState = current.applicationState || APPLICATION_IDLE;
      const answers = { ...(current.applicationAnswers || {}), ...(message.answers || {}) };
      await chrome.storage.local.set({ applicationAnswers: answers });
      const nextState = await setApplicationState({
        ...applicationState,
        status: "filling",
        questions: []
      });
      sendResponse({ ok: true, applicationState: nextState });
      resumeApplication().catch(async error => {
        console.error("[JobCollector:bg] resumeApplication failed:", error);
        await setApplicationState({ ...nextState, status: "error", error: error.message });
      });
      return;
    }
    if (message.type === "CLEAR_APPLICATION") {
      await stopAutomation();
      await chrome.storage.local.set({
        applicationState: APPLICATION_IDLE,
        applicationProfile: {},
        applicationBackend: {},
        applicationAnswers: {},
        applicationTailoredResumeUrl: "",
        applicationAllowSubmit: false
      });
      sendResponse({ ok: true });
      return;
    }
  })().catch(error => sendResponse({ ok: false, error: error.message }));
  return true;
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    if (message.type === "CONTENT_READY") {
      console.log("[JobCollector:bg] content ready on tab", sender.tab?.id, message.href);
      if (sender.tab?.id != null) notifyContentReady(sender.tab.id);
      sendResponse({ ok: true });
      return;
    }
    if (message.type === "GET_STATE") {
      sendResponse(await chrome.storage.local.get(["config", "jobs", "runState", "applicationState"]));
      return;
    }
    if (message.type === "SAVE_CONFIG") {
      await chrome.storage.local.set({ config: message.config });
      sendResponse({ ok: true }); return;
    }
    if (message.type === "OPEN_OPTIONS") {
      await chrome.runtime.openOptionsPage(); sendResponse({ ok: true }); return;
    }
    if (message.type === "APPLY_TRACKED_JOB") {
      sendResponse(await applyTrackedJob(message.job)); return;
    }
    if (message.type === "GET_SESSION_STATUS") {
      const { jobbuddySession } = await chrome.storage.local.get("jobbuddySession");
      sendResponse({ ok: true, connected: Boolean(jobbuddySession?.backend?.token) }); return;
    }
    if (message.type === "OPEN_FRONTEND") {
      await openFrontend(); sendResponse({ ok: true }); return;
    }
    if (message.type === "START") {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab?.url?.includes("linkedin.com/jobs")) throw new Error("Open a LinkedIn Jobs page.");
      collectionStopped = false;
      await chrome.storage.local.set({ jobsCleared: false, runState: { status: "running", startedAt: new Date().toISOString(), collected: 0 } });
      const result = await chrome.tabs.sendMessage(tab.id, { type: "COLLECT", config: message.config || DEFAULTS });
      if (result?.ok === false) await chrome.storage.local.set({ runState: { status: "error", error: result.error, stoppedAt: new Date().toISOString() } });
      sendResponse(result); return;
    }
    if (message.type === "STOP") {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tab?.id) await chrome.tabs.sendMessage(tab.id, { type: "STOP" }).catch(() => {});
      await chrome.storage.local.set({ runState: { status: "stopped", stoppedAt: new Date().toISOString() } });
      sendResponse({ ok: true }); return;
    }
    if (message.type === "JOBS_UPDATED") {
      await mutateJobs(async () => {
      const current = await chrome.storage.local.get(["jobs", "config", "runState", "jobsCleared"]);
      if (current.jobsCleared) { sendResponse({ ok: true, count: 0 }); return; }
      const map = new Map((current.jobs || []).map(j => [j.job_id, j]));
      for (const job of message.jobs || []) map.set(job.job_id, { ...map.get(job.job_id), ...job });
      const jobs = [...map.values()].slice(0, current.config?.maxTotalJobs || Infinity);
      const runState = { ...current.runState, ...message.runState, collected: jobs.length };
      if (automationTabId && runState.status === "completed") runState.status = "running";
      if (collectionStopped) runState.status = "stopped";
      await chrome.storage.local.set({ jobs, runState });
      sendResponse({ ok: true, count: jobs.length });
      }); return;
    }
    if (message.type === "CLEAR") {
      sendResponse(await clearCollectedJobsState()); return;
    }
    if (message.type === "APPLICATION_STATE") {
      const { applicationState = APPLICATION_IDLE, applicationCancelled } = await chrome.storage.local.get(["applicationState", "applicationCancelled"]);
      if (applicationCancelled || (applicationState.job?.job_id && message.state?.job?.job_id !== applicationState.job.job_id)) {
        sendResponse({ ok: true }); return;
      }
      const next = await setApplicationState({ ...applicationState, ...(message.state || {}) });
      sendResponse({ ok: true, applicationState: next }); return;
    }
    if (message.type === "ANSWER_APPLICATION_QUESTIONS") {
      const result = await answerApplicationQuestions(message, sender);
      const current = await chrome.storage.local.get("applicationAnswers");
      await chrome.storage.local.set({
        applicationAnswers: { ...(current.applicationAnswers || {}), ...(result.answers || {}) }
      });
      sendResponse(result); return;
    }
    if (message.type === "GET_BACKEND_RESUME") {
      const { applicationBackend = {}, applicationTailoredResumeUrl = "" } =
        await chrome.storage.local.get(["applicationBackend", "applicationTailoredResumeUrl"]);
      // Prefer the resume tailored to this job. If its download fails (e.g. the signed URL expired),
      // fall back to the default uploaded resume so the application can still proceed.
      if (applicationTailoredResumeUrl) {
        try {
          const file = await fetchTailoredResumeFile(applicationTailoredResumeUrl, applicationBackend);
          console.log("[JobCollector:bg] using the tailored resume for this job.");
          sendResponse({ ok: true, file, tailored: true }); return;
        } catch (error) {
          console.warn("[JobCollector:bg] tailored resume download failed; using the default resume instead:", error.message);
        }
      }
      const file = await fetchBackendResumeFile(applicationBackend);
      sendResponse({ ok: true, file }); return;
    }
    if (message.type === "DOWNLOAD") {
      const { jobs = [] } = await chrome.storage.local.get("jobs");
      const url = `data:application/json;charset=utf-8,${encodeURIComponent(JSON.stringify({ jobs }, null, 2))}`;
      await chrome.downloads.download({ url, filename: `jobbuddy-jobs-${Date.now()}.json`, saveAs: true });
      sendResponse({ ok: true }); return;
    }
    if (message.type === "SYNC_API") {
      const { jobs = [], config = DEFAULTS } = await chrome.storage.local.get(["jobs", "config"]);
      const api = config.api || {};
      if (!api.enabled || !api.url) throw new Error("Enable API settings and set the URL.");
      const headers = { "Content-Type": "application/json" };
      if (api.token) headers[api.headerName || "Authorization"] = api.headerName === "Authorization" && !api.token.startsWith("Bearer ") ? `Bearer ${api.token}` : api.token;
      const response = await fetch(api.url, { method: api.method || "POST", headers, body: JSON.stringify({ jobs }) });
      const text = await response.text();
      if (!response.ok) throw new Error(`API ${response.status}: ${text.slice(0, 300)}`);
      sendResponse({ ok: true, status: response.status, response: text.slice(0, 300) }); return;
    }
  })().catch(error => sendResponse({ ok: false, error: error.message }));
  return true;
});
