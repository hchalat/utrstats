// lambda-handler-v2.js - Lambda function using existing scraper files
// This version uses credentials from environment variables and stores JSON in DynamoDB

const { exec } = require("child_process");
const { promisify } = require("util");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { DynamoDBClient } = require("@aws-sdk/client-dynamodb");
const {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} = require("@aws-sdk/lib-dynamodb");
const { LambdaClient, InvokeCommand } = require("@aws-sdk/client-lambda");

const execAsync = promisify(exec);

// Initialize DynamoDB client with error handling
let dynamoClient;
let dynamoDocClient;
try {
  const dynamoClientRaw = new DynamoDBClient({
    region: process.env.AWS_REGION || "us-east-1",
  });
  dynamoDocClient = DynamoDBDocumentClient.from(dynamoClientRaw);
  dynamoClient = dynamoClientRaw;
} catch (dynamoError) {
  console.error("Failed to initialize DynamoDB client:", dynamoError);
  dynamoClient = null;
  dynamoDocClient = null;
}

// Initialize Lambda client for async invocation
let lambdaClient;
try {
  lambdaClient = new LambdaClient({
    region: process.env.AWS_REGION || "us-east-1",
  });
} catch (lambdaError) {
  console.error("Failed to initialize Lambda client:", lambdaError);
  lambdaClient = null;
}

// Lambda has /tmp for writable files, /var/task for code
const TMP_DIR = "/tmp";
const TASK_DIR = process.env.LAMBDA_TASK_ROOT || "/var/task";
const DYNAMODB_TABLE = process.env.DYNAMODB_TABLE || "utr-year-in-review";

// Canonical per-profile bundle slot. The table's composite key is
// (profileId, year); the bundle covers all years, so it lives at year 0.
const BUNDLE_YEAR = 0;
// Bundles older than this are re-scraped on request so the site stays
// current year-round.
const MAX_DATA_AGE_DAYS = 7;
// Live refresh: when the page being viewed asks for it (`live: true`), a
// bundle older than this is refreshed in the background and the page swaps
// the new data in. Head-to-head opponents don't ask, so they stay on the
// weekly schedule.
const LIVE_REFRESH_MINUTES = 15;
// Every refresh uses the same UTR account, so live refreshes are also capped
// across all profiles (each is about 3 API calls). Past the cap, visitors
// just get the cached bundle.
const MAX_LIVE_REFRESHES_PER_HOUR = 12;
// Live refreshes go over HTTP with the stored token. Only a bundle at least
// this old may fall back to the browser scraper, which can log in.
const LIVE_BROWSER_MIN_AGE_HOURS = 24;
// A pending record older than this is assumed dead (scrape crashed without
// marking failure) and may be reclaimed.
const PENDING_TIMEOUT_MINUTES = 15;
// After a failed refresh, serve the stale bundle (flagged stale) for this long
// before trying another scrape.
// The wait doubles with each consecutive failure (failureCount, reset by a
// successful save) up to the cap, so a broken scraper — e.g. after a UTR
// site change — doesn't keep logging in and scraping on every visit.
const RETRY_BACKOFF_MINUTES = 60;
const MAX_RETRY_BACKOFF_MINUTES = 24 * 60;

function retryBackoffMs(failureCount) {
  const n = Math.max(1, failureCount || 1);
  return (
    Math.min(RETRY_BACKOFF_MINUTES * 2 ** (n - 1), MAX_RETRY_BACKOFF_MINUTES) *
    60 * 1000
  );
}

// True while a record's last failed attempt is still inside its backoff.
function inRetryBackoff(item) {
  const lastAttempt = new Date(item.lastAttemptAt || 0).getTime();
  return Date.now() - lastAttempt < retryBackoffMs(item.failureCount);
}
// DynamoDB caps an item at 400 KB; an uncompressed bundle passes that at
// roughly 700-800 matches, so bundles are stored gzipped (`dataGz`).
const MAX_BUNDLE_BYTES = 380 * 1024;

function packBundle(data) {
  const gz = zlib.gzipSync(JSON.stringify(data));
  if (gz.length > MAX_BUNDLE_BYTES) {
    throw new Error(
      `Bundle too large to store (${Math.round(gz.length / 1024)} KB compressed)`,
    );
  }
  return gz;
}

// A refresh must keep at least this share of the previous bundle's matches
// to replace it.
const MIN_BUNDLE_RETAINED = 0.9;

function countMatches(bundle) {
  return (
    (bundle?.singles?.matches?.length || 0) +
    (bundle?.doubles?.matches?.length || 0)
  );
}

// Reads either storage format: gzipped `dataGz`, or legacy plain `data`.
function unpackBundle(item) {
  if (!item) return null;
  if (item.dataGz) {
    return JSON.parse(zlib.gunzipSync(Buffer.from(item.dataGz)).toString("utf8"));
  }
  return item.data || null;
}

// True while a background refresh holds the record's lock.
function isRefreshRunning(item) {
  const startedAt = new Date(item.refreshStartedAt || 0).getTime();
  return Date.now() - startedAt < PENDING_TIMEOUT_MINUTES * 60 * 1000;
}

// Count one live refresh against the hourly cap. False when the cap is
// reached (or can't be checked: better to skip a refresh than overrun it).
const LIVE_BUDGET_KEY = { profileId: "_liveBudget", year: BUNDLE_YEAR };

