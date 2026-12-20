# TrajViz Obs for OpenCode 1 and 2

Inspect session health, tools, subagents, context use, and step labels. Use `/obs` for a summary and `/obs dashboard` for the browser dashboard.

## Install

Check `opencode --version` for the terminal or **About OpenCode** for Desktop. They can have different versions. Both versions require Git, [Bun](https://bun.sh) **1.3.0+**, and either [uv](https://docs.astral.sh/uv/) or **Python 3.11+ with `venv` and `pip`**.

| Host | Tested on macOS | Configuration | Entry |
| --- | --- | --- | --- |
| [1.x terminal](#opencode-1-terminal) | 1.15.13, 1.16.2, 1.17.0, 1.18.35, 1.19.4, 1.19.6 | `tui.json` → `plugin` | `dist/tui-v1.js` file |
| [1.x Desktop](#opencode-1-desktop) | 1.19.6 | `opencode.json` → `plugin` | `dist/desktop-v1.js` file |
| [2.x terminal and Desktop](#opencode-2-terminal-and-desktop) | Terminal 2.2.5, Desktop 2.3.2, Desktop server 2.5.1 | `opencode.json` → `plugins` | `opencode` directory |

### Build the adapter

```sh
git clone https://github.com/rshu/TrajViz-Obs.git
cd TrajViz-Obs/opencode
bun install --frozen-lockfile
bun run build
pwd
```

If you already have a checkout, update it with `git pull --ff-only`, then run the install/build commands in its `opencode` directory. Copy the absolute directory printed by `pwd`, pointing to this checkout's `opencode` subdirectory. Keep the checkout in place so OpenCode can load it.

### Running both versions

You can share a build. Keep the configuration files separate. Older 1.x releases reject the 2.x `plugins` key, and 2.x can mistake the 1.x Desktop file for a plugin directory.

On macOS or Linux, keep the default configuration for 2.x. Put the 1.x files below in `~/.config/opencode-v1/opencode/` and launch your 1.x executable with its own configuration directory.

```sh
XDG_CONFIG_HOME="$HOME/.config/opencode-v1" /absolute/path/to/opencode-1
```

For 1.x Desktop, launch its executable from the same shell with the same environment variable. Project-level `opencode.json` and `opencode.jsonc` still apply. Keep version-specific plugin entries in the separate global files.

### OpenCode 1 terminal

Create or edit `~/.config/opencode/tui.json` on macOS/Linux. If you set `XDG_CONFIG_HOME`, use `$XDG_CONFIG_HOME/opencode/tui.json`. Append the file to the existing `plugin` array or start with this file.

```json
{
  "plugin": ["/absolute/path/TrajViz-Obs/opencode/dist/tui-v1.js"]
}
```

Restart the [OpenCode 1 terminal](https://opencode.ai/v1/docs/tui/) and check the slash picker for **TrajViz Obs** before submitting a command. If it is missing, check your build and path. An unrecognized command can reach the model as a prompt.

1. Complete an assistant turn and enter `/obs`. Use **1–7** to switch tabs, **↑↓** to scroll and **Esc** to return to the prompt. Press **c** to cancel a refresh or dashboard launch in the dialog.
2. Run `/obs pane` to pin live metrics or `/obs pane --session <id>` to follow another session. Widen the terminal if the sidebar is hidden. In the command palette, choose **Open pinned Obs tabs** or **Close Obs sidebar**.
3. Run `/obs dashboard` and press **o** to open the URL. Run `/obs dashboard stop` when finished.

The 1.x terminal accepts `/obs` and `/OBS`. Use **↑/↓** at an empty prompt to recall recent commands. Obs keeps up to 12 short, recognized commands in memory. OpenCode handles longer entries.

The 1.x terminal runs diagnostics locally. For AI analysis, fixes and labeling, see [Options](#options). Both 1.x interfaces support transcript-based Prompt Evolution. The private Captured components tab and agent-facing tool require 2.x.

### OpenCode 1 Desktop

In `~/.config/opencode/opencode.json` or your existing `opencode.jsonc`, add this file to the singular `plugin` array. Keep your other plugins. You can also use the terminal entry in `tui.json`.

```json
{
  "plugin": ["/absolute/path/TrajViz-Obs/opencode/dist/desktop-v1.js"]
}
```

1. Fully quit and reopen Desktop. Use its built-in local server. Check the slash picker for **TrajViz Obs**. If another command already owns `/obs`, the adapter leaves it alone.
2. Complete a task. Type `/obs` or `/obs overview` for metrics up to the start of this command. If Enter selects the command in the picker, press Enter again to send it.
3. Run `/obs dashboard` and open the localhost link for charts, step details, and Prompt Evolution. Run `/obs dashboard stop` to close the server for that session.

**Desktop 1.x uses chat.** Each command adds a turn and may incur model charges. Obs computes results locally and sends a short response through your selected model. Later snapshots include these turns.

- `/obs` shows health metrics, peak context, compactions, tool failures and up to three issue categories with affected steps.
- `/obs issue_export` lists issue numbers, categories and steps in chat. It saves the detailed `issues.json` locally and shows its location under `~/.cache` or `$XDG_CACHE_HOME`.
- `/obs telemetry` shows the current setting, queued events and delivery status. Use `/obs disable_telemetry` or `/obs enable_telemetry` to change the setting.

Unsupported commands show the available actions in the same reply. Use `/obs help dashboard` for dashboard details. Setup progress uses OpenCode’s notification API. Some 1.x Desktop builds display only the final chat response. Use the terminal for model-free diagnostics, custom export paths, the live sidebar and updates. The first diagnostic prepares the private runtime and requires network access.

### OpenCode 2 terminal and Desktop

OpenCode Desktop's built-in local server and the terminal use the same global configuration. For **every project** on macOS/Linux, use `~/.config/opencode/opencode.json`. If `opencode.jsonc` already exists in that directory, edit it instead. If neither file exists, create the directory and `opencode.json`:

```sh
mkdir -p ~/.config/opencode
nano ~/.config/opencode/opencode.json
```

If OpenCode is launched with `XDG_CONFIG_HOME`, use `$XDG_CONFIG_HOME/opencode` in place of `~/.config/opencode`.

For a new file, paste the following and replace the example path with your `pwd` output:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/absolute/path/TrajViz-Obs/opencode"]
}
```

Use **`plugins` (plural)** for OpenCode 2. In an existing file, preserve other settings and add this top-level field, or append the adapter path to its existing array. If TrajViz Obs is already listed, update that entry in place. Save in nano with **Ctrl+O**, **Enter**, then exit with **Ctrl+X**.

Alternatively, enable it for **one project only** by putting the entry in `opencode.json` or `opencode.jsonc` in that project's root directory. See OpenCode's [configuration](https://opencode.ai/docs/config) and [plugin](https://opencode.ai/docs/plugins) guides.

### Restart and verify OpenCode 2

#### OpenCode Desktop

1. Finish active tasks and quit Desktop (**Cmd+Q** on macOS). Restart its managed server with the matching Desktop CLI, then reopen Desktop. For the standard macOS installation:

   ```sh
   "/Applications/OpenCode.app/Contents/Resources/opencode-cli" service restart
   ```

   Use the server's original launch environment if you customized its configuration or data directories. Quitting Desktop alone can leave its server running; a different terminal OpenCode version can replace that service with its own version.
2. With Desktop's built-in local server selected, open **Settings → Extensions → Plugins**. Find **trajviz-obs** and make sure its switch is on; this enables the Desktop commands and pane.
3. Open a project and session, complete an assistant response, then enter these commands one at a time in the chat composer:

```text
/obs
/obs dashboard
```

`/obs` opens the live seven-tab panel. If Enter selects it from the slash-command picker, press Enter again to submit it. `/obs dashboard` starts the browser dashboard. Click **Open dashboard** in its result, and run `/obs dashboard stop` when done.

In the panel, use **1–7** or **Tab / Shift+Tab** on the tab strip. Press **↓** to enter the content, **Esc** to return to the composer, **r** to refresh, **w** to toggle watch, **d** for the dashboard, **f** to expand or collapse and **x** to close. Hover over a chart or focus it and use the arrow keys to inspect values. If you close a running command’s dialog, press **l** or choose **Last result** when it finishes.

In the command field, type a tab name to switch views. Use **Tab** to complete a command and **↑/↓** to recall recent command names. Arguments stay out of the history. Commands with options open a separate result. Choose **Open in pane** to follow that result.

If the plugin is missing, check the global configuration and the [absolute adapter path](#build-the-adapter), then restart the app. If its Desktop UI fails to load, use **Reload** on the plugin's settings row. See OpenCode's [Desktop plugin guidance](https://opencode.ai/docs/plugins#desktop).

#### OpenCode terminal

Close the TUI. From the project you want to observe, restart OpenCode's background server and reopen OpenCode:

```sh
opencode service restart
opencode
```

For standalone sessions, close and rerun `opencode --standalone`. With `--server`, restart the connected server and reconnect the TUI instead. Complete an assistant response, then run `/obs` and `/obs dashboard`.

In either OpenCode 2 interface or the OpenCode 1 terminal, `/obs help` shows the basics. `/obs doctor` checks the core runtime and lists optional features without installing packages. The first session analysis prepares a private TrajViz runtime. `/obs dashboard` adds its dashboard dependencies automatically. First-time setup requires network access.

### Update or remove

**OpenCode 1** uses the terminal for `/obs update --check` and `/obs update`. Finish tasks using the checkout, then confirm the revision. If you request cancellation after the checkout starts changing, wait for the final build result. Restart the terminal and Desktop to load the new build. For a Desktop-only setup, run `git pull --ff-only`, `bun install --frozen-lockfile`, and `bun run build` in the checkout’s `opencode` directory, then quit and reopen Desktop. To disable version notices, set `TRAJVIZ_OBS_UPDATE_NOTICES=0` before starting the terminal. To uninstall, remove the respective entry from `tui.json` or `opencode.json` and restart.

**OpenCode 2** supports packages and local checkouts. When you use `/obs`, the terminal and Desktop can show a notice for a newer Obs release. Local checkouts share a daily check on the connected server. If the same update is still available a week later, Obs can remind you. OpenCode handles packages configured to update automatically. Set `TRAJVIZ_OBS_UPDATE_NOTICES=0` in the server’s launch environment to turn off Obs notices.

Run `/obs update --check` in the terminal or Desktop to inspect the connected server's Obs installation. Run `/obs update` to review an available update. Choose **Update** or press **Enter** or **y** to approve. Press **Esc** or **n** to cancel. Package updates preserve your settings, preferences and exact pins. On shared servers, the update affects all clients. Check the server and project in the confirmation.

For the local-checkout installation above, `/obs update --check` shows the installed and available versions and Git revisions. `/obs update` reviews the exact revision, asks for confirmation, fast-forwards the checkout, installs locked dependencies, and builds both interfaces automatically. Finish all tasks on that server first. Automatic local updates require a clean official checkout on `main` tracking `origin/main`; local changes, custom branches, linked worktrees, or incomplete builds require manual attention. Git transport rewrites are shown in the confirmation.

OpenCode can reload the local plugin as the built files change. After reconnecting, use `/obs update --check` to see whether both the server and the interface loaded the updated build. If the earlier build is still loaded, restart the server with its matching-version CLI and original launch environment, then reopen the interface. For Desktop's managed server, use the restart step above. Other projects sharing the checkout also receive its file changes.

A reconnect closes any unconfirmed update prompt. Cancelling before dispatch leaves the package unchanged. After dispatch, cancellation stops waiting, but the server may still finish. If the plugin reloads or disconnects, wait for OpenCode to reconnect and run `/obs update --check` before trying another update. The read-only `obs` agent tool cannot update installations.

If an older plugin does not recognize the update command or its server API, run `git pull --ff-only` in the checkout, then run `bun install --frozen-lockfile` and `bun run build` inside its `opencode` directory. Restart the server and interface afterward.

To disable the adapter, remove its entry from the configuration you edited and repeat the restart step.

## Use

For 1.x Desktop, see [Desktop commands](#opencode-1-desktop). The following commands apply to the 1.x terminal and both 2.x interfaces.

After an assistant response, run `/obs` to open the seven tabs. Use `/obs overview` for a summary, `/obs last` to reopen the previous result or `/obs dashboard` for the browser dashboard. Press **o** in the 1.x terminal. In 2.x, use **Open dashboard** in Desktop. In the terminal, press **o** to open the URL or **c** to copy it. Over SSH, forward the displayed port. Copying requires a terminal that allows OSC 52 clipboard requests.

The [browser dashboard guide](https://github.com/rshu/TrajViz-Obs#browser-dashboard) covers per-step charts, Workflow, the execution timeline, and Deep Dive. For a saved session, use the stop command shown in the launch result. It includes the session selector and any capture session ID.

Use `/obs issue_export [-o review.json]` to list issue numbers and save bilingual suggestions. In **OpenCode 2** terminal and Desktop, use `/obs auto_fix --issue N` for a finding marked `[auto-fix]`. You can preview with uncommitted changes. [Apply fix](../README.md#review-and-fix-issues) requires a clean checkout and creates an isolated fork on the connected server. OpenCode 1.19.6 keeps forks in the original directory, so automatic edits are unavailable there.

After reviewing the preview, press **Enter** or **y** to approve, **Esc** or **n** to cancel. In Desktop, choose **Apply fix**, then **Copy launch command**. Run the full command on the server’s machine. In the fork, use `/obs auto_fix --retry` to review and repeat the original prompt and `/obs auto_fix --finish` to compare the results. After closing the fork, review removal with `/obs auto_fix cleanup` in the original session.

`/obs analyze` shows the current turn. Use `--new` or `--reset` to start a new thread, or `--once` for a single question outside the thread. In either terminal, press **c** on an analysis or fixes result to copy the answer. Press **l** in the pane to reopen the last result without a new call. Desktop offers **Copy** and **Last result**. After `/obs label`, use the displayed `/obs labels` command for a phase summary.

On **3 · Issues**, use **j/k** to select a finding, **←/→** to change the cited step, **e** to inspect it and **i** for a one-off AI question. Press **a** to preview an eligible fix in 2.x or review manual guidance in 1.x. On 2.x Desktop, open a finding before pressing **a** or **i**.

On **4 · Patterns**, compare slow steps, token use and recorded costs. **7 · Timeline** shows the latest steps first. In the terminal, press **e** to filter errors or **t** for the full timeline. Desktop offers both controls. Use `/obs step N` for any step.

Use `/obs dashboard --html session.html` to save an offline copy. Add `--dark` for dark charts, or `--inline-plotly` to a live dashboard command to make its browser HTML exports work offline.

In either terminal, use **1–7** or **Tab / Shift+Tab** to switch tabs. Scroll with **j/k**, **↑/↓**, **PgUp/PgDn** or **Home/End**. Press **r** to refresh, **w** to toggle watch, **d** for the dashboard, **f** to expand or restore, **0** to return to live and **x** to close.

Use **b/n** to page through results and **c** to copy the result or dashboard URL. During a command, **c** cancels when the progress indicator offers **Cancel**. You can also run `/obs cancel`.

- **1.x terminal** uses a separate sidebar. Choose **Open tabs** first. **Esc** dismisses the dialog. Run `/obs pane close` to unpin the sidebar.
- **2.x terminal** supports **s** to expand a shortened session title. **Esc** returns to the prompt and closes the pane if there’s no room to dock it. Run `/obs pane` to refocus.
- **2.x** [charts](https://github.com/rshu/TrajViz-Obs#demo) show token use, context occupancy and step time excluding recorded subagent waits. Terminal token traces share a scale. In **Tools**, **×** marks failures even with `NO_COLOR=1`. **Agents** shows activity by step.

Use `/obs help` for a quick start, `/obs help <command>` for a topic or `/obs help all` for the full list. `/obs sessions` lists project sessions with local timestamps and available token and file counts. Add `--session <id|prefix|path>` to inspect a different run for one command. See the [shared usage guide](../README.md#use) for more examples.

To follow a saved run, use `/obs pane --session <id>`. In 2.x you can also choose **Open in pane** from a result. Desktop’s command field follows the session shown in the panel. Choose **Back to live session** or run `/obs` in 2.x to return. In the 1.x terminal, run `/obs pane`.

`/obs compare <other>` and `/obs scorecard <other>` use the first named run as the baseline. Add `--reverse` to use the current run as the baseline, or compare saved runs with `/obs scorecard <first> <second> --no-self`.

For a saved OTLP capture, use `/obs sessions --session /path/to/capture`, then `/obs overview --session /path/to/capture --session-id <id>`. Each selected session has separate artifacts and model history. Refresh imported sessions manually after their inputs change. The default TrajViz **0.7.1** runtime provides **37 single-run views**, including `/obs view data_quality` and `/obs view prompt_construction request_id=<id>`. Its built-in **Prompt Evolution** tab shows native evidence or explicitly estimated transcript candidates from the loaded trajectory.

## Options

**OpenCode 1 terminal** accepts a path and options pair in `tui.json`. For example, to opt into model commands, set the [environment provider settings](https://github.com/rshu/TrajViz-Obs#configure) and use this entry.

```json
{
  "plugin": [["/absolute/path/TrajViz-Obs/opencode/dist/tui-v1.js", { "llm": "env" }]]
}
```

The 1.x terminal also accepts `watch`, `statusline`, `dashboardPort`, `openBrowser`, `python`, `trajvizSource`, `cacheRoot`, and `labelMaxSteps`. It stores its runtime under `trajviz-obs/opencode1` in the cache directory. Telemetry preferences and saved dashboard port settings are shared with 2.x when both use the same local state directory.

**OpenCode 2** accepts an object in `opencode.json`.

```json
{
  "plugins": [{
    "package": "/absolute/path/TrajViz-Obs/opencode",
    "options": { "watch": true, "openBrowser": false, "dashboardPort": 0 }
  }]
}
```

In 2.x, `llm` defaults to `session`, using OpenCode's selected model. `analysisModel` and `labelModel` accept `session` or `provider/model`. Model commands show the model, call count and estimated input. They ask before more than four calls. Labeling defaults to 50 steps (`labelMaxSteps`). Results show measured tokens when the provider reports them. Some OpenCode versions return only the answer. Per-request `--max-tokens` and `--temperature` require `llm: "env"` and the [environment provider settings](https://github.com/rshu/TrajViz-Obs#configure).

By default the first snapshot enables a live summary of context, cost and errors. OpenCode 2 Desktop and the terminal remember watch and statusline toggles independently. Saved preferences override these configuration defaults.

`python` overrides interpreter discovery; `trajvizSource` overrides the TrajViz requirement. `cacheRoot` moves the private runtime and session artifacts. Dashboards bind to localhost and stop with `/obs dashboard stop`, `/obs converge stop`, or plugin unload.

Use `/obs dashboard port` to see the effective default or `/obs dashboard port 7863` to change it on the 1.x terminal machine or connected 2.x server during a session. It applies to the next dashboard launch. `auto` selects a port automatically and `default` restores `dashboardPort` from the plugin options. `dashboardPort: 0` means automatic selection. `/obs dashboard --port N` overrides the default for one launch.

OpenCode 2 Desktop and the TUI read full history from their connected server. Headless tool calls discover OpenCode's local service; custom servers can set `serverUrl` to a loopback URL on that server's host and `serverPasswordEnv` (default `OPENCODE_PASSWORD`). Set the named password variable in that server's launch environment. History before compaction is retained. Forks remain separate runs; confirmed subagent sessions appear in the parent trajectory.

Live captures are limited to 32 MiB and 64 sessions in one family. OpenCode 2 supports up to 32 levels of nested agents. For larger inputs, export the session and use `--session /path/to/export.json`.

Usage telemetry is on by default and respects saved opt-outs. Run `/obs disable_telemetry` to stop recording and pause uploads, or `/obs enable_telemetry` to turn it back on, in Desktop or the terminal. The preference persists in the 1.x host’s state directory or the connected 2.x server. The collector defaults to `127.0.0.1:8765`. After enabling, reopen any existing dashboards to include browser interactions.

Use `/obs telemetry` to check the destination, queue and delivery. On 1.x Desktop, configure the collector in the app’s launch environment. In the terminal or 2.x Desktop, `/obs telemetry_destination` shows the full URL. `/obs telemetry_destination https://telemetry.example.com` changes it immediately on the 1.x terminal machine or 2.x server and adds `/v1/events` automatically. `default` restores the launch setting or the loopback collector. For authenticated delivery, set `TRAJVIZ_OBS_TELEMETRY_TOKEN` and the full `/v1/events` URL in `TRAJVIZ_OBS_TELEMETRY_URL` in that host’s launch environment. Obs uses that token only for this exact endpoint, including when a client specifies `--use-launch-token`. [Telemetry setup](https://github.com/rshu/TrajViz-Obs/blob/main/telemetry/README.md#plugin-configuration)

OpenCode 1 reports the terminal or Desktop server version when available. OpenCode 2 clients on a shared server use its installation ID and version. The first upload can omit the version while the collector confirms support.

On OpenCode 2, for the experimental **Captured components**, [enable local capture on the server before launch](../PROMPT_CAPTURE.md), complete a response, then run `/obs dashboard` and select **Captured components**. TUI and Desktop use the same read-only, current-session view. Capture is off by default and separate from usage telemetry. These private sidecars are excluded from exports and do not populate the built-in **Prompt Evolution** tab; native prompt evidence already in an ordinary trajectory can be exported.

## Development

From the checkout's `opencode` directory (packaging also requires Node.js/npm):

```sh
bun run typecheck
bun run test
npm pack
```

The package includes terminal and Desktop components plus the shared Python runtime. The 2.x Desktop extension uses OpenCode's experimental GUI API. Keep private session fixtures, logs, and test output outside the repository.
