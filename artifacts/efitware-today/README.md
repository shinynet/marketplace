# eFitware Today & Quick-Log (Claude Desktop companion)

A small Claude Artifact that shows today's training and this week's goals from your eFitware account, and lets you log sets without leaving Claude Desktop. You can install it as a desktop app with a menu bar item (a system tray icon on Windows) and workout reminder notifications.

People get it from a public Claude Artifact link. Nitro does not serve it, and it is not part of the marketplace plugin, `contract/`, or the immutable release (`scripts/build-release.ts` and the release lock never include it).

## Published link

> **Share URL:** _pending. Devin publishes it from the official eFitware Claude account and records the link here._

## Setup

1. In Claude (claude.ai or Claude Desktop), add the **eFitware** connector and sign in: Settings → Connectors.
2. Open the companion's share link and allow the eFitware connector when the page asks.
3. So Quick-Log can save without a prompt on every action, allow these **6 write tools** for eFitware without per-action approval:
   - `create_workout`
   - `start_workout`
   - `log_set`
   - `log_sets`
   - `update_workout`
   - `create_goal_check_in`

   If any of them is missing or still needs approval, the companion switches to **read-only**. It still shows today's agenda and goals, plus a hint naming what to allow.
4. Optional, in Claude Desktop: choose **Install as app** from the artifact's menu, open the installed app, and select **Enable menu bar item & reminders**. The app asks only for the default app permissions, **menu bar** and **notifications**. It never asks for **Full computer access**. Claude Desktop needs an online sign-in before it can open installed apps.

## Behavior

- **Account day:** each load and refresh calls `get_training_context` and uses `context.today` and `context.timezone`. The desktop clock and time zone never decide the date. The week is the account-local Monday through Sunday that contains `context.today`.
- **Agenda:** `get_calendar({ from: today, to: today, date: today })` returns materialized workouts and scheduled occurrences that have no workout yet.
- **Goals:** `get_goals` lists the active goals, and `get_goal_check_ins({ goalId, dateFrom: monday, dateTo: today })` decides each goal's weekly status. A goal is *checked in this week* when it has at least one check-in in that range and *due this week* when it has none. It is *due today* when its `targetDate` is today, or when today is Sunday and the goal has no check-in this week. The latest check-in that `get_goals` reports is never used, because a future-dated check-in there would hide a missing one this week.
- **Prepare to log:** for a scheduled occurrence, `create_workout({ scheduleId, date, idempotencyKey })` keeps one UUID key across retries, and `get_workout` reads the workout back to get `weId`, `setId` and `revision`.
- **Quick-Log:** `log_set` or `log_sets` (**Log remaining**) sends loads as `{ value, unit }` in the displayed unit and always sends `completed: true`. A set without it is only a draft and does not start the session. Each save mints one UUID `idempotencyKey` and sends the latest `expectedRevision`.
- **Start** (optional): `start_workout` refreshes an untouched plan and leaves the session `planned`.
- **Finish:** only the **Finish workout** button sends `update_workout({ patch: { status: 'completed' }, idempotencyKey, expectedRevision })`. The companion never finishes a workout on its own.
- **Check in:** `create_goal_check_in` keeps one UUID key across retries.

### Errors, retries and conflicts

A tool failure arrives inside the tool result (`isError`, `structuredContent.error.code` and `.status`), not as an HTTP status.

- **Unknown outcome** (timeout, lost connection, offline, 5xx): **Retry** resends the identical request with the same `idempotencyKey` and `expectedRevision`, so the server never records it twice. Until you retry or choose **Dismiss and refresh**, every other save button is disabled, so nothing can send the same change again under a new key.
- **Revision conflict** (`MCP_REVISION_CONFLICT`, status 409): the companion stops and reads `get_workout` again. The form fields switch to the latest server values, and a table shows your change next to what eFitware holds now. Other save buttons stay disabled until you choose **Save again on latest version** or **Keep eFitware's values**. Save again sends your change with a new `idempotencyKey` and the new `expectedRevision`.
- **Disconnected, revoked, write-restricted or offline:** the companion explains what to do. Sections that can still load stay visible. `MCP_ACCESS_REVOKED` (status 403) means the connector needs reconnecting, so it is reported as revoked, not as a write approval problem.

## Develop

| File | Role |
| --- | --- |
| `companion.ts` | Pure logic: account day and week, agenda and goal status, write requests, retry and conflict rules, error classification |
| `companion.test.ts` | Vitest coverage of those rules (part of `pnpm test`) |
| `TodayApp.test.ts` | Mounted-page tests (happy-dom): save buttons stay disabled during a pending retry or conflict, and a conflict shows both versions |
| `TodayApp.vue`, `main.ts`, `styles.css`, `index.html` | The page, the connector bridge, and the desktop manifest (`menu-bar` and `notifications` only) |

Run `pnpm artifact:build` to write one self-contained page to `dist/efitware-today/index.html`. `pnpm typecheck`, `pnpm lint` and `pnpm test` cover this folder.

To publish, give the built page to the Artifact tool from the official eFitware Claude account, with these capabilities:

```json
{
  "mcp": { "servers": [{ "server": "eFitware", "tools": ["get_training_context", "get_calendar", "get_workout", "get_goals", "get_goal_check_ins", "create_workout", "start_workout", "log_set", "log_sets", "update_workout", "create_goal_check_in"] }] },
  "desktop": {}
}
```

The page calls the connector by its claude.ai display name, `eFitware` (`EFITWARE_SERVER` in `companion.ts`). If the publish result reports a different display name, update that constant and publish again. The copy is English only.