async function takeLiveBudget() {
  const hour = Math.floor(Date.now() / 3600000);
  const update = (UpdateExpression, ConditionExpression, values) =>
    dynamoDocClient.send(
      new UpdateCommand({
        TableName: DYNAMODB_TABLE,
        Key: LIVE_BUDGET_KEY,
        UpdateExpression,
        ConditionExpression,
        ExpressionAttributeNames: { "#h": "hourBucket", "#n": "refreshes" },
        ExpressionAttributeValues: { ":h": hour, ":one": 1, ...values },
      }),
    );
  try {
    await update("SET #n = #n + :one", "#h = :h AND #n < :max", {
      ":max": MAX_LIVE_REFRESHES_PER_HOUR,
    });
    return true;
  } catch (e) {
    if (e.name !== "ConditionalCheckFailedException") {
      console.error("Could not check live refresh budget:", e.message);
      return false;
    }
  }
  try {
    // First refresh of a new hour.
    await update("SET #h = :h, #n = :one", "attribute_not_exists(#h) OR #h <> :h", {});
    return true;
  } catch (e) {
    console.log("Live refresh budget used up for this hour");
    return false;
  }
}

// Start a live refresh if it can run within the limits above. Returns
// whether a refresh is running.
async function startLiveRefresh(profileId, year, ageMs) {
  const allowBrowser = ageMs >= LIVE_BROWSER_MIN_AGE_HOURS * 3600000;
  if (!allowBrowser && !(await getUtrJwt(SCRAPE_JWT_MIN_REMAINING_MS))) {
    console.log("No valid session token; skipping live refresh");
    return false;
  }
  return startBackgroundRefresh(profileId, year, { live: true, allowBrowser });
}

// Kick off a stale bundle's refresh as an async self-invocation so the
// visitor gets the old data immediately. `refreshStartedAt` is a lock: one
// refresh per profile at a time, reclaimable after PENDING_TIMEOUT_MINUTES.
// Returns false when no refresh could be started (for a stale bundle the
// caller refreshes inline instead). `live` refreshes count against the
// hourly cap; the lock is taken first so a running one isn't counted twice.
async function startBackgroundRefresh(
  profileId,
  year,
  { live = false, allowBrowser = true } = {},
) {
  const functionName = process.env.AWS_LAMBDA_FUNCTION_NAME;
  if (!lambdaClient || !functionName) return false;
  const key = { profileId, year };
  try {
    await dynamoDocClient.send(
      new UpdateCommand({
        TableName: DYNAMODB_TABLE,
        Key: key,
        UpdateExpression: "SET refreshStartedAt = :now",
        ConditionExpression:
          "attribute_not_exists(refreshStartedAt) OR refreshStartedAt < :cutoff",
        ExpressionAttributeValues: {
          ":now": new Date().toISOString(),
          ":cutoff": new Date(
            Date.now() - PENDING_TIMEOUT_MINUTES * 60 * 1000,
          ).toISOString(),
        },
      }),
    );
  } catch (e) {
    if (e.name === "ConditionalCheckFailedException") {
      console.log("Background refresh already running");
      return true;
    }
    console.error("Could not claim refresh lock:", e.message);
    return false;
  }
  const releaseLock = () =>
    dynamoDocClient
      .send(
        new UpdateCommand({
          TableName: DYNAMODB_TABLE,
          Key: key,
          UpdateExpression: "REMOVE refreshStartedAt",
        }),
      )
      .catch(() => {});
  if (live && !(await takeLiveBudget())) {
    await releaseLock();
    return false;
  }
  try {
    await lambdaClient.send(
      new InvokeCommand({
        FunctionName: functionName,
        InvocationType: "Event",
        Payload: JSON.stringify({ action: "refresh", profileId, allowBrowser }),
      }),
    );
    console.log("Background refresh started");
    return true;
  } catch (e) {
    console.error("Could not start background refresh:", e.message);
    await releaseLock();
    return false;
  }
}

// Helper to ensure all responses have CORS headers
// Define this BEFORE mainHandler so it's always in scope
function createCORSResponse(statusCode, body, headers = {}) {
  return {
    statusCode,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Access-Control-Max-Age": "86400", // 24 hours
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  };
}

// Session slot for the reusable UTR JWT (refreshed on every scrape). Keyed
// with a non-numeric profileId so it never collides with a real player.
const SESSION_KEY = { profileId: "_session", year: BUNDLE_YEAR };

// True if the JWT parses and has more than `minRemainingMs` left before expiry.
function isValid(jwt, minRemainingMs = 60000) {
  if (!jwt || typeof jwt !== "string") return false;
  try {
    const payload = JSON.parse(
      Buffer.from(jwt.split(".")[1], "base64").toString(),
    );
    return payload.exp && payload.exp * 1000 > Date.now() + minRemainingMs;
  } catch (e) {
    return false;
  }
}

// A token handed to the scraper must outlast the scrape itself.
const SCRAPE_JWT_MIN_REMAINING_MS = 15 * 60 * 1000;

