// background.js — MV3 service worker for Turpo Spoon
//
// Responsibilities:
//   1. Schedule a periodic poll (chrome.alarms, every 2 minutes)
//   2. Fetch /notifications from the GitHub API with ETag conditional requests
//   3. Filter down to high-signal items (mentions, PR review requests, PRs)
//      and drop bot noise when possible
//   4. Cache the filtered list in chrome.storage.local
//   5. Keep the action badge in sync with the unread count
//   6. Expose a message API so the popup can trigger a manual refresh
//      and mark items as read

const GITHUB_API = "https://api.github.com";
const NOTIFICATIONS_ENDPOINT = `${GITHUB_API}/notifications`;
const ALARM_NAME = "turpo-spoon-refresh";
const REFRESH_PERIOD_MINUTES = 2;

// Storage keys (kept in one place so we never typo them elsewhere).
const KEYS = {
  token: "gh_token",
  settings: "gh_settings",
  etag: "gh_etag",
  notifications: "gh_notifications",
  lastSync: "gh_last_sync",
  lastError: "gh_last_error"
};

// Default user-tunable settings. Anything the options page writes will
// shallow-merge on top of these.
const DEFAULT_SETTINGS = {
  includeMentions: true,
  includePullRequests: true,
  includeReviewRequested: true,
  ignoreBots: true,
  onlyParticipating: false,
  botNames: ["dependabot", "renovate", "github-actions", "codecov", "mergify"]
};

// -------- lifecycle --------

chrome.runtime.onInstalled.addListener(async () => {
  await ensureAlarm();
  // Fire a refresh on install so the user sees data as soon as they add a token.
  refresh().catch((err) => console.warn("[turpo-spoon] initial refresh failed", err));
});

chrome.runtime.onStartup.addListener(async () => {
  await ensureAlarm();
  refresh().catch(() => {});
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) {
    refresh().catch((err) => console.warn("[turpo-spoon] scheduled refresh failed", err));
  }
});

// Message router — the popup/options pages talk to us via chrome.runtime.sendMessage.
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    try {
      switch (msg && msg.type) {
        case "REFRESH_NOW": {
          const result = await refresh({ force: true });
          sendResponse({ ok: true, result });
          break;
        }
        case "MARK_READ": {
          await markThreadRead(msg.threadId);
          sendResponse({ ok: true });
          break;
        }
        case "MARK_ALL_READ": {
          await markAllRead();
          sendResponse({ ok: true });
          break;
        }
        case "GET_STATE": {
          const state = await getState();
          sendResponse({ ok: true, state });
          break;
        }
        default:
          sendResponse({ ok: false, error: "Unknown message" });
      }
    } catch (err) {
      console.warn("[turpo-spoon] message handler error", err);
      sendResponse({ ok: false, error: String(err && err.message || err) });
    }
  })();
  // Return true to keep the message channel open for the async sendResponse.
  return true;
});

// -------- alarm plumbing --------

async function ensureAlarm() {
  const existing = await chrome.alarms.get(ALARM_NAME);
  if (!existing) {
    chrome.alarms.create(ALARM_NAME, {
      periodInMinutes: REFRESH_PERIOD_MINUTES,
      // Delay by 0.1 so we don't fire immediately on install (we already kick one off manually).
      delayInMinutes: 0.1
    });
  }
}

// -------- storage helpers --------

async function getToken() {
  const { [KEYS.token]: token } = await chrome.storage.local.get(KEYS.token);
  return token || "";
}

async function getSettings() {
  const { [KEYS.settings]: stored } = await chrome.storage.local.get(KEYS.settings);
  return { ...DEFAULT_SETTINGS, ...(stored || {}) };
}

async function getState() {
  const data = await chrome.storage.local.get([
    KEYS.notifications,
    KEYS.lastSync,
    KEYS.lastError,
    KEYS.token
  ]);
  return {
    notifications: data[KEYS.notifications] || [],
    lastSync: data[KEYS.lastSync] || null,
    lastError: data[KEYS.lastError] || null,
    hasToken: !!data[KEYS.token],
    settings: await getSettings()
  };
}

