# Turpo Spoon

A Chrome extension (Manifest V3) that cuts GitHub notification noise: it only surfaces **mentions** and **pull request review requests**, with a live badge count.

## Features

- Polls `GET /notifications` every 2 minutes via `chrome.alarms`
- ETag / `If-None-Match` conditional requests — free when nothing changed
- Follows pagination (up to 5 pages) on the rare full refresh
- Filters to high-signal reasons: `mention`, `team_mention`, `review_requested`, plus other PR activity you choose
- Drops bot notifications (dependabot, renovate, etc.) — list is configurable
- Popup groups Mentions and Pull Requests, each row opens the GitHub page in a new tab
- One-click "mark as read" per row, plus "mark all as read"
- Token stored locally in `chrome.storage.local`; never sent anywhere except `api.github.com`
- Options page lets you test the token, tweak filters, and manage the bot ignore list
- No frameworks, no external libraries, no build step

## Install (unpacked)

1. Open `chrome://extensions`
2. Enable **Developer mode** (top right)
3. Click **Load unpacked** and select this folder
4. Open the extension's options (right-click the icon → Options)
5. Paste a GitHub Personal Access Token with the `notifications` scope and hit **Save token**

You can create a token at https://github.com/settings/tokens. A classic token with `notifications` scope works; a fine-grained token with the "Notifications: Read & write" account permission also works (write is only needed for mark-as-read).

## Files

| File | Purpose |
| --- | --- |
| `manifest.json` | MV3 manifest |
| `background.js` | Service worker: polling, filtering, badge, mark-as-read |
| `popup.html` / `popup.js` | Popup UI |
| `options.html` / `options.js` | Settings page (token + filters) |
| `styles.css` | Shared styles |
| `icons/*` | Toolbar icons |

## Notes on rate limits

Authenticated requests to `/notifications` count against your 5,000/hour GitHub budget. At a 2-minute cadence that's 30/hour worst-case, and most of those will return `304 Not Modified` thanks to the ETag, which does **not** consume rate limit quota. You're fine.