// Read a valid (unexpired) UTR JWT for authenticated API calls like search.
// Prefers the token refreshed by the most recent scrape (DynamoDB), and
// falls back to the one bundled with the deploy package.
async function getUtrJwt(minRemainingMs) {
  // 1. DynamoDB session slot (freshest — updated by each scrape).
  if (dynamoDocClient) {
    try {
      const r = await dynamoDocClient.send(
        new GetCommand({ TableName: DYNAMODB_TABLE, Key: SESSION_KEY }),
      );
      if (isValid(r.Item?.jwt, minRemainingMs)) return r.Item.jwt;
    } catch (e) {
      console.error("Error reading session jwt:", e.message);
    }
  }

  // 2. Fall back to the auth state bundled at deploy time.
  try {
    const bundled = path.join(TASK_DIR, "auth-state-lambda.json");
    if (fs.existsSync(bundled)) {
      const auth = JSON.parse(fs.readFileSync(bundled, "utf8"));
      const jwt = (auth.cookies || []).find((c) => c.name === "jwt")?.value;
      if (isValid(jwt, minRemainingMs)) return jwt;
    }
  } catch (e) {
    console.error("Error reading bundled jwt:", e.message);
  }
  return null;
}

// Persist a freshly scraped JWT so search stays authenticated between deploys.
async function storeUtrJwt(cacheDir) {
  if (!dynamoDocClient) return;
  try {
    const authPath = path.join(cacheDir, "auth-state.json");
    if (!fs.existsSync(authPath)) return;
    const auth = JSON.parse(fs.readFileSync(authPath, "utf8"));
    const jwt = (auth.cookies || []).find((c) => c.name === "jwt")?.value;
    if (!jwt) return;
    await saveUtrJwt(jwt);
  } catch (e) {
    console.error("Could not store jwt:", e.message);
  }
}

async function saveUtrJwt(jwt) {
  if (!dynamoDocClient) return;
  await dynamoDocClient.send(
    new PutCommand({
      TableName: DYNAMODB_TABLE,
      Item: { ...SESSION_KEY, jwt, updatedAt: new Date().toISOString() },
    }),
  );
  console.log("Stored refreshed UTR jwt for search");
}

// Self-heal for search: when no stored token is valid (or UTR rejects it),
// log in directly over HTTP with the Lambda's UTR credentials instead of
// waiting for the next full scrape to refresh it. Concurrent callers share
// one login, and a failed login is not retried for a few minutes so a bad
// password doesn't hammer UTR's auth endpoint.
const LOGIN_RETRY_COOLDOWN_MS = 5 * 60 * 1000;
let loginInFlight = null;
let lastLoginFailureAt = 0;

async function refreshUtrJwt() {
  if (loginInFlight) return loginInFlight;
  if (Date.now() - lastLoginFailureAt < LOGIN_RETRY_COOLDOWN_MS) return null;
  loginInFlight = (async () => {
    try {
      const jwt = await loginForUtrJwt();
      if (!isValid(jwt)) throw new Error("login returned no valid jwt");
      try {
        await saveUtrJwt(jwt);
      } catch (e) {
        console.error("Could not store jwt:", e.message);
      }
      return jwt;
    } catch (e) {
      console.error("UTR login for search failed:", e.message);
      lastLoginFailureAt = Date.now();
      return null;
    } finally {
      loginInFlight = null;
    }
  })();
  return loginInFlight;
}

async function loginForUtrJwt() {
  const email = process.env.UTR_EMAIL;
  const password = process.env.UTR_PASSWORD;
  if (!email || !password) throw new Error("UTR credentials not set");

  const r = await fetch("https://app.utrsports.net/api/v1/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ email, password }),
    signal: AbortSignal.timeout(10000),
  });
  if (!r.ok) throw new Error(`login returned ${r.status}`);

  // UTR sets the token as a `jwt` cookie; some responses also echo it in
  // the body, so accept either.
  const cookies =
    typeof r.headers.getSetCookie === "function"
      ? r.headers.getSetCookie()
      : [r.headers.get("set-cookie") || ""];
  for (const c of cookies) {
    const m = /(?:^|[;,]\s*)jwt=([^;]+)/.exec(c);
    if (m) return m[1];
  }
  const body = await r.json().catch(() => ({}));
  return body.jwt || body.token || null;
}

// Proxy UTR's player search (server-side to avoid the browser CORS preflight
// that its API rejects). Returns a trimmed list of { id, name, location, utr }.
async function handleSearch(query) {
  const q = String(query || "").trim();
  if (q.length < 2) {
    return createCORSResponse(200, { success: true, results: [] });
  }
  const jwt = (await getUtrJwt()) || (await refreshUtrJwt());
  if (!jwt) {
    return createCORSResponse(200, {
      success: false,
      error: "Search is temporarily unavailable (no valid session).",
    });
  }
  try {
    const url =
      "https://api.utrsports.net/v2/search/players?query=" +
      encodeURIComponent(q) +
      "&top=10";
    const search = (token) =>
      fetch(url, {
        headers: {
          accept: "application/json",
          authorization: "Bearer " + token,
        },
      });
    let r = await search(jwt);
    // A token can be revoked before it expires; log in again and retry once.
    if (r.status === 401 || r.status === 403) {
      const fresh = await refreshUtrJwt();
      if (fresh) r = await search(fresh);
    }
    if (!r.ok) {
      console.error("UTR search returned", r.status);
      return createCORSResponse(200, {
        success: false,
        error: `Search failed (${r.status}).`,
      });
    }
    const body = await r.json();
    const hits = body.players?.hits || body.hits || [];
    const results = hits
      .map((h) => {
        const s = h.source || h;
        const loc = s.location && (s.location.display || s.location.cityStateZip);
        return {
          id: String(s.id),
          name:
            s.displayName ||
            `${s.firstName || ""} ${s.lastName || ""}`.trim(),
          location: loc || null,
          utr: s.singlesUtrDisplay || (s.singlesUtr ? s.singlesUtr.toFixed(2) : null),
          gender: s.gender || null,
        };
      })
      .filter((r) => r.id && r.name);
    return createCORSResponse(200, { success: true, results });
  } catch (e) {
    console.error("Search error:", e.message);
    return createCORSResponse(200, {
      success: false,
      error: "Search error.",
    });
  }
}

