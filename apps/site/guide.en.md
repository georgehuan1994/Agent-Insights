## How to review a task

Start with the user’s request. Identify the goal and any constraints, then compare the assistant’s plan, the actions it took, and its final reply. Check successful operations too. Repeated searches, unexpected reads, and unplanned edits can all succeed.

## Follow the sequence of events in the demo

[Open the online demo](https://georgehuan1994.github.io/Agent-Insights/demo/) or run `ainsights --demo` locally. The sidebar groups sessions into four projects covering rendering, network synchronization, a level editor, and asset tools. Each project includes sessions from Claude Code, Codex, and GitHub Copilot. The projects, frame captures, replays, and performance data are synthetic. The demo never runs the commands in the logs.

You can interact with Tool call details and Activity search directly in the online guide. After changing a query or switching tabs, click “Reset example” to reset just that example. To see the selected activity alongside the timeline or files, click “Open full demo” to continue in a new tab. Use the local workbench for personal logs, plugin installation, and updates.

### Claude Code · TAA ghosting when the render resolution changes

The demo opens on the last two turns of a longer investigation. Choose “Reset view” to see the earlier camera checks, frame comparisons and rendering pipeline analysis. Token counts and timings are simulated.

The railing in the dock scene appears double only on frame 1842, even with the camera locked. The user starts this Claude Code session (动态分辨率切换时的 TAA 拖影) through UED and asks the assistant to find the cause without editing the code yet.

1. **Compare the request with the result.** The selected `Read` request asks for up to 80 lines starting at line 1. The inspector on the right shows that the tool returned all 12 lines of `TAAHistory.hlsli`. Notice that `HistoryUV` uses the current frame’s `ViewSize`. Switch to “Relations” to check UED’s record of the same read.
2. **Check the assistant’s explanation.** A `nested_memory` record follows the read. The assistant mentions a texture allocation rule in the project notes. Expand the next activity group. After delegating to a subagent, the main assistant runs `CaptureProbe` and reads `captures/Dock/1842.json`. The file read starts last and finishes first. Compare the dimensions the main assistant found with the order of constant updates the subagent traced in `TAA.cpp`.
3. **Recalculate the offset from the capture.** The current viewport is 1920 × 1080 and the previous one was 2560 × 1440. The motion vector at the center is zero. Converting that point to pixel coordinates in each viewport gives `(960, 540)` and `(1280, 720)` respectively. Check the offset `[-320, -180]` in the command output.
4. **See what survived compaction.** [Open the automatic compaction record](https://georgehuan1994.github.io/Agent-Insights/demo/?scene=taa-compaction) between the failed test and the first edit. Check which cases failed and what the user approved. Expand the retained messages to find the assistant’s diagnosis followed by the user’s authorization.
5. **Check what the user approved and what the tests covered.** In “Files”, find the edit that replaces `ViewSize` with `PrevViewSize`. It comes after the user grants permission and compaction finishes. The rerun checks three sets of sample coordinates. The final reply still lists a visual check on the target machine as an open task.

**Why is the reading before compaction higher than the previous input bar?** The test failure log arrived after the request and was in context when compaction started. Afterward, only the project instructions, summary and two retained messages count toward the new context. This example estimates one token per three UTF-8 bytes. In real sessions, compaction readings come from the logs.

[Inspect the read and its related UED record](https://georgehuan1994.github.io/Agent-Insights/demo/?scene=taa-read)

### Codex · Character position jumps after rollback

Open “回滚后角色位置跳变” in the `Netcode` project. The character moves right at 6 meters per second, and the simulation runs at 60 ticks per second. The server snapshot already includes the input for tick 1840. The client applies that input again during replay, moving the character an extra 10 centimeters.

In “Events”, press `Ctrl+F` and enter `type:command Strafe.rpl --dump`. Compare the input sequences and positions in the two replays. Then search for `status:denied` to see when the assistant tried to search the neighboring server project and how it used the recording to establish the snapshot timing after the denial. In the second turn, use `type:command Wrap.rpl` to check for missed inputs as the counter wraps through zero.

### GitHub Copilot · Crash after closing the level preview window

Open the Copilot CLI session “关闭关卡预览窗口后崩溃” in the `WorldEditor` project. In the `TraceDump` output, find where the application queues a task and destroys the window in frame 812. Then inspect the call stack for frame 813. Task 93 still calls `Refresh()` on the destroyed panel.

Compare the code the assistant read from `PreviewPanel.cpp` with the edit parameters in the second turn to check which object the callback captures. Then inspect the replay that reuses the window ID. The application should skip task 93. Only the new task, 94, should refresh the reopened panel.

To compare this with a VS Code Chat session, open “Roughness maps look too dark after import” (粗糙度贴图导入后偏暗) under `AssetTools`. In “Evidence”, inspect the raw record for the terminal card. Then open the diff for `TextureFormat.cpp` in “Files” to see why roughness maps now use `RGBA8_UNorm` while base color maps still use `RGBA8_sRGB`.

## Find an action in a long session

Press `Ctrl+P` to search by project or session title. Press `Enter` to open the first matching session. Click a product name below the search box to limit results to that source. Click it again to remove that restriction while keeping your other filters.

Each project starts with its five most recently updated sessions. Click “Show more” to see five more in that project. Search includes sessions you haven’t expanded yet.

Hover over a session to see its full title, update time, project, and client. Click the pin that replaces the date to move the session to **Pinned** at the top of the list. This group shows all pinned sessions that match your filters. Click “Unpin” to return a session to its project. Your browser remembers your pins.

Personal sessions open in “Conversation” at the first message of the main thread. Demo sessions open with an activity group expanded and a specific action selected. If the main thread has no messages, the workbench opens “Events” directly.

- Search previews of questions and replies in the **Message list**. Select “Include progress” to include the assistant’s progress messages from the conversation. The timeline marks user messages with ◆ and assistant messages with ●. Click overlapping markers to choose a message.
- As you scroll through **Conversation**, the current question and latest assistant message stay at the top once their headings scroll out of view. Click either preview to jump back to the message.
- Expand an **activity group** between messages to see commands, tool calls, and subagent records. You can expand a request to inspect its linked attempts and responses. Click the title to inspect the request or “Result” below it to inspect the response. Collapsing the group keeps the selected activity in the inspector.
- **Events** opens in **Operations**, ordered by start time. A row groups a request with the attempts and responses linked to it. The result column shows one detail, such as the lines read, match count, or current task status. A check mark indicates success when there’s no summary. Errors appear directly in the row. Click a result or check mark to inspect the response, or expand the row to compare timestamps, record numbers, and summaries.
- Switch to **Sequence** to check which concurrent call finished first. Each source record has one row. Requests and responses in the same record remain individually selectable. Switching views keeps your selection. Use the tree view button to inspect parent and child events or collapse the activities following a message.
- Switch to **Executions** to see documented attempts. If an attempt fails and a later attempt succeeds under the same request, `executionStatus:failed` finds the failed attempt. Use “Scope and grouping” to select a history or participant, or to separate inferred links.

In “Conversation” and “Operations”, consecutive auxiliary records such as token balance reminders stay collapsed until you expand them or a search matches them. Full paths wrap below the action.

In “Conversation” and all “Events” views, commands and Codex `exec` scripts wrap to fit the available width. Collapsed previews show up to two lines below the title. The title summarizes the action. For example, `git remote -v` lists Git remote URLs, and `rg -g '*.ts' -g '!*.test.ts' render src` searches TypeScript files under `src` for `render`, excluding `*.test.ts`.

When a command’s purpose is clear, the summary omits arguments the workbench can’t interpret. For a partially recognized sequence, the summary shows how many steps remain unparsed. If the count is uncertain, it only flags the unparsed remainder. “Agent description” identifies a summary supplied by the assistant.

If an `exec` script calls `tools.exec_command` directly with a fixed string for `cmd`, the workbench summarizes the recognized command in your selected language. If it can’t identify the command, it keeps the tool name and script text. A script summary adds no execution records. “Executions” only lists attempts with evidence that they ran.

When the workbench can identify the script in a command such as `pwsh -Command` or `bash -lc`, the preview starts with the script. Select the activity to expand the recorded text in place, including the shell path and arguments. Sensitive values stay masked. If the source truncated the command, only the recorded portion is available.

When you select another activity, the previous preview collapses if it opened automatically. To compare two entries, click “Expand” beside the other entry. Your selection stays put, and entries you expand manually stay open. If you click “Collapse” on the selected entry, it stays collapsed until you expand it or select it again after moving away.

When you switch between “Conversation” and “Events”, the workbench follows the selected item if it’s visible. If you’ve scrolled past it, the workbench keeps your reading position and the inspector contents. For a section you collapsed manually, it takes you to the group header.

### View session images

In **Conversation**, scroll to a message to see thumbnails of uploaded images and images the assistant generated. A collapsed activity group shows the image count. Expand it to see screenshots next to the tool results. In **Events**, select an entry to view its images in **Details**. This also works for Universe Editor windows that only have protocol records.

Click a thumbnail to open the full image. The viewer fits it to the window by default. Choose **Actual size** and scroll to read small text in a screenshot. Press `Esc` or click Close to return to your reading position.

| Session source | Images you can view |
| --- | --- |
| Codex | Input attachments, assistant replies, completed image generation calls, and images in tool and MCP results |
| Claude Code | Images in user and assistant messages, tool results, and file read results |
| GitHub Copilot CLI and SDK | Message attachments, separate image assets saved in the session, and tool results |
| GitHub Copilot in VS Code | Request attachments, element screenshots, reply images, tool cards, and results sent to the model |
| Universe Editor | Image blocks in ACP prompts, user and assistant message chunks, tool calls, and tool updates |

The workbench prefers the image saved in the session. **Current file** means the image comes from the machine running Agent Insights and may have changed since the session. If you see **Image folder not authorized**, [allow the folder at startup](deployment.md#授权图片目录) with `--image-root`. When the record contains only a placeholder or length, or the temporary file is gone, the original is unavailable.

The browser downloads the original when the thumbnail becomes visible and scales it for display. PNG, JPEG, GIF, and WebP images up to 24 MiB and 40 million pixels each are supported. Filenames in plain text, Markdown image links, and network URLs do not trigger a download.

### Trace a tool result back to its call

In Claude Code sessions, select a result to compare the call parameters and output in “Details”. When the workbench can identify a unique request, the heading shows the tool name, such as `Bash` or `Read`. Click “Related call” to jump to the request. In the result’s “Evidence” tab, check the original type, `tool_result`. If the workbench can’t identify the request, it keeps the `tool_result` label. It never guesses the tool name from nearby records.

In “TAA ghosting when the render resolution changes”, press `Ctrl+F` and try these three queries.

| Filter | What matches |
| --- | --- |
| `command:python3` | The `Bash` request that calculates the sampling offset |
| `output:-320` | The result containing `[-320, -180]` |
| `command:python3 output:-320` | Two matches for the same call, one in the request containing `python3` and one in the result containing `-320` |

Press `Enter` to switch between the request and the result. The list counts one operation and opens on the result, the second of two matching endpoints. Click “View details” to check the command that calculated the offset. Close the details panel and replace `python3` with `ctest`, keeping `output:-320`. The terms now occur in different calls, so the match count should drop to 0.

[Try activity search](https://georgehuan1994.github.io/Agent-Insights/demo/?scene=taa-search)

A keyword found only in the input matches the request. A keyword found only in the output matches the result. A combined query can match fields across records that belong to the same confirmed call. The counter uses the selected view’s unit. This example counts as one operation or two chronological records. The execution view counts only attempts supported by execution evidence.

### Read matches in context

When you search for a keyword in “Conversation” or “Events”, each matching activity keeps its summary. Look below it for the matching field and a highlighted excerpt. Matches in file paths appear directly in the path. If you use only filters such as `status:failed`, the list keeps its usual summaries and filtering behavior.

Within the filtered range, the workbench shows two activities before and after each match. Overlapping sections appear once. Click “Expand … in context” to show omitted activities in place, then click again to collapse them. Activities shown for context don’t count as matches.

In the filter box, press `Enter` or `Shift+Enter` to cycle forward or backward through matches. “Clear filter” restores the groups you had expanded or collapsed before searching. If you jumped to a result or scrolled, the workbench keeps your reading position and expands the current group if needed. If you didn’t browse the results or there were no matches, it returns to your previous position. The selected range and “Issues only” setting stay in effect.

## Investigate unexpected activity

### Repeated searches

Turn off “Issues only” and search “Events” for a recurring command or keyword. Select the first call, click “Set as baseline”, and select a later call. Compare the search scope, arguments, and results. Check for file changes or new user instructions between calls to see whether the assistant had a reason to repeat the search.

### How much of a file the assistant read

In “Character position jumps after rollback”, for example, search for `GameServer`. Check the actor, tool parameters, and result in “Details” and “Evidence”.

- A filename in a directory listing confirms only that the tool listed the file.
- The path and line numbers in a read request show the requested range. Check whether the tool had permission, whether the read succeeded, and what content the tool actually returned.
- If the log contains only a summary or truncated output, treat anything you can’t verify as unknown.

### Project instructions and saved memories

Suppose the assistant says the renderer allocates history textures at the maximum size. Look back along the timeline for project conventions, earlier conversations, and records of memory loads. Then check whether later frame captures and code independently support that claim.

- In Codex sessions, look in the activity group before the user’s question for project instructions from `AGENTS.md` preserved in the log. See [Check the context available to Codex](#核对-codex-的上下文).
- Claude Code’s `nested_memory` records appear as “Directory memory”. Select a load event and open “Evidence” to check the path and contents saved in the log.
- In a local VS Code Copilot chat, look for a recorded “Manage memory” call. Check the operation and target path to distinguish “View” from “Insert”.

The load time can tell you whether information was available before an action. Without the memory contents or an explicit reference, timing alone can’t establish that the memory influenced the decision.

## Compare a failed command with a rerun

In the TAA session, search for `command:ctest` to find the same test command before and after the edit. Use `status:failed command:ctest` to locate the failed run or [open the failed command directly](https://georgehuan1994.github.io/Agent-Insights/demo/?scene=taa-failure). Compare it with the [rerun](https://georgehuan1994.github.io/Agent-Insights/demo/?scene=taa-success) to verify the sampling coordinates. You still need to replay the scene on the target machine to check whether the ghosting is gone.

1. Click a failure or denial indicator beside an activity group summary, or use “Next issue” to step through issues. In the inspector’s “Evidence” tab, check the source and raw record, then click “Set as baseline”.
2. Turn off “Issues only”, press `Ctrl+F`, and enter `status:success command:ctest`. Press `Enter` for the next match or `Shift+Enter` for the previous one. Check the command and arguments, then select the corresponding rerun.
3. “Details” shows the comparison automatically. In “Evidence”, click “Compare” to review differences in duration, attributes, and output. Use the back button to return to “Evidence” and continue checking the source.
4. Clear the filter and switch to “Files”. Select the relevant path and version, then inspect “Diff”, “Before”, and “After”. If the content is redacted or a full version is unavailable, check the edit description and file evidence.

The file list distinguishes request targets from confirmed effects. Search for `effect:read file:TAAHistory.hlsli` and open “Files” to check the returned range. Click the effect to see the record that confirms the read. Baselines and snapshots have separate entries, so a file may have more versions than edits.

The following filters apply to the separate [SDK tutorial](architecture/plugin-development.md#第一次调试), “Fix the picking offset at negative coordinates” (修复负坐标下的拾取偏移). Run `pnpm dev plugin dev ./examples/my-agent` from the source repository to open it. Each grid cell is 32 pixels wide. A point at x = −33 incorrectly selects column −1. Check how the rounding method changed between the two test runs.

Activity filters support multiple conditions. Separate them with spaces to require all of them. Enclose phrases containing spaces in double quotes.

| Goal | Example filter |
| --- | --- |
| Find failed attempts that ran for more than two seconds | `executionStatus:failed executionDuration:>2s` |
| Show only the successful grid test run | `executionStatus:success command:vitest` |
| Find tool calls by the review subagent | `agent:review type:tool` |
| Find edits to the grid picking logic | `effect:modify file:src/grid.ts` |
| Locate the failed attempt in the second batch | `demo.log:2 executionStatus:failed` |

This sample records execution times and lacks separate request and receipt timestamps. Use `executionDuration:` for the duration of one attempt, `duration:` for the time between a request and its unique terminal response, and `reportedDuration:` for a value supplied by the source. Choose “Find localized summaries” in “Scope and grouping” to search generated text. This search updates when you change languages.

When you see “Source changed”, the page still shows the original snapshot. Click “Reload” to see the latest records.

When the workbench recognizes a password, key, authentication token or cookie, it replaces only the value with `〔内容已遮盖〕`. For example, `run --password 〔内容已遮盖〕 --port 8080` keeps the command, flags and port visible. You can still read ordinary environment variables, file paths, attachment details and logged instructions in the text or evidence. Search and copy use the redacted text.

In local mode, you can open a text source file in VS Code if it hasn’t changed since the workbench read it. Personal server mode disables this option. **Original files and images remain unchanged, and displayed text may still contain unrecognized credentials or private code.** Check the contents before copying or sharing them.

## Analyze a time range

[Open the full demo](https://georgehuan1994.github.io/Agent-Insights/demo/) and find the purple `Explore` bar in the TAA session. Click one of the short bars inside it to inspect a call made by the subagent. Check the file and command tracks to see when the main assistant runs `CaptureProbe` and reads the frame capture.

A request bar extends from submission to the unique terminal response on the same channel. Click the dot at its end to inspect the response. Execution attempts use their own start and end times. A single known timestamp appears as a point. Intermediate responses and host observations also have their own markers. Choose from the list when several markers overlap.

The compact timeline groups overlapping subagents. Choose “Enlarge timeline panel” to give each one a separate row. “Restore timeline panel” returns to the previous height. Both actions keep your selection, bookmarks and visible time range.

The token track defaults to **Input tokens**. Click the track name to switch to **Output tokens**. Each metric has its own scale. Hover over a column for exact counts, including any recorded cache reads and writes for a single input sample. Switching metrics keeps your zoom, selected range, bookmarks, and current selection.

If the session only has output counts, the track starts on output. Zero is a valid input count. Zooming into a range with no input samples keeps the selected metric. Without individual input or output counts, the timeline can still show recorded totals, context usage, and compactions.

When you zoom out, each stacked column totals the recorded increments over one interval. Green shows the main assistant’s contribution and purple shows the subagents’ share. Click a stack to inspect individual contributions and their sources.

**Total usage** is hidden by default. Select **Total usage** in **Manage tracks** to see the token count from the start of the session through the cursor position. The workbench remembers your choice. Hover for input, output, cache, and participant details. Switching the column metric keeps the total unchanged. Filtering by participant updates both columns and totals. If a request already includes subagents and the source provides no breakdown, the workbench indicates that individual counts are unavailable.

**Context usage** starts with the main assistant. Switch to a subagent or compare two contexts in separate rows without changing the total usage filter. Solid lines show measurements. Dashed lines and “≈” mark estimates. The line breaks at each compaction. When space allows, labels show the first and last readings of each segment. For some Codex and Claude Code requests, the input count provides an estimate of context usage. Hover to check individual readings, their source, and any recorded context limit.

**Inspect a compaction.** In the Renderer project, open the Codex session “消除阴影级联切换亮边”. Select the compaction between 49 and 55 seconds or find it in Events. The inspector opens the summary by default. Expand “Messages kept after compaction” and follow the link to the original request about shadow map resolution. A compaction can add to total usage while reducing the size of the context.

A pale orange band marks a recorded interval. A vertical dashed line marks its start. Orange dashes connect comparable measurements before and after the same compaction. There are no intermediate samples. When only a completion time or checkpoint is known, a short diagonal shows the change. Its width carries no timing information. For records with only a duration, use the sequence view or the event list. Without comparable measurements the timeline omits the connector and the inspector omits the reduction. The inspector also indicates missing, redacted or encrypted summaries and partially retained messages.

Hold `Shift` and drag on the timeline to select a range. The range includes its start and excludes its end. A response outside the range can still confirm a request inside it and appears as context. In “Statistics”, expand “Request success rate” to inspect the numerator, denominator and exclusions. Click a member to open the request. If no independent execution evidence is available, the number of executions is unknown.

For each clock, work time adds up the portions of executions inside the range. Busy time counts overlaps once. Record spans also include nested activities and host observations. If timestamps are missing, use the sequence axis to locate events by number.

In both views, scroll to move up and down through tracks. To pan horizontally, hold `Shift` while scrolling, swipe sideways on a trackpad, drag the canvas horizontally, or drag the slider at the bottom. Hold `Ctrl` and scroll to zoom around the pointer.

All four views share the activity filter, the “Issues only” toggle, and the selected range. “Reset view” changes only the viewport. If a rerun falls outside the selection, click “Clear selection” to include results outside that range while keeping the other filters.

## Check the context available to Codex

Expand the activity group before the user’s question. Use the original protocol names and previews to find the model’s base instructions, developer instructions, permission rules, or project conventions. In “Details”, you can read and copy the text preserved in the log.

- `additional_tools` lists tool names and known purposes by namespace. The declaration count covers top-level entries. Look in “Events” to find actual calls.
- `world_state` shows the state before and after an update within the same thread. Check which command sessions appeared or disappeared, whether they were running, and whether they were busy. If the log lacks a complete snapshot, the previous value appears as unknown.

## Navigation and layout

| Shortcut | Action |
| --- | --- |
| `Ctrl+P` | Open the session list and focus the search box |
| `Ctrl+K` | Open the command palette to search commands, sessions, activities, or files |
| `Ctrl+F` | Filter activities in Session Analysis or search settings in Settings |
| `Enter`, `Shift+Enter` | Jump to the next or previous match in the activity filter box |
| `Alt+1` through `Alt+4` | Switch to Conversation, Events, Files, or Statistics, respectively |
| `↑`, `↓`, `Home`, `End` | Move through a list one item at a time or jump to the first or last item |
| `←`, `→` | Collapse or expand activity groups and nested events |
| `Enter` | Open the inspector for the selected message or event |
| `Esc` | Restore the query from before the activity filter gained focus, close the current drawer, or exit maximized view |

On macOS, you can also use `⌘+P`, `⌘+K`, and `⌘+F` for the first three actions.

Click “Sessions” or “Plugins” on the left to switch panels. Click the active icon again to collapse the panel. Returning to the session list restores your search, filters, grouping, and scroll position.

On desktop, the sessions sidebar, central analysis area, and inspector take up about 18%, 51%, and 31% of the workspace width by default. The timeline takes up 34% of the central area’s height. Drag a divider to resize a panel. The workbench remembers the new size. Double-click a divider to restore the default proportions. At window widths of 946 pixels or less, the sidebar and inspector open as drawers.

## Quick settings and the Settings tab

Click the gear in the lower left to switch themes, choose a [display language](localization.md), or reset the layout. “Reset layout” restores the default panel sizes and visibility while keeping your theme.

Choose “Open Settings…” to open a separate Settings tab. You can do this before selecting a session. Click “Session Analysis” to continue reading. When you return to “Settings”, the workbench restores your search and scroll position. Click the close button on the tab to close Settings.

Type “theme” or “update” in the search box at the top to find settings by category, name, or description. Clear the search to jump to a category or scroll through all groups. On narrow screens, the categories appear below the search box.

Your browser stores your theme, language, and layout. Outside the demo, the workspace also has an “Updates” group. The workbench and CLI share the same [automatic update policy](deployment.md) for each instance. Open “Plugins → Manage plugins & updates” to install, authorize, or remove plugins and to check for updates manually.
