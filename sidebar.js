// Sidebar UI (runs inside the extension iframe injected by launcher.js).
const $ = selector => document.querySelector(selector);
const NONCE = new URLSearchParams(location.hash.slice(1)).get("k");
const STATUSES = [["saved", "Saved"], ["applied", "Applied"], ["interview", "Interview"], ["offer", "Offer"], ["rejected", "Rejected"]];
const AVATAR_COLORS = ["#6d5dfc", "#22c993", "#3b82f6", "#f5a524", "#ec4899", "#0ea5e9", "#8b5cf6", "#14b8a6"];

const form = $("#job-form");
let page = { url: "", host: "", hasJob: false, hiddenOnSite: false };
let jobs = [];
let view = "add";
let toastTimer;
let lastExtract = null; // last Fetch result, for LinkedIn job id + Easy Apply
let applyingJobId = null;

// ---------- Bridge to the host page (launcher.js) ----------
// launcher.js hands us a private MessagePort; nothing goes through window.postMessage after that.
let port = null;
function toHost(type, extra = {}) {
  port?.postMessage({ type, ...extra });
}

window.addEventListener("message", event => {
  if (port || event.source !== window.parent || event.data?.jb !== NONCE || event.data.type !== "connect" || !event.ports[0]) return;
  port = event.ports[0];
  port.onmessage = ({ data }) => onHostMessage(data || {});
  toHost("ready");
});

let extractResolve = null;
function onHostMessage({ type, page: nextPage, data, view: requested }) {
  if (type === "page" || type === "opened") setPage(nextPage);
  if (requested === "add" || requested === "saved") setView(requested);
  if (type === "extracted" && extractResolve) { extractResolve(data); extractResolve = null; }
}

function setPage(next) {
  if (!next) return;
  const changedUrl = next.url !== page.url;
  page = next;
  if (changedUrl && lastExtract && lastExtract.url !== page.url && applyingJobId !== lastExtract.jobId) hideEasyApply();
  if (changedUrl && (!form.url.value || form.url.value === form.url.dataset.auto)) {
    form.url.value = form.url.dataset.auto = page.url;
  }
  $("#site-label").textContent = page.hiddenOnSite ? "Show button on this site" : "Hide button on this site";
  const fetchBtn = $("#fetch");
  fetchBtn.classList.toggle("detected", page.hasJob);
  $("#fetch-sub").textContent = page.hasJob ? `Job posting detected on ${page.host}` : "Reads the job posting you're viewing";
}

function extract() {
  return new Promise((resolve, reject) => {
    extractResolve = resolve;
    toHost("extract");
    setTimeout(() => { if (extractResolve) { extractResolve = null; reject(new Error("The page didn't respond. Try reloading it.")); } }, 4000);
  });
}

// ---------- Auto-fill ----------
$("#fetch").addEventListener("click", async () => {
  const button = $("#fetch");
  button.classList.add("loading");
  $("#fetch-title").textContent = "Reading this page…";
  $("#fetch-cta").textContent = "";
  try {
    const [data] = await Promise.all([extract(), new Promise(r => setTimeout(r, 450))]);
    const filled = fill(data);
    if (!filled) toast("Couldn't find job details here. Try selecting the description text first.", true);
    else toast(data.source === "structured" ? `Filled ${filled} fields from the job posting` : `Filled ${filled} fields — give them a quick check`);
  } catch (error) {
    toast(error.message, true);
  } finally {
    button.classList.remove("loading");
    $("#fetch-title").textContent = "Auto-fill from this page";
    $("#fetch-cta").textContent = "Fetch";
  }
});

function fill(data = {}) {
  let count = 0;
  for (const name of ["title", "company", "location", "salary", "url", "description"]) {
    const value = (data[name] || "").trim();
    if (!value) continue;
    const input = form.elements[name];
    input.value = value;
    if (name === "url") input.dataset.auto = value;
    input.classList.remove("filled");
    void input.offsetWidth;
    input.classList.add("filled");
    input.closest(".field")?.classList.remove("invalid");
    if (name !== "url") count++;
  }
  if (data.agency) form.agency.checked = true;
  updateCount();
  lastExtract = data;
  if (data.easyApply && data.jobId) showEasyApply();
  else hideEasyApply();
  return count;
}