// Function to check for cached files in DynamoDB
async function checkCachedFiles(profileId) {
  try {
    if (!dynamoDocClient) {
      return createCORSResponse(500, {
        success: false,
        error: "DynamoDB client not initialized",
      });
    }

    // Query all items for this profileId
    const response = await dynamoDocClient.send(
      new QueryCommand({
        TableName: DYNAMODB_TABLE,
        KeyConditionExpression: "profileId = :profileId",
        ExpressionAttributeValues: {
          ":profileId": profileId,
        },
      }),
    );

    const cachedFiles = (response.Items || [])
      .filter((item) => item.status === "completed")
      .map((item) => ({
        profileId: item.profileId,
        year: item.year,
        status: item.status,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
      }))
      .sort((a, b) => b.year - a.year); // Sort by year descending

    return createCORSResponse(200, {
      success: true,
      profileId: profileId,
      cachedFiles: cachedFiles,
      count: cachedFiles.length,
    });
  } catch (error) {
    console.error("Error checking cached files:", error);
    return createCORSResponse(500, {
      success: false,
      error: error.message || "Internal server error",
    });
  }
}

// Wrap handler to catch ALL errors, including module loading errors
const mainHandler = async (event) => {
  // Background refresh of a stale bundle (async self-invocation from
  // startBackgroundRefresh). The old bundle stays served until this lands.
  if (event.action === "refresh") {
    const profileId = String(event.profileId || "");
    if (!/^\d{4,10}$/.test(profileId)) {
      return { statusCode: 400, body: "invalid profileId" };
    }
    console.log(`=== Background refresh for ${profileId} ===`);
    // We MUST await here - Lambda freezes the context once the handler returns.
    try {
      await performScrapeAndUpload(
        profileId,
        process.env.UTR_EMAIL,
        process.env.UTR_PASSWORD,
        BUNDLE_YEAR,
        { allowBrowser: event.allowBrowser !== false },
      );
      console.log("=== Background refresh completed ===");
      return { statusCode: 200, body: JSON.stringify({ success: true }) };
    } catch (error) {
      console.error("=== Background refresh failed ===", error);
      // Keep the existing bundle; record the failure so visitors get the
      // retry backoff instead of re-triggering a scrape on every visit.
      try {
        await dynamoDocClient.send(
          new UpdateCommand({
            TableName: DYNAMODB_TABLE,
            Key: { profileId, year: BUNDLE_YEAR },
            UpdateExpression:
              "SET lastError = :err, lastAttemptAt = :now REMOVE refreshStartedAt ADD failureCount :one",
            ConditionExpression: "attribute_exists(profileId)",
            ExpressionAttributeValues: {
              ":err": error.message,
              ":now": new Date().toISOString(),
              ":one": 1,
            },
          }),
        );
      } catch (dbError) {
        console.error("Failed to record refresh failure:", dbError.message);
      }
      return {
        statusCode: 500,
        body: JSON.stringify({ success: false, error: error.message }),
      };
    }
  }

  // Handle OPTIONS preflight requests
  if (
    event.httpMethod === "OPTIONS" ||
    event.requestContext?.http?.method === "OPTIONS"
  ) {
    console.log("OPTIONS preflight request received");
    return createCORSResponse(200, { message: "OK" });
  }

  // Handle GET requests for checking cached files
  const httpMethod =
    event.httpMethod ||
    event.requestContext?.http?.method ||
    event.requestContext?.httpMethod;
  if (httpMethod === "GET") {
    // Player name search: /generate?search=<name>
    const searchQuery = event.queryStringParameters?.search;
    if (searchQuery != null) {
      return await handleSearch(searchQuery);
    }
    const profileId = event.queryStringParameters?.profileId;
    if (profileId) {
      return await checkCachedFiles(profileId);
    }
    return createCORSResponse(400, {
      error: "profileId or search query parameter is required",
    });
  }

  const corsResponse = createCORSResponse;
  // Wrap everything in try-catch to ensure we always return a response
  try {
    console.log("Request:", httpMethod, event.path || event.rawPath || "");

    // Parse request body
    let body;
    try {
      if (event.body) {
        body =
          typeof event.body === "string" ? JSON.parse(event.body) : event.body;
      } else {
        // If no body, try to get from event directly (for direct Lambda invocation)
        body = event;
      }
    } catch (e) {
      console.error("JSON parse error:", e);
      console.error("Body that failed to parse:", event.body);
      return corsResponse(400, {
        error: "Invalid JSON in request body",
        details: e.message,
      });
    }

    // Player name search (POST { search: "<name>" }). Routed through POST
    // because that's the method wired on the API Gateway resource.
    if (body.search != null) {
      return await handleSearch(body.search);
    }

    // `live`: the viewer wants current data (see LIVE_REFRESH_MINUTES).
    // `since`: scrapedAt of the bundle the page already has; if that's still
    // the latest, the reply leaves the data out so polling stays small.
    const { profileId, since } = body;
    const live = body.live === true;

    // All data lives in the canonical bundle slot
    const year = BUNDLE_YEAR;

    // Validate input
    if (!profileId) {
      return corsResponse(400, { error: "Missing required field: profileId" });
    }

    // Enhanced profile ID validation
    if (!/^\d+$/.test(profileId)) {
      return corsResponse(400, {
        error: "Invalid profile ID format. Must be numeric only.",
      });
    }

    // Validate profile ID length (reasonable range: 4-10 digits)
    if (profileId.length < 4 || profileId.length > 10) {
      return corsResponse(400, {
        error: "Invalid profile ID length. Must be between 4 and 10 digits.",
      });
    }


    // Get credentials from environment variables
    const utrEmail = process.env.UTR_EMAIL;
    const utrPassword = process.env.UTR_PASSWORD;

    if (!utrEmail || !utrPassword) {
      return corsResponse(200, {
        success: false,
        error: "Server configuration error: UTR credentials not set",
      });
    }

    // Check if DynamoDB client is initialized
    if (!dynamoDocClient) {
      return corsResponse(200, {
        success: false,
        error: "DynamoDB client initialization failed",
      });
    }

    console.log(`Starting scrape for profile ${profileId}, year ${year}`);

    // Check for an existing bundle in DynamoDB. Fresh bundles are returned
    // immediately; stale ones (older than MAX_DATA_AGE_DAYS) fall through to
    // a re-scrape, with the stale bundle preserved as a fallback in case the
    // scrape fails.
    // updatedAt of the stale bundle, restored if the refresh fails so the
    // bundle keeps reporting its true age instead of looking fresh.
    let staleUpdatedAt = null;
    try {
      const getResponse = await dynamoDocClient.send(
        new GetCommand({
          TableName: DYNAMODB_TABLE,
          Key: {
            profileId: profileId,
            year: year,
          },
        }),
      );

      if (getResponse.Item) {
        const item = getResponse.Item;
        const lastUpdated = new Date(
          item.updatedAt || item.createdAt || 0,
        ).getTime();
        const ageDays = (Date.now() - lastUpdated) / (24 * 60 * 60 * 1000);
        console.log(
          `Found record: status=${item.status}, age=${ageDays.toFixed(1)} days`,
        );

        const cachedData =
          item.status === "completed" || item.status === "pending"
            ? unpackBundle(item)
            : null;
        const bundleResponse = (fields) =>
          corsResponse(200, {
            success: true,
            ...fields,
            ...(since && since === cachedData.scrapedAt
              ? { unchanged: true }
              : { data: cachedData }),
          });
        if (item.status === "completed" && cachedData) {
          if (ageDays < MAX_DATA_AGE_DAYS) {
            const ageMs = Date.now() - lastUpdated;
            let refreshing = isRefreshRunning(item);
            if (
              !refreshing &&
              live &&
              ageMs >= LIVE_REFRESH_MINUTES * 60 * 1000 &&
              !inRetryBackoff(item)
            ) {
              refreshing = await startLiveRefresh(profileId, year, ageMs);
            }
            console.log(`Returning cached bundle (refreshing: ${refreshing})`);
            return bundleResponse({
              refreshing,
              message: "Data retrieved from cache",
            });
          }
          if (inRetryBackoff(item)) {
            console.log("Bundle is stale but a refresh failed recently");
            return bundleResponse({
              stale: true,
              message:
                "Refresh failed recently; showing previously cached data.",
            });
          }
          // Stale-while-revalidate: serve the old bundle now, refresh behind it.
          if (await startBackgroundRefresh(profileId, year)) {
            return bundleResponse({
              refreshing: true,
              message: "Showing cached data; a refresh is running.",
            });
          }
          console.log("Bundle is stale - refreshing inline");
          staleUpdatedAt = item.updatedAt || item.createdAt || null;
          // Fall through to re-scrape.
        } else if (item.status === "pending") {
          const ageMinutes = (Date.now() - lastUpdated) / (60 * 1000);
          if (ageMinutes < PENDING_TIMEOUT_MINUTES && cachedData) {
            // An inline refresh of an existing bundle is running.
            return bundleResponse({
              refreshing: true,
              message: "Showing cached data; a refresh is running.",
            });
          }
          if (ageMinutes < PENDING_TIMEOUT_MINUTES) {
            console.log("Scrape already in progress");
            return corsResponse(200, {
              success: false,
              message:
                "Your data is being processed. Please check back in 30-60 seconds.",
              error:
                "Review data is currently being generated. Please check back in 30-60 seconds.",
            });
          }
          console.log(
            "Pending record timed out (scrape likely died) - retrying",
          );
        } else if (item.status === "failed") {
          // No bundle to fall back on (never loaded, or no matches found):
          // without a backoff every visit — and every poll — would re-scrape.
          if (inRetryBackoff(item)) {
            const lastAttempt = new Date(item.lastAttemptAt || 0).getTime();
            const minutesLeft = Math.ceil(
              (lastAttempt + retryBackoffMs(item.failureCount) - Date.now()) /
                60000,
            );
            console.log(`Previous attempt failed; retry in ${minutesLeft} min`);
            return corsResponse(200, {
              success: false,
              error: `We couldn't load this profile on the last attempt. It will be retried in about ${minutesLeft >= 90 ? `${Math.round(minutesLeft / 60)} hours` : `${minutesLeft} minutes`}.`,
            });
          }
          console.log("Previous attempt failed, will retry");
        }
      }
    } catch (dynamoError) {
      console.error("Error checking DynamoDB:", dynamoError);
      // Continue to try creating new record
    }

    // Claim the work slot. The condition lets a request claim when there is
    // no record, the record isn't pending, or a pending record has timed out
    // — concurrent requests can't double-scrape, but stale locks self-heal.
    // UpdateCommand (not Put) so an existing stale bundle's `data` survives.
    try {
      const nowIso = new Date().toISOString();
      const staleCutoff = new Date(
        Date.now() - PENDING_TIMEOUT_MINUTES * 60 * 1000,
      ).toISOString();
      await dynamoDocClient.send(
        new UpdateCommand({
          TableName: DYNAMODB_TABLE,
          Key: { profileId: profileId, year: year },
          UpdateExpression:
            "SET #s = :pending, updatedAt = :now, createdAt = if_not_exists(createdAt, :now)",
          ConditionExpression:
            "attribute_not_exists(profileId) OR #s <> :pending OR updatedAt < :staleCutoff",
          ExpressionAttributeNames: { "#s": "status" },
          ExpressionAttributeValues: {
            ":pending": "pending",
            ":now": nowIso,
            ":staleCutoff": staleCutoff,
          },
        }),
      );
      console.log("Claimed pending slot in DynamoDB");
    } catch (putError) {
      if (putError.name === "ConditionalCheckFailedException") {
        // Record already exists - someone else is processing or it's pending
        console.log("Record already exists, returning processing message");
        return corsResponse(200, {
          success: false,
          message:
            "Your data is being processed. Please check back in 30-60 seconds.",
          error:
            "Review data is currently being generated. Please check back in 30-60 seconds.",
        });
      } else {
        console.error("Error creating pending record:", putError);
        // Continue anyway - worst case we process twice
      }
    }

    // Run scraping synchronously (fast mode, ~45-90 seconds)
    console.log("Running scrape synchronously...");
    console.log("Profile ID:", profileId);
    console.log("Year:", year);
    console.log("Has credentials:", !!(utrEmail && utrPassword));
    console.log("DynamoDB client initialized:", !!dynamoDocClient);

    try {
      // Run the scrape and wait for it to complete
      console.log("Calling performScrapeAndUpload...");
      const bundle = await performScrapeAndUpload(
        profileId,
        utrEmail,
        utrPassword,
        year,
      );
      console.log("✅ Scrape completed successfully!");
      return corsResponse(200, {
        success: true,
        data: bundle,
        message: "Data generated successfully!",
      });
    } catch (scrapeError) {
      console.error("Scrape failed:", scrapeError);
      console.error("Error name:", scrapeError.name);
      console.error("Error message:", scrapeError.message);
      console.error("Error stack:", scrapeError.stack);

      // Record the failure. If a previous (stale) bundle exists, restore its
      // completed status and serve it rather than losing good data.
      let staleFallback = null;
      try {
        const existing = await dynamoDocClient.send(
          new GetCommand({
            TableName: DYNAMODB_TABLE,
            Key: { profileId, year },
          }),
        );
        const existingData = unpackBundle(existing.Item);
        if (existingData) {
          staleFallback = existingData;
          await dynamoDocClient.send(
            new UpdateCommand({
              TableName: DYNAMODB_TABLE,
              Key: { profileId, year },
              // The claim overwrote updatedAt; put the bundle's real age back.
              UpdateExpression:
                "SET #s = :completed, lastError = :err, lastAttemptAt = :now, updatedAt = :dataAt ADD failureCount :one",
              ExpressionAttributeNames: { "#s": "status" },
              ExpressionAttributeValues: {
                ":completed": "completed",
                ":err": scrapeError.message,
                ":now": new Date().toISOString(),
                ":one": 1,
                ":dataAt":
                  staleUpdatedAt ||
                  existingData.scrapedAt ||
                  new Date(0).toISOString(),
              },
            }),
          );
          console.log("Restored stale bundle after failed refresh");
        } else {
          await dynamoDocClient.send(
            new PutCommand({
              TableName: DYNAMODB_TABLE,
              Item: {
                profileId,
                year,
                status: "failed",
                error: scrapeError.message,
                failureCount: (existing.Item?.failureCount || 0) + 1,
                lastAttemptAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
              },
            }),
          );
          console.log("Marked record as failed in DynamoDB");
        }
      } catch (dbError) {
        console.error("Failed to update error status:", dbError);
      }

      if (staleFallback) {
        return corsResponse(200, {
          success: true,
          stale: true,
          message:
            "Refresh failed; showing previously cached data. It will retry on a later visit.",
          data: staleFallback,
        });
      }

      return corsResponse(500, {
        success: false,
        error: `Failed to generate review: ${scrapeError.message}`,
      });
    }

  } catch (error) {
    console.error("Error in mainHandler:", error);
    return corsResponse(200, {
      success: false,
      error: "Internal server error",
      message: error.message || "Unknown error",
    });
  }
};

