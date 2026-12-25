// lib/previous-bundle.js - The previous bundle a refresh builds on.
//
// The Lambda writes the stored bundle to a file and passes its path in
// PREVIOUS_BUNDLE. Both scrapers use it to fetch only recent results and
// merge them in, and to keep the old rating history if a fresh read fails.

"use strict";

const fs = require("fs");

// A refresh normally re-fetches only the last 12 months of results and
// merges them into the previous bundle; the full career is re-walked once
// the last full walk is older than this, which picks up late edits and
// deletions to older results.
const FULL_RESULTS_MAX_AGE_DAYS = 60;

let cache;

// The previous bundle handed over by the Lambda, if any (read once).
function readPreviousBundle() {
  if (cache !== undefined) return cache;
  cache = null;
  const p = process.env.PREVIOUS_BUNDLE;
  if (p && fs.existsSync(p)) {
    try {
      cache = JSON.parse(fs.readFileSync(p, "utf8"));
    } catch (e) {
      console.log(`⚠️  Could not read previous bundle: ${e.message}`);
    }
  }
  return cache;
}

// The previous bundle, if new results can be merged into it: every match must
// come from the API (merging keys on resultId).
function mergeablePreviousBundle() {
  const bundle = readPreviousBundle();
  if (!bundle) return null;
  const all = [
    ...(bundle.singles?.matches || []),
    ...(bundle.doubles?.matches || []),
  ];
  if (
    bundle.schemaVersion !== 2 ||
    all.some((m) => m.source !== "api" || m.resultId == null)
  ) {
    return null;
  }
  return bundle;
}

// The previous bundle, if it can seed an incremental results fetch: its last
// full walk must also be recent enough that the 12-month fetch overlaps it.
function loadPreviousBundle() {
  const bundle = mergeablePreviousBundle();
  if (!bundle) return null;
  const fullAgeDays =
    (Date.now() - new Date(bundle.resultsFullAt || 0).getTime()) / 86400000;
  return fullAgeDays > FULL_RESULTS_MAX_AGE_DAYS ? null : bundle;
}

// resultsFullAt for a full walk finished at `scrapedAt`. If some years
// couldn't be read it is backdated so the next walk is due in a day: soon
// enough to fill the gap, without re-walking on every refresh.
function fullWalkDate(scrapedAt, complete) {
  if (complete) return scrapedAt;
  const days = FULL_RESULTS_MAX_AGE_DAYS - 1;
  return new Date(new Date(scrapedAt).getTime() - days * 86400000).toISOString();
}

// Tests only: forget the cached read.
function resetPreviousBundle() {
  cache = undefined;
}

module.exports = {
  FULL_RESULTS_MAX_AGE_DAYS,
  readPreviousBundle,
  mergeablePreviousBundle,
  loadPreviousBundle,
  fullWalkDate,
  resetPreviousBundle,
};