// ---------- Form ----------
form.description.addEventListener("input", updateCount);
for (const name of ["title", "company"]) {
  form.elements[name].addEventListener("input", () => form.elements[name].closest(".field").classList.remove("invalid"));
}

function updateCount() {
  const n = form.description.value.length;
  $("#desc-count").textContent = n ? `${n.toLocaleString()} chars` : "";
}

form.addEventListener("submit", async event => {
  event.preventDefault();
  const missing = ["title", "company"].filter(name => !form.elements[name].value.trim());
  for (const name of missing) {
    const field = form.elements[name].closest(".field");
    field.classList.remove("invalid");
    void field.offsetWidth;
    field.classList.add("invalid");
  }
  if (missing.length) { form.elements[missing[0]].focus(); return; }

  const entry = formEntry();
  const { updated: existing } = await saveTrackedJob(entry);

  const submit = $("#submit");
  submit.classList.add("done");
  submit.querySelector(".btn-label").textContent = existing ? "Updated" : "Added to tracker";
  setTimeout(() => {
    submit.classList.remove("done");
    submit.querySelector(".btn-label").textContent = "Add to Job Tracker";
  }, 1800);
  toast(existing ? "Job updated in your tracker" : `${entry.title} saved`);
  resetForm();
});

$("#clear").addEventListener("click", () => { resetForm(); hideEasyApply(); });

function formEntry() {
  const entry = {
    title: form.title.value.trim(),
    company: form.company.value.trim(),
    agency: form.agency.checked,
    location: form.location.value.trim(),
    salary: form.salary.value.trim(),
    status: form.status.value,
    url: form.url.value.trim(),
    description: form.description.value.trim(),
    source_host: page.host
  };
  // Keep the LinkedIn id/Easy Apply flag when the saved link is the fetched job, so Saved can apply later.
  if (lastExtract?.jobId && entry.url === lastExtract.url) {
    entry.job_id = lastExtract.jobId;
    entry.easy_apply = Boolean(lastExtract.easyApply);
  }
  return entry;
}

// ---------- One-click Easy Apply ----------
const APPLY_STEPS = {
  opening: ["Opening the job…", 18],
  filling: ["Filling the application…", 45],
  needs_answers: ["Answering screening questions…", 65],
  submitting: ["Submitting…", 88],
  paused: ["Paused: you're editing the form…", 60],
  manual: ["You're finishing it on LinkedIn…", 80]
};

async function showEasyApply() {
  const { connected } = await chrome.runtime.sendMessage({ type: "GET_SESSION_STATUS" }).catch(() => ({}));
  $("#easy-apply").hidden = false;
  renderApply(connected ? "ready" : "signin");
}

function hideEasyApply() {
  if (applyingJobId) return;
  $("#easy-apply").hidden = true;
}

function renderApply(state, detail = "") {
  const box = $("#easy-apply");
  const button = $("#ea-btn");
  const step = APPLY_STEPS[state];
  box.dataset.state = step ? "running" : state;
  button.disabled = Boolean(step) || state === "submitted";
  $("#ea-progress").style.width = `${step ? step[1] : state === "submitted" ? 100 : 0}%`;
  const copy = {
    ready: ["Easy Apply available", "JobBuddy fills and submits it with your profile and resume.", "Apply with JobBuddy"],
    signin: ["Easy Apply available", "Sign in to JobBuddy once to unlock one-click apply.", "Sign in to JobBuddy"],
    submitted: ["Application submitted", "Saved to your tracker as Applied.", "Applied"],
    error: ["Couldn't finish this application", detail || "Something went wrong on LinkedIn.", "Try again"]
  }[state] || ["Applying with JobBuddy", "Keep the LinkedIn tab open — this usually takes under a minute.", step[0]];
  $("#ea-title").textContent = copy[0];
  $("#ea-sub").textContent = copy[1];
  $("#ea-label").textContent = copy[2];
}

$("#ea-btn").addEventListener("click", async () => {
  const state = $("#easy-apply").dataset.state;
  if (state === "signin") return chrome.runtime.sendMessage({ type: "OPEN_FRONTEND" });
  if (!lastExtract?.jobId) return;
  const entry = { ...formEntry(), url: lastExtract.url, job_id: lastExtract.jobId, easy_apply: true };
  entry.title ||= lastExtract.title;
  entry.company ||= lastExtract.company;
  await saveTrackedJob(entry);
  applyingJobId = entry.job_id;
  renderApply("opening");
  const result = await chrome.runtime.sendMessage({ type: "APPLY_TRACKED_JOB", job: entry }).catch(error => ({ ok: false, error: error.message }));
  if (!result?.ok) {
    applyingJobId = null;
    renderApply(result?.code === "NO_SESSION" ? "signin" : "error", result?.error);
  }
});