// -------- core refresh flow --------

/**
 * Fetch notifications from GitHub and reconcile local state.
 * Uses ETag conditional requests so a 304 (nothing changed) costs nothing
 * against the rate limit. Pagination is followed via the Link header until
 * we exhaust results or hit a safety cap of 5 pages.
 */
async function refresh({ force = false } = {}) {
  const token = await getToken();
  if (!token) {
    await setError("Missing GitHub token. Open the extension options to add one.");
    await updateBadge(0);
    return { ok: false, reason: "no-token" };
  }

  const settings = await getSettings();
  const { [KEYS.etag]: storedEtag } = await chrome.storage.local.get(KEYS.etag);

  const params = new URLSearchParams();
  if (settings.onlyParticipating) params.set("participating", "true");
  params.set("per_page", "50");

  let url = `${NOTIFICATIONS_ENDPOINT}?${params.toString()}`;
  const aggregated = [];
  let firstEtag = null;
  let pages = 0;
  const MAX_PAGES = 5;

  try {
    while (url && pages < MAX_PAGES) {
      const headers = {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28"
      };
      // Only send If-None-Match on the *first* page and only when not forcing.
      if (pages === 0 && storedEtag && !force) {
        headers["If-None-Match"] = storedEtag;
      }

      const res = await fetch(url, { headers });

      if (res.status === 304) {
        // Nothing changed — just refresh the lastSync timestamp and bail.
        await chrome.storage.local.set({ [KEYS.lastSync]: Date.now(), [KEYS.lastError]: null });
        const cached = (await chrome.storage.local.get(KEYS.notifications))[KEYS.notifications] || [];
        await updateBadge(cached.length);
        return { ok: true, unchanged: true, count: cached.length };
      }

      if (res.status === 401) {
        await setError("GitHub rejected the token (401). Please update it in options.");
        await updateBadge(0);
        return { ok: false, reason: "unauthorized" };
      }

      if (res.status === 403) {
        const remaining = res.headers.get("X-RateLimit-Remaining");
        const reset = res.headers.get("X-RateLimit-Reset");
        const msg = remaining === "0"
          ? `Rate limited. Resets at ${new Date(Number(reset) * 1000).toLocaleTimeString()}.`
          : "GitHub returned 403. Check token scopes (needs 'notifications').";
        await setError(msg);
        return { ok: false, reason: "forbidden", message: msg };
      }

      if (!res.ok) {
        throw new Error(`GitHub API error ${res.status} ${res.statusText}`);
      }

      if (pages === 0) firstEtag = res.headers.get("ETag");

      const page = await res.json();
      if (Array.isArray(page)) aggregated.push(...page);

      url = parseNextLink(res.headers.get("Link"));
      pages += 1;
    }

    const filtered = filterNotifications(aggregated, settings).map(normalise);

    await chrome.storage.local.set({
      [KEYS.notifications]: filtered,
      [KEYS.lastSync]: Date.now(),
      [KEYS.lastError]: null,
      ...(firstEtag ? { [KEYS.etag]: firstEtag } : {})
    });

    await updateBadge(filtered.length);
    return { ok: true, count: filtered.length };
  } catch (err) {
    console.warn("[turpo-spoon] refresh failed", err);
    await setError(err && err.message ? err.message : String(err));
    return { ok: false, reason: "exception", message: String(err) };
  }
}

async function setError(message) {
  await chrome.storage.local.set({ [KEYS.lastError]: { message, at: Date.now() } });
}

// -------- filtering + normalisation --------

/**
 * Keep only high-signal notifications:
 *   - mentions
 *   - PR review requests
 *   - PRs where the user is otherwise involved
 * Optionally drop notifications whose subject title / repo owner matches a bot.
 */
