// JobBuddy — Indeed content adapter (SKELETON, Phase 1).
//
// This is the Indeed half of the platform adapter contract, mirroring content.js (LinkedIn):
// it exposes a ContentAdapter { id, collect, apply, pageJobId } and a message listener that
// dispatches through it. The architecture is wired, but the Indeed DOM logic is NOT written
// yet — Indeed's markup and its (iframe-based) apply flow must be read from a live Indeed page
// before real selectors can be added. Until then collect() and apply() throw a clear error so
// turning Indeed on fails loudly instead of silently doing nothing.
//
// Next step (I2): implement collect() against the live Indeed search-results DOM.

const INDEED_NOT_IMPLEMENTED = "Indeed support is not implemented yet.";

// Indeed job ids appear in the URL as jk=<id> or vjk=<id>.
const indeedJobIdFrom = (value) =>
  String(value || "").match(/[?&](?:vjk|jk)=([0-9a-fA-F]+)/)?.[1] || "";

const ContentAdapter = {
  id: "indeed",
  // TODO(I2): scrape the Indeed search-results page. Needs live Indeed DOM selectors.
  collect: async (_config) => {
    throw new Error(INDEED_NOT_IMPLEMENTED);
  },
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