// Progress comes from the existing apply flow (background → applicationState).
chrome.storage.onChanged.addListener((changes, area) => {
  const state = area === "local" && changes.applicationState?.newValue;
  if (!state || !applyingJobId || state.job?.job_id !== applyingJobId) return;
  if (state.status === "submitted") {
    applyingJobId = null;
    renderApply("submitted");
    toast("Application submitted 🎉");
  } else if (state.status === "error" || state.status === "cancelled") {
    applyingJobId = null;
    renderApply("error", state.error || "The application was stopped.");
  } else if (APPLY_STEPS[state.status]) {
    renderApply(state.status);
  }
});

function resetForm() {
  form.reset();
  form.url.value = form.url.dataset.auto = page.url || "";
  form.querySelectorAll(".invalid").forEach(el => el.classList.remove("invalid"));
  updateCount();
}

// ---------- Saved jobs ----------
async function loadJobs() {
  ({ trackedJobs: jobs = [] } = await chrome.storage.local.get("trackedJobs"));
  renderList();
}

async function saveJobs() {
  await chrome.storage.local.set({ trackedJobs: jobs });
  renderList();
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.trackedJobs) { jobs = changes.trackedJobs.newValue || []; renderList(); }
});

$("#search").addEventListener("input", renderList);

function renderList() {
  $("#saved-count").textContent = jobs.length;
  $("#hero-sub").textContent = jobs.length ? `${jobs.length} job${jobs.length === 1 ? "" : "s"} in your tracker` : "Save roles from any site in one click";
  const query = $("#search").value.trim().toLowerCase();
  const visible = query ? jobs.filter(job => `${job.title} ${job.company} ${job.location}`.toLowerCase().includes(query)) : jobs;
  const list = $("#list");
  list.replaceChildren(...visible.map(jobItem));
  $("#empty").hidden = jobs.length > 0;
  $(".search").hidden = jobs.length === 0;
}

function jobItem(job, index) {
  const li = document.createElement("li");
  li.className = "job";
  li.style.animationDelay = `${Math.min(index, 8) * 30}ms`;

  const avatar = el("div", "avatar", (job.company || "?").trim()[0].toUpperCase());
  avatar.style.background = AVATAR_COLORS[hash(job.company) % AVATAR_COLORS.length];

  const title = el("h3", "job-title", job.title);
  if (job.agency) title.append(el("span", "agency-tag", "Agency"));
  const meta = el("div", "job-meta", [job.company, job.location, job.salary].filter(Boolean).join(" · "));

  const select = document.createElement("select");
  select.className = "status-select";
  select.setAttribute("aria-label", "Status");
  for (const [value, label] of STATUSES) select.add(new Option(label, value, false, value === job.status));
  select.dataset.status = job.status;
  select.addEventListener("change", async () => {
    job.status = select.value;
    job.updated_at = new Date().toISOString();
    await saveJobs();
  });

  const actions = el("div", "job-actions");
  if (job.url) actions.append(iconButton("Open job", '<path d="M8 4H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1v-3M11 4h5v5M16 4l-7 7"/>', () => chrome.tabs.create({ url: job.url })));
  actions.append(iconButton("Delete", '<path d="M4 6h12M8 6V4.5A1.5 1.5 0 0 1 9.5 3h1A1.5 1.5 0 0 1 12 4.5V6M6 6l.7 9.1A1.5 1.5 0 0 0 8.2 16.5h3.6a1.5 1.5 0 0 0 1.5-1.4L14 6"/>', async () => {
    const removed = jobs.splice(jobs.indexOf(job), 1)[0];
    await saveJobs();
    toast(`Removed ${removed.title}`);
  }, "danger"));

  const foot = el("div", "job-foot");
  foot.append(select);
  if (job.easy_apply && job.job_id && job.status === "saved") foot.append(applyChip(job));
  foot.append(el("span", "job-time", timeAgo(job.created_at)), actions);
  const main = el("div", "job-main");
  main.append(title, meta, foot);
  li.append(avatar, main);
  return li;
}

