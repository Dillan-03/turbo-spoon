// popup.js — renders the popup, talks to the background service worker.
//
// Strategy: paint cached state immediately (fast open), then kick a refresh
// in the background and re-render when it returns.

const listEl = document.getElementById("list");
const statusEl = document.getElementById("status");
const lastSyncEl = document.getElementById("last-sync");
const refreshBtn = document.getElementById("refresh-btn");
const markAllBtn = document.getElementById("mark-all-btn");
const optionsBtn = document.getElementById("options-btn");
const itemTemplate = document.getElementById("item-template");

document.addEventListener("DOMContentLoaded", init);

async function init() {
  refreshBtn.addEventListener("click", handleRefresh);
  markAllBtn.addEventListener("click", handleMarkAll);
  optionsBtn.addEventListener("click", () => chrome.runtime.openOptionsPage());

  // 1. Paint from cache immediately.
  const firstState = await sendMessage({ type: "GET_STATE" });
  if (firstState && firstState.state) render(firstState.state);

  // 2. Fire off a fresh pull in the background.
  handleRefresh();
}

async function handleRefresh() {
  setRefreshing(true);
  try {
    await sendMessage({ type: "REFRESH_NOW" });
    const latest = await sendMessage({ type: "GET_STATE" });
    if (latest && latest.state) render(latest.state);
  } catch (err) {
    showStatus(`Refresh failed: ${err.message || err}`, "error");
  } finally {
    setRefreshing(false);
  }
}

async function handleMarkAll() {
  if (!confirm("Mark all GitHub notifications as read?")) return;
  try {
    await sendMessage({ type: "MARK_ALL_READ" });
    const latest = await sendMessage({ type: "GET_STATE" });
    if (latest && latest.state) render(latest.state);
  } catch (err) {
    showStatus(`Failed: ${err.message || err}`, "error");
  }
}

function setRefreshing(isRefreshing) {
  refreshBtn.disabled = isRefreshing;
  refreshBtn.classList.toggle("spinning", isRefreshing);
}

function showStatus(message, kind) {
  statusEl.hidden = false;
  statusEl.textContent = message;
  statusEl.className = `status status-${kind || "info"}`;
}

function hideStatus() {
  statusEl.hidden = true;
  statusEl.textContent = "";
}

function render(state) {
  // Token gate — nothing else matters if the user hasn't authenticated.
  if (!state.hasToken) {
    listEl.innerHTML = "";
    showStatus("No GitHub token configured. Click the gear icon to add one.", "warn");
    lastSyncEl.textContent = "Not connected";
    return;
  }

  if (state.lastError && state.lastError.message) {
    showStatus(state.lastError.message, "error");
  } else {
    hideStatus();
  }

  const items = Array.isArray(state.notifications) ? state.notifications : [];

  // Group: mentions first, then PRs. Inside a group, newest first.
  const groups = groupNotifications(items);

  listEl.innerHTML = "";
  if (items.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.innerHTML = `
      <div class="empty-emoji" aria-hidden="true">✓</div>
      <div class="empty-title">No important notifications</div>
      <div class="empty-sub">You're clear. We'll check again every couple of minutes.</div>
    `;
    listEl.appendChild(empty);
  } else {
    for (const group of groups) {
      if (group.items.length === 0) continue;
      const header = document.createElement("div");
      header.className = "group-header";
      header.textContent = `${group.label} (${group.items.length})`;
      listEl.appendChild(header);
      for (const n of group.items) listEl.appendChild(renderItem(n));
    }
  }

  lastSyncEl.textContent = state.lastSync
    ? `Last sync ${formatRelative(state.lastSync)}`
    : "Never synced";
}

function groupNotifications(items) {
  const mentions = [];
  const prs = [];
  const sorted = [...items].sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));
  for (const n of sorted) {
    if (n.reason === "mention" || n.reason === "team_mention") {
      mentions.push(n);
    } else {
      prs.push(n);
    }
  }
  return [
    { label: "Mentions", items: mentions },
    { label: "Pull requests", items: prs }
  ];
}

function renderItem(n) {
  const node = itemTemplate.content.firstElementChild.cloneNode(true);
  const badge = node.querySelector(".item-badge");
  const title = node.querySelector(".item-title");
  const typeEl = node.querySelector(".item-type");
  const repoEl = node.querySelector(".item-repo");
  const dismiss = node.querySelector(".item-dismiss");

  const label = labelFor(n);
  badge.textContent = label.short;
  badge.dataset.kind = label.kind;

  title.textContent = n.title || "(untitled)";
  typeEl.textContent = label.long;
  repoEl.textContent = n.repo || "";

  node.addEventListener("click", (evt) => {
    // Clicks on the dismiss X shouldn't also open the page.
    if (evt.target.closest(".item-dismiss")) return;
    if (n.url) chrome.tabs.create({ url: n.url });
  });

  dismiss.addEventListener("click", async (evt) => {
    evt.stopPropagation();
    node.classList.add("dismissing");
    try {
      await sendMessage({ type: "MARK_READ", threadId: n.threadId });
      node.remove();
    } catch (err) {
      node.classList.remove("dismissing");
      showStatus(`Couldn't mark read: ${err.message || err}`, "error");
    }
  });

  return node;
}

function labelFor(n) {
  if (n.reason === "mention" || n.reason === "team_mention") {
    return { kind: "mention", short: "@", long: "Mention" };
  }
  if (n.reason === "review_requested") {
    return { kind: "review", short: "R", long: "Review requested" };
  }
  if (n.type === "PullRequest") {
    return { kind: "pr", short: "PR", long: "Pull request" };
  }
  return { kind: "other", short: "!", long: n.type || "Other" };
}

function formatRelative(ts) {
  const diff = Date.now() - ts;
  const sec = Math.floor(diff / 1000);
  if (sec < 10) return "just now";
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const d = Math.floor(hr / 24);
  return `${d}d ago`;
}

// Promise wrapper around chrome.runtime.sendMessage.
function sendMessage(payload) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(payload, (response) => {
      if (chrome.runtime.lastError) return reject(chrome.runtime.lastError);
      if (!response) return resolve(null);
      if (response.ok === false) return reject(new Error(response.error || "Unknown error"));
      resolve(response);
    });
  });
}