function filterNotifications(items, settings) {
  const botSet = new Set((settings.botNames || []).map((n) => n.toLowerCase()));

  return items.filter((n) => {
    if (!n || !n.subject) return false;

    const reason = n.reason; // mention, review_requested, author, comment, team_mention, ...
    const type = n.subject.type; // PullRequest, Issue, Commit, Release, ...

    const isMention = reason === "mention" || reason === "team_mention";
    const isReviewRequest = reason === "review_requested";
    const isPull = type === "PullRequest";

    let keep = false;
    if (settings.includeMentions && isMention) keep = true;
    if (settings.includeReviewRequested && isReviewRequest) keep = true;
    if (settings.includePullRequests && isPull && (reason === "author" || reason === "assign" || reason === "comment" || isReviewRequest)) {
      keep = true;
    }
    if (!keep) return false;

    if (settings.ignoreBots) {
      const title = String(n.subject.title || "").toLowerCase();
      const repoOwner = (n.repository && n.repository.owner && n.repository.owner.login || "").toLowerCase();
      const repoName = (n.repository && n.repository.name || "").toLowerCase();
      for (const bot of botSet) {
        if (!bot) continue;
        if (repoOwner === bot) return false;
        if (title.includes(bot)) return false;
        if (repoName.includes(bot)) return false;
      }
    }

    return true;
  });
}

/**
 * Derive a browser-openable URL from the API subject URL, because
 * the raw subject.url points at api.github.com not github.com.
 */
function subjectToHtmlUrl(n) {
  const api = n.subject && n.subject.url;
  if (!api) {
    // Fall back to the repo page so at least something opens.
    return n.repository && n.repository.html_url;
  }
  // api.github.com/repos/{owner}/{repo}/pulls/123 -> github.com/{owner}/{repo}/pull/123
  return api
    .replace("https://api.github.com/repos/", "https://github.com/")
    .replace("/pulls/", "/pull/");
}

function normalise(n) {
  return {
    id: n.id,
    threadId: n.id,
    title: n.subject && n.subject.title,
    type: n.subject && n.subject.type,
    reason: n.reason,
    repo: n.repository && n.repository.full_name,
    repoUrl: n.repository && n.repository.html_url,
    url: subjectToHtmlUrl(n),
    updatedAt: n.updated_at,
    unread: n.unread
  };
}

// Parse the GitHub Link header and return the next page URL (or null).
function parseNextLink(linkHeader) {
  if (!linkHeader) return null;
  const parts = linkHeader.split(",");
  for (const part of parts) {
    const match = part.match(/<([^>]+)>\s*;\s*rel="next"/);
    if (match) return match[1];
  }
  return null;
}

// -------- badge --------

async function updateBadge(count) {
  const text = count > 0 ? (count > 99 ? "99+" : String(count)) : "";
  try {
    await chrome.action.setBadgeText({ text });
    await chrome.action.setBadgeBackgroundColor({ color: "#d73a49" });
  } catch (err) {
    console.warn("[turpo-spoon] badge update failed", err);
  }
}

// -------- mark as read --------

async function markThreadRead(threadId) {
  const token = await getToken();
  if (!token || !threadId) return;
  const res = await fetch(`${GITHUB_API}/notifications/threads/${threadId}`, {
    method: "PATCH",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28"
    }
  });
  if (!res.ok && res.status !== 205) {
    throw new Error(`Failed to mark thread read (${res.status})`);
  }
  // Optimistically remove it from cache and refresh the badge.
  const cached = (await chrome.storage.local.get(KEYS.notifications))[KEYS.notifications] || [];
  const next = cached.filter((n) => n.threadId !== threadId);
  await chrome.storage.local.set({ [KEYS.notifications]: next });
  await updateBadge(next.length);
}

async function markAllRead() {
  const token = await getToken();
  if (!token) return;
  const res = await fetch(`${NOTIFICATIONS_ENDPOINT}`, {
    method: "PUT",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ read: true })
  });
  if (!res.ok && res.status !== 202 && res.status !== 205) {
    throw new Error(`Failed to mark all read (${res.status})`);
  }
  await chrome.storage.local.set({ [KEYS.notifications]: [] });
  await updateBadge(0);
}
