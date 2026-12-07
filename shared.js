function buildSearchUrl(search) {
  const u = new URL("https://www.linkedin.com/jobs/search/");
  u.searchParams.set("keywords", search.term || "");
  if (search.location) u.searchParams.set("location", search.location);
  const f = search.filters || {};
  if (f.easyApply) u.searchParams.set("f_AL", "true");
  if (f.jobType?.length) u.searchParams.set("f_JT", f.jobType.join(","));
  if (f.datePosted) u.searchParams.set("f_TPR", f.datePosted);
  if (f.experienceLevel?.length) u.searchParams.set("f_E", f.experienceLevel.join(","));
  if (f.workplaceType?.length) u.searchParams.set("f_WT", f.workplaceType.join(","));
  if (f.sortBy) u.searchParams.set("sortBy", f.sortBy);
  u.searchParams.set("origin", "JOB_SEARCH_PAGE_JOB_FILTER");
  return u.toString();
}

// LinkedIn can list one posting under several job IDs; the same title, company and location is one job.
function postingKey(job) {
  const clean = value => String(value || "").replace(/\s+/g, " ").trim().toLowerCase();
  return clean(job?.title) ? [job.title, job.company, job.location].map(clean).join("|") : "";
}

// Chrome DevTools draws a data-URL image set as a console message's CSS background.
function logScreenshot(label, dataUrl) {
  console.log(`${label}\n%c `, `font-size: 1px; padding: 200px 320px; background: url("${dataUrl}") no-repeat center / contain;`);
}
