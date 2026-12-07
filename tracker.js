// Shared by the sidebar and the toolbar popup: store a job in the local tracker,
// updating the existing entry when the same job link is saved again.
async function saveTrackedJob(entry) {
  const { trackedJobs = [] } = await chrome.storage.local.get("trackedJobs");
  const now = new Date().toISOString();
  const existing = entry.url && trackedJobs.find(job => job.url === entry.url);
  if (existing) Object.assign(existing, entry, { updated_at: now });
  else trackedJobs.unshift({ id: crypto.randomUUID(), status: "saved", ...entry, created_at: now, updated_at: now });
  await chrome.storage.local.set({ trackedJobs });
  return { updated: Boolean(existing) };
}