function applyChip(job) {
  if (APPLY_STEPS[job.apply_state]) return el("span", "apply-chip running", "Applying…");
  const chip = el("button", "apply-chip", job.apply_state === "error" ? "Retry apply" : "Easy Apply");
  chip.type = "button";
  chip.title = job.apply_error || "Apply with JobBuddy in one click";
  chip.addEventListener("click", async () => {
    chip.disabled = true;
    chip.textContent = "Starting…";
    const result = await chrome.runtime.sendMessage({ type: "APPLY_TRACKED_JOB", job }).catch(error => ({ ok: false, error: error.message }));
    if (result?.ok) return toast("Applying — LinkedIn will open in a new tab");
    chip.disabled = false;
    chip.textContent = "Easy Apply";
    toast(result?.error || "Couldn't start the application", true);
    if (result?.code === "NO_SESSION") chrome.runtime.sendMessage({ type: "OPEN_FRONTEND" });
  });
  return chip;
}

function iconButton(label, path, onClick, extra = "") {
  const button = el("button", `icon-btn ${extra}`.trim());
  button.type = "button";
  button.title = label;
  button.setAttribute("aria-label", label);
  button.innerHTML = `<svg viewBox="0 0 20 20">${path}</svg>`;
  button.addEventListener("click", onClick);
  return button;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function hash(value = "") { let h = 0; for (const c of value) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h; }

function timeAgo(iso) {
  const seconds = (Date.now() - new Date(iso).getTime()) / 1000;
  if (!Number.isFinite(seconds) || seconds < 60) return "Just now";
  const units = [[31536000, "y"], [2592000, "mo"], [86400, "d"], [3600, "h"], [60, "m"]];
  const [size, unit] = units.find(([s]) => seconds >= s);
  return `${Math.floor(seconds / size)}${unit} ago`;
}

// ---------- Tabs / chrome ----------
function setView(next) {
  view = next;
  document.querySelectorAll(".tab").forEach(tab => {
    const active = tab.dataset.view === next;
    tab.classList.toggle("active", active);
    tab.setAttribute("aria-selected", String(active));
  });
  $("#view-add").hidden = next !== "add";
  $("#view-saved").hidden = next !== "saved";
  $("#footer").hidden = next !== "add";
  moveInk();
}

function moveInk() {
  const active = document.querySelector(".tab.active");
  const ink = $(".tab-ink");
  ink.style.width = `${active.offsetWidth - 16}px`;
  ink.style.transform = `translateX(${active.offsetLeft + 8}px)`;
}

document.querySelectorAll(".tab").forEach(tab => tab.addEventListener("click", () => setView(tab.dataset.view)));
$("#empty-add").addEventListener("click", () => { setView("add"); form.title.focus(); });
$("#close").addEventListener("click", () => toHost("close"));
$("#view-jobs").addEventListener("click", () => chrome.runtime.sendMessage({ type: "OPEN_FRONTEND" }));

const menu = $("#menu");
const menuBtn = $("#menu-btn");
function setMenu(open) { menu.hidden = !open; menuBtn.setAttribute("aria-expanded", String(open)); }
menuBtn.addEventListener("click", event => { event.stopPropagation(); setMenu(menu.hidden); });
document.addEventListener("click", event => { if (!menu.contains(event.target)) setMenu(false); });
menu.addEventListener("click", event => {
  const action = event.target.closest("[data-action]")?.dataset.action;
  if (!action) return;
  setMenu(false);
  if (action === "dashboard") chrome.runtime.sendMessage({ type: "OPEN_FRONTEND" });
  if (action === "settings") chrome.runtime.sendMessage({ type: "OPEN_OPTIONS" });
  if (action === "site") {
    toHost("setSiteHidden", { hidden: !page.hiddenOnSite });
    toast(page.hiddenOnSite ? "Button restored on this site" : "Button hidden here — press Alt+J to open");
  }
});

document.addEventListener("keydown", event => {
  if (event.key !== "Escape") return;
  if (!menu.hidden) return setMenu(false);
  toHost("close");
});

function toast(message, isError = false) {
  const node = $("#toast");
  node.textContent = message;
  node.classList.toggle("error", isError);
  node.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.remove("show"), 2800);
}

setView("add");
loadJobs();