// Extract scraping logic into separate function for async execution
// allowBrowser: false limits it to the HTTP scraper — no page loads, no login.
async function performScrapeAndUpload(
  profileId,
  utrEmail,
  utrPassword,
  year,
  { allowBrowser = true } = {},
) {
  // Create temp directories
  const workDir = path.join(
    TMP_DIR,
    `utr-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
  );
  fs.mkdirSync(workDir, { recursive: true });
  const cacheDir = path.join(workDir, "cache");
  fs.mkdirSync(cacheDir, { recursive: true });

  const secretsPath = path.join(workDir, "secrets.json");
  // Canonical bundle written by the generator
  const resultPath = path.join(workDir, `${profileId}-data.json`);

  try {
    // Write credentials to temp file
    const credentials = {
      username: utrEmail,
      email: utrEmail,
      password: utrPassword,
    };
    fs.writeFileSync(secretsPath, JSON.stringify(credentials, null, 2));

    // Keep UTR traffic low: hand the scraper the stored session (so it can
    // usually skip the login flow) and the previous bundle (so it only
    // re-fetches recent results and merges them in).
    const sessionJwt = await getUtrJwt(SCRAPE_JWT_MIN_REMAINING_MS);
    let previousBundlePath = "";
    let previousMatchCount = 0;
    if (dynamoDocClient) {
      try {
        const prev = await dynamoDocClient.send(
          new GetCommand({
            TableName: DYNAMODB_TABLE,
            Key: { profileId, year: BUNDLE_YEAR },
          }),
        );
        const previousBundle = unpackBundle(prev.Item);
        if (previousBundle) {
          previousMatchCount = countMatches(previousBundle);
          previousBundlePath = path.join(workDir, "previous-bundle.json");
          fs.writeFileSync(previousBundlePath, JSON.stringify(previousBundle));
        }
      } catch (e) {
        console.error("Could not load previous bundle:", e.message);
      }
    }
    console.log(
      `Session token: ${sessionJwt ? "reusing stored" : "none"}; previous bundle: ${previousBundlePath ? "yes" : "no"}`,
    );

    // Reference scraper files
    const scraperPath = path.join(TASK_DIR, "scraper-full.js");
    const httpScraperPath = path.join(TASK_DIR, "scraper-http.js");
    const generatorPath = path.join(TASK_DIR, "generate-full-review.js");

    // Check if files exist
    if (!fs.existsSync(scraperPath) || !fs.existsSync(generatorPath)) {
      const availableFiles = fs
        .readdirSync(TASK_DIR)
        .filter((f) => f.includes("scraper") || f.includes("generate"));
      throw new Error(
        `Scraper files not found. Available files: ${availableFiles.join(", ")}`,
      );
    }

    // Set environment variables for the scripts
    process.env.CACHE_DIR = cacheDir;
    process.env.SECRETS_PATH = secretsPath;

    // Change to work directory
    const originalCwd = process.cwd();
    process.chdir(workDir);

    try {
      // Run a scraper. With a valid stored token, the HTTP scraper fetches
      // everything from UTR's JSON API with no browser (a few seconds, a few
      // calls). Without one, or if it fails, the browser scraper runs: it
      // logs in when needed and its fresh token is stored for next time.
      // --fast: skips per-opponent rating histories but DOES fetch the
      // player's own rating history (UTR journey chart, match-time ratings).
      const scraperEnv = {
        ...process.env,
        CACHE_DIR: cacheDir,
        SECRETS_PATH: secretsPath,
        OUTPUT_DIR: workDir,
        UTR_JWT: sessionJwt || "",
        PREVIOUS_BUNDLE: previousBundlePath,
        CHROMIUM_PATH: process.env.CHROMIUM_PATH || "/opt/chromium",
      };
      const runScraper = async (label, command, timeout) => {
        console.log(`Running ${label} scraper: ${command}`);
        const out = await execAsync(command, {
          timeout,
          maxBuffer: 10 * 1024 * 1024,
          env: scraperEnv,
          cwd: workDir,
        });
        console.log(`${label} scraper stdout (first 3000 chars):`, out.stdout.substring(0, 3000));
        if (out.stderr) console.log(`${label} scraper stderr:`, out.stderr.substring(0, 2000));
      };

      let scraped = false;
      if (sessionJwt && fs.existsSync(httpScraperPath)) {
        try {
          await runScraper("HTTP", `node ${httpScraperPath} ${profileId}`, 120000);
          scraped = true;
        } catch (httpError) {
          console.error(
            `HTTP scraper failed (exit ${httpError.code})${allowBrowser ? "; falling back to the browser scraper" : ""}.`,
            (httpError.stdout || "").slice(-1500),
            (httpError.stderr || "").slice(-1500),
          );
        }
      }
      if (!scraped && !allowBrowser) {
        throw new Error("Live refresh failed over HTTP; not using the browser scraper");
      }
      if (!scraped) {
        try {
          await runScraper("browser", `node ${scraperPath} ${profileId} --fast`, 240000);
        } catch (scraperError) {
          console.error("Scraper error:", scraperError);
          throw new Error(
            `Scraper failed: ${scraperError.message}. stdout: ${scraperError.stdout || ""}. stderr: ${scraperError.stderr || ""}`,
          );
        }
      }

      // Run generator
      console.log("Generating review...");
      let generatorOutput;
      try {
        const generatorEnv = {
          ...process.env,
          CACHE_DIR: cacheDir,
          OUTPUT_DIR: workDir, // Tell generator where to find scraper output
        };
        generatorOutput = await execAsync(
          `node ${generatorPath} ${profileId}`,
          {
            timeout: 60000, // 1 minute
            maxBuffer: 10 * 1024 * 1024,
            env: generatorEnv,
            cwd: workDir, // Run from work directory so it can find scraper output
          },
        );
        console.log(
          "Generator output:",
          generatorOutput.stdout.substring(0, 500),
        );
      } catch (generatorError) {
        console.error("Generator error:", generatorError);
        throw new Error(
          `Generator failed: ${generatorError.message}. stdout: ${generatorError.stdout || ""}. stderr: ${generatorError.stderr || ""}`,
        );
      }

      // Read result
      if (!fs.existsSync(resultPath)) {
        throw new Error(`Bundle not generated. Expected: ${resultPath}`);
      }

      const result = JSON.parse(fs.readFileSync(resultPath, "utf8"));

      // A bundle with zero matches means the scrape effectively failed
      // (usually authentication). Throw so the caller's failure handling
      // preserves any previous good bundle instead of overwriting it.
      const totalMatches = countMatches(result);
      if (totalMatches === 0) {
        const loginFailed =
          result.loginSuccessful === false || result.loginError;
        const errorMessage = loginFailed
          ? "Authentication failed - unable to access match data. " +
            (result.loginError || "")
          : "No matches found. The scraper completed but found 0 matches.";
        console.error(errorMessage);
        throw new Error(errorMessage);
      }
      // Matches only accumulate, so a markedly smaller bundle means a partial
      // scrape (e.g. some year calls failed). Keep the previous one instead.
      if (
        previousMatchCount >= 10 &&
        totalMatches < previousMatchCount * MIN_BUNDLE_RETAINED
      ) {
        throw new Error(
          `Refresh found ${totalMatches} matches but the previous bundle has ${previousMatchCount}; keeping the previous bundle.`,
        );
      }

      // Read the generated JSON data to return to user
      // Use the same path we defined earlier (with profile ID)
      const reviewJsonPath = resultPath;
      let reviewData = null;
      if (fs.existsSync(reviewJsonPath)) {
        try {
          reviewData = JSON.parse(fs.readFileSync(reviewJsonPath, "utf8"));
          console.log("Loaded review data for response");
        } catch (e) {
          console.error("Error reading review JSON:", e);
        }
      } else {
        console.error("Review JSON file not found at:", reviewJsonPath);
        // Try using the result we already parsed
        reviewData = result;
        console.log("Using already-parsed result data");
      }

      const bundle = reviewData || result;

      // Save bundle to DynamoDB with completed status. A failed save throws
      // so the caller's failure handling runs (keeps any previous bundle)
      // instead of leaving the record stuck as pending.
      if (dynamoDocClient) {
        const nowIso = new Date().toISOString();
        await dynamoDocClient.send(
          new PutCommand({
            TableName: DYNAMODB_TABLE,
            Item: {
              profileId: profileId,
              year: BUNDLE_YEAR,
              status: "completed",
              dataGz: packBundle(bundle),
              createdAt: nowIso,
              updatedAt: nowIso,
            },
          }),
        );
        console.log("Bundle saved to DynamoDB with completed status");
        // Persist the freshly refreshed JWT so player search stays authed.
        await storeUtrJwt(cacheDir);
      }

      console.log(
        `✅ Data available for profileId: ${profileId}, year: ${year}`,
      );
      return bundle;
    } finally {
      process.chdir(originalCwd);
    }
  } catch (error) {
    console.error("Error:", error);
    console.error("Error stack:", error.stack);
    console.error("Error name:", error.name);

    const errorMessage = error.message.includes("timeout")
      ? "Request timed out. Please try again."
      : error.message.includes("ENOENT")
        ? "Scraper files not found. Please check Lambda package."
        : "Failed to generate review: " + error.message;

    console.error("Error details:", errorMessage);
    throw error;
  } finally {
    // Remove the work dir (credentials file, browser profile, scrape output)
    // on success too — warm containers otherwise fill /tmp run after run.
    try {
      fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 3 });
    } catch (cleanupError) {
      console.log("Cleanup warning (non-critical):", cleanupError.message);
    }
  }
}

// Export handler wrapped to ensure CORS headers are ALWAYS present
// This wrapper catches ALL errors, including unhandled promise rejections
exports.handler = async (event) => {
  // Define CORS response function that's always available (not dependent on createCORSResponse)
  const corsResponse = (statusCode, body) => ({
    statusCode,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Access-Control-Max-Age": "86400",
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

  // Handle OPTIONS preflight requests at the wrapper level (before mainHandler)
  const httpMethod =
    event.httpMethod ||
    event.requestContext?.http?.method ||
    event.requestContext?.httpMethod;
  if (httpMethod === "OPTIONS") {
    console.log("OPTIONS preflight request received at wrapper level");
    return corsResponse(200, { message: "OK" });
  }

  try {
    // Call mainHandler and ensure it returns a response with CORS
    const result = await Promise.resolve(mainHandler(event));

    // Ensure result has CORS headers (in case mainHandler forgot)
    if (result && result.headers) {
      result.headers["Access-Control-Allow-Origin"] = "*";
      result.headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS";
      result.headers["Access-Control-Allow-Headers"] =
        "Content-Type, Authorization";
      result.headers["Access-Control-Max-Age"] = "86400";
    }

    return result;
  } catch (error) {
    // Catch ANY error - this is the critical safety net
    console.error("Unhandled error in Lambda handler wrapper:", error);
    console.error("Error stack:", error.stack);
    // Return 200 with error in body to avoid API Gateway reformatting
    return corsResponse(200, {
      success: false,
      error: "Internal server error",
      message: error.message || "Unknown error",
      type: error.name || "Error",
      stack: process.env.NODE_ENV === "development" ? error.stack : undefined,
    });
  }
};
