# sottle-source-flomo

Community [flomo (浮墨笔记)](https://flomoapp.com/) source plugin for [Sottle](https://sottle.app) (`tthallos.flomo`).

## Features

- **Two Sync Modes**:
  - **Web API (Incremental, Default)**: Syncs memos incrementally via flomo's web sync endpoint (`/api/v1/memo/updated/`), including soft-delete propagation, hierarchical `#tag/subtag` extraction, image attachments, and direct `Open in flomo` links.
  - **Export HTML / ZIP (Offline)**: Imports flomo's official export `.zip` archive or `index.html` locally with zero network requests and zero tokens required.
- **Forgiving Token Input**: Accepts raw `access_token`, `Bearer <token>`, or the entire JSON value copied from `localStorage.getItem('me')`.
- **Optional Tag Filter**: Restrict sync to specific tag prefixes (e.g., `reading, AI/notes`).
- **Zero External Runtime Dependencies**: Pure Node.js + `@sottle/plugin-sdk` (TypeScript types only).

## Install in Sottle

1. Open **Sottle → Settings → Plugins → Marketplace**.
2. Install **flomo** (`tthallos.flomo`), or open directly via [sottle.app/plugins](https://sottle.app/plugins/).
3. Choose your sync mode:
   - **Web API**: Open [v.flomoapp.com](https://v.flomoapp.com) → DevTools (`F12`) → **Application → Local Storage → `https://v.flomoapp.com` → `me`** → copy `access_token` (or paste the whole JSON) into **flomo Access Token**.
   - **Offline Export**: Open [v.flomoapp.com](https://v.flomoapp.com) → **Settings → Account → Export all data**, then choose the downloaded `.zip` or `index.html` file.
4. Click **Test** → **Sync Now**.

> **Note**: flomo's official Open API is currently write-only (incoming webhooks). Web API mode uses the same read endpoint as the flomo web app and only stores your token locally on your Mac. If you prefer not to use a session token, use **Export HTML / ZIP (Offline)** mode.

## Local Development

```bash
bun install
bun test
bun run typecheck
bun run build
```
