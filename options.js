// options.js — settings page: token + filter preferences.

const KEYS = {
  token: "gh_token",
  settings: "gh_settings"
};

const DEFAULT_SETTINGS = {
  includeMentions: true,
  includePullRequests: true,
  includeReviewRequested: true,
  ignoreBots: true,
  onlyParticipating: false,
  botNames: ["dependabot", "renovate", "github-actions", "codecov", "mergify"]
};

const els = {
  token: document.getElementById("token"),
  saveToken: document.getElementById("save-token"),
  testToken: document.getElementById("test-token"),
  clearToken: document.getElementById("clear-token"),
  tokenStatus: document.getElementById("token-status"),
  includeMentions: document.getElementById("includeMentions"),
  includeReviewRequested: document.getElementById("includeReviewRequested"),
  includePullRequests: document.getElementById("includePullRequests"),
  onlyParticipating: document.getElementById("onlyParticipating"),
  ignoreBots: document.getElementById("ignoreBots"),
  botNames: document.getElementById("botNames"),
  saveSettings: document.getElementById("save-settings"),
  settingsStatus: document.getElementById("settings-status")
};

document.addEventListener("DOMContentLoaded", init);

async function init() {
  await loadSettings();
  els.saveToken.addEventListener("click", saveToken);
  els.clearToken.addEventListener("click", clearToken);
  els.testToken.addEventListener("click", testToken);
  els.saveSettings.addEventListener("click", saveSettings);
}

async function loadSettings() {
  const data = await chrome.storage.local.get([KEYS.token, KEYS.settings]);
  const settings = { ...DEFAULT_SETTINGS, ...(data[KEYS.settings] || {}) };

  // Token is stored raw so the user can see that one exists, but we never
  // preview it in plaintext — we show a masked placeholder instead.
  if (data[KEYS.token]) {
    els.token.value = "";
    els.token.placeholder = "•••••••••••••  (token saved)";
  }

  els.includeMentions.checked = !!settings.includeMentions;
  els.includeReviewRequested.checked = !!settings.includeReviewRequested;
  els.includePullRequests.checked = !!settings.includePullRequests;
  els.onlyParticipating.checked = !!settings.onlyParticipating;
  els.ignoreBots.checked = !!settings.ignoreBots;
  els.botNames.value = (settings.botNames || []).join(", ");
}

async function saveToken() {
  const value = (els.token.value || "").trim();
  if (!value) {
    flash(els.tokenStatus, "Paste a token first.", "error");
    return;
  }
  await chrome.storage.local.set({ [KEYS.token]: value, gh_etag: null });
  els.token.value = "";
  els.token.placeholder = "•••••••••••••  (token saved)";
  flash(els.tokenStatus, "Saved. Refreshing notifications…");
  chrome.runtime.sendMessage({ type: "REFRESH_NOW" }, () => {
    if (chrome.runtime.lastError) {
      // Service worker might be asleep, that's fine — it'll pick up on next alarm.
    }
  });
}

async function clearToken() {
  if (!confirm("Remove the saved GitHub token from this device?")) return;
  await chrome.storage.local.remove([KEYS.token, "gh_etag", "gh_notifications"]);
  els.token.value = "";
  els.token.placeholder = "ghp_…";
  flash(els.tokenStatus, "Token removed.");
}

async function testToken() {
  const typed = (els.token.value || "").trim();
  const stored = (await chrome.storage.local.get(KEYS.token))[KEYS.token];
  const token = typed || stored;
  if (!token) {
    flash(els.tokenStatus, "No token to test.", "error");
    return;
  }
  els.testToken.disabled = true;
  try {
    const res = await fetch("https://api.github.com/user", {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28"
      }
    });
    if (res.ok) {
      const user = await res.json();
      flash(els.tokenStatus, `OK — authenticated as @${user.login}.`);
    } else if (res.status === 401) {
      flash(els.tokenStatus, "Token rejected (401). Double-check the value.", "error");
    } else {
      flash(els.tokenStatus, `GitHub returned ${res.status}.`, "error");
    }
  } catch (err) {
    flash(els.tokenStatus, `Network error: ${err.message}`, "error");
  } finally {
    els.testToken.disabled = false;
  }
}

async function saveSettings() {
  const settings = {
    includeMentions: els.includeMentions.checked,
    includeReviewRequested: els.includeReviewRequested.checked,
    includePullRequests: els.includePullRequests.checked,
    onlyParticipating: els.onlyParticipating.checked,
    ignoreBots: els.ignoreBots.checked,
    botNames: els.botNames.value
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  };
  // Invalidate the etag since filters changed the meaningful view of data.
  await chrome.storage.local.set({ [KEYS.settings]: settings, gh_etag: null });
  flash(els.settingsStatus, "Settings saved.");
  chrome.runtime.sendMessage({ type: "REFRESH_NOW" }, () => void chrome.runtime.lastError);
}

function flash(el, msg, kind) {
  el.textContent = msg;
  el.classList.add("show");
  el.style.color = kind === "error" ? "var(--danger)" : "var(--success)";
  clearTimeout(flash._t);
  flash._t = setTimeout(() => el.classList.remove("show"), 2500);
}
