# Changelog

All notable changes to CyberSlots are documented in this file.
Full commit logs and downloadable installers are published on [GitHub Releases](https://github.com/seeyaSisyphus/cyberslots/releases).

## [1.3.1] - 2026-12-22

### New in this release

- **Custom prompt library on desktop & mobile** — store reusable prompts locally (`userData/prompts.json`) with safe import validation and `.bak` backups before overwrites; manage them under **Settings → Tools → Prompts** (desktop) or the `+` menu drawer (mobile), defaulting to the desktop `+` menu so the composer bar stays clean.
- **Tri-state provider labels & opt-in endpoint hosts** — upgrade the provider prefix option to a three-state dropdown (multiple providers only, always, or never) and add a default-off **Show custom endpoint host** toggle using origin-only sanitization that excludes official domains.
- **Inline session deletion** — add **Delete chat** below **Archive chat** in desktop sidebar context menus and session header `⋯` menus with red two-step confirmation, worktree safety guards, and clear disabled reasons.
- **Faster startup & "Checking…" engine states** — move engine discovery to async fast/full snapshot tiers with display-name caching and per-engine catalog loading, showing neutral **Checking…** states instead of premature warnings while probes run.
- **Lower memory usage & smoother streaming** — adopt streaming atomic message-store writes, async non-resident cold reads, async remote/attachment loading, cached git status with background diff-history backfill, zero-copy SSE/MCP framing, broader memory-pressure cleanup, and incremental message-list rendering.
- **Shadow git storage cleanup controls** — add per-repo usage breakdown and archived snapshot cleanup in Settings → Storage alongside a tighter 1 GiB default cap and tiered archive retention.

### Bug fixes

- **Windows Antigravity (`agy`) detection & `%VAR%` path expansion** — detect official installs under `%LOCALAPPDATA%\agy\bin` and `%USERPROFILE%\.gemini\bin`, expand literal `%VAR%` entries in `PATH` and explicit CLI paths on Windows (skipping empty or undefined duplicate keys and stripping outer quotes), and update path placeholder hints by [@final00000000](https://github.com/final00000000) in [#38](https://github.com/seeyaSisyphus/cyberslots/pull/38) (closes #37).
- **Shadow git bloat & stalled GC** — fix stalled 7-day GC throttling with free-space prechecks, instant `tmp_pack` cleanup, 24-hour backoff, dead-worktree cleanup, and a 10 MiB snapshot cap that avoids fake deletions on oversized tracked files.
- **Global confirmation layering & `Esc` routing** — unify blocking confirmation dialogs on a top tier above open dialogs, fix `Esc` closing order for nested overlays, and keep safe focus across replacements.
- **Prompt popover focus & form polish** — stop the prompt picker from stealing composer focus on close, simplify the editor form and empty state, and fix discard-confirmation stacking.
- **Mission Control & unread flicker** — align zoomed radii and inline card top rails with chat cards, prevent top-bar counts jumping ahead before cards settle, stop manual stops from triggering unread dots, and remove first-frame arrival flicker.
- **Codex switching & fallback notices** — silence routine fallback metadata notices for third-party provider models (debug logs only) and allow warmed-up empty sessions to switch Codex providers without rebuild prompts.
- **Session prompt acks & sidebar alignment** — fix `session:prompt` dispatch ack edge cases, strip handover seeds from IPC session broadcasts, and align sidebar footer entries with the conversation tree text axis.

### Contributors

- [@final00000000](https://github.com/final00000000) — Windows Antigravity (`agy`) installation detection and `PATH` `%VAR%` expansion ([#38](https://github.com/seeyaSisyphus/cyberslots/pull/38)).

## [1.3.0] - 2026-12-21

### New in this release

- **Desktop voice input & hardened credential boundary** — dictate directly into the desktop composer with a live waveform overlay, cursor-aware insertion around mention pills, and trailing audio flush; long-lived speech keys stay strictly in the main process (only short-lived tokens or presigned URLs are issued, with redacted settings payloads).
- **Session-level MCP for OpenCode & DSH** — both OpenCode and DSH can now use built-in and external MCP tools with per-session scoping, tool-level approvals and disables, and live config syncing.
- **Per-session Codex providers & compact model labels** — pick a Codex provider per session without modifying `~/.codex/config.toml`; desktop and mobile model selectors show overflow-safe provider prefixes (toggleable per device), and Model Racing inherits the host session's provider.
- **Smarter engine-switch handover & native Pi support** — switching engines now compacts file-edit snapshots into unified diffs with transparent reporting, calibrates token estimates to prevent false "history too large" warnings, moves handover seeds out of the main session index to shrink storage, and adds native Pi handover.
- **Native Plan Mode for Oh My Pi & one-click implementation** — Oh My Pi (19.8.3+) gains native Plan Mode with full approval cards; "Implement this plan" now directly approves single-option plan reviews across Oh My Pi, Claude Code, and Kimi Code, with clearer tooltips when blocked.
- **Engine upgrades & certifications** — certified Antigravity 1.6.1, Claude Code 2.1.353, OpenCode 2.6.5, DSH 0.3.0-rc.4 (with thinking-level updates and timed interactive prompts), and Oh My Pi 19.8.6; Kimi Code 2.10.1 enters probation.
- **Unified overlay layering across desktop, pop-outs & mobile** — standardized z-index bands, portal priority inheritance, focus containment, and `Esc` closing order keep dialogs, menus, and toolbars reliably stacked.
- **Mission Control & About page polish** — subagent and workflow details from live cards now open in full window-level modals that preserve expansion state across views; cards adopt concentric rounded corners and equal-height grid rows; the About page consolidates update checks, status, and auto-check toggle into a single top bar.
- **Unread chats stay visible when groups auto-fold** — auto-collapsing session groups on desktop and mobile now keeps unread conversations pinned open alongside active ones.

### Bug fixes

- **DSH reconnect ordering & tail preservation** — fixed thinking and text interleaving after reconnects, stale baseline replays, and lost tail content when subagent streams close.
- **Built-in browser `fill` & `wait_for` fixes** — editable combobox inputs are no longer misclassified as custom dropdowns, and `wait_for` works reliably under strict CSP policies without requiring `unsafe-eval`.
- **Built-in browser memory exhaustion** — bounded network body capture and proactive pressure relief stop large responses from crashing the main process.
- **Mission Control scroll lock & draft loss** — fixed live cards getting stuck at the top without following new output, and kept unsent drafts intact when cards move between sections on completion.
- **Quick Zoom cross-session isolation** — switching sessions in Quick Zoom now resets view state so drafts and expanded sections never bleed into another conversation.
- **Engine-switch overflow dialog isolation** — oversized-context prompts stay scoped to the originating session and no longer appear in new or unrelated chats.
- **IME glitch after `@@` completion** — fixed the first typed character jumping to the end of the line after accepting an `@@` mention pill.
- **Sidebar & Codex switching polish** — aligned branch-tree engine icons with root row text, streamlined the cross-engine subagent picker popover, and switched Codex providers smoothly without blocking rebuild prompts.

## [1.2.1] - 2026-12-17

### New in this release

- **Pop-out debug and download panels** — the pop-out browser now gives Debug and Downloads independent headers, close buttons, and heights. Opening one shows only that panel, switching away from Debug keeps filters, drafts, and captures alive, and `Esc` closes the active panel.
- **Workspace polish** — file tab close buttons get a larger hit area while keeping the same visual slot and no hover jitter, and file tree expand/collapse is now instant without the jelly animation.
- **Mobile approval card layout** — approval actions now use a width-aware grid: long allow-always labels sit on their own top row with deny and allow-once side by side below, using rounded rectangles and a quieter secondary style.

### Bug fixes

- **Mission Control unread state** — opening a zoom view from an unread mission or overview card now marks the session read, and Quick Zoom counts as an active view so unread dots and counts no longer reappear while zoomed; interrupted state is preserved.
- **Cold-start external folder** — opening an external folder when the app is cold-starting now waits for the main window to finish loading, so it opens the new conversation page instead of being silently dropped (Windows right-click, Linux file manager, and macOS open-file).

## [1.2.0] - 2026-12-17

### New in this release

- **Built-in browser pop-out workbench** — popping a tab out now opens a full browser workbench with its own tab strip, address bar, bookmarks bar, password and permission prompts, download and diagnostics panels, and toast/confirm cards. Prompts and actions relay reliably between the main window and the pop-out, and overlays no longer leave the page blank.
- **Chrome-style bookmarks** — bookmarks support nested folders, a bookmarks bar with "Bookmarks bar" and "Other bookmarks" roots, drag reordering, an edit dialog, a two-pane manager (`Ctrl/Cmd+Shift+O`), and Chrome/HTML import and export. The pop-out window also shows the bookmarks bar (`Ctrl/Cmd+Shift+B`).
- **Docked password-save prompt** — the save-password card now docks above the page instead of covering it, with a short misclick guard and focus-aware `Esc` handling. When an overlay hides the web view, a dimmed freeze frame keeps the area from flashing white.
- **Browser navigation polish** — `F5`, `Ctrl+R`, and `Cmd+R` refresh across the main window, pop-out, and error pages; the refresh button plays a spin animation; the tab strip scrolls horizontally with the mouse wheel, the "+" button stays pinned at the end, and new tabs focus the address bar without popping suggestions until clicked.
- **Markdown code blocks upgraded** — syntax-aware highlighting with language aliases, refreshed styling, and improved readability on both desktop and mobile.
- **Subagent changes roll up to the main conversation** — file changes made by race roles, XAgent subagents, and native subagents (Claude, Codex, Antigravity, opencode) now merge into the host conversation's change bar and refresh live on desktop and mobile.
- **Read-only SideChat across all 8 engines** — side chat branches are now uniformly read-only, with write controls hidden on both desktop and mobile.
- **Model race upgrades** — audit issues are grouped with accurate counts (including `100+` overflow), the progress bar shows an "awaiting manual confirmation" state, and manual release gates stop the builder before release.
- **Workspace polish** — zoom state is isolated per session, file previews cache the first frame, HTML pages without scripts open straight in edit mode, and the file editor, tabs, tree, and dialogs received a cleaner divider and alignment pass.
- **Engine updates** — Claude Code 2.1.347, opencode 2.5.1, Antigravity 1.5.31, Oh My Pi 19.6.1, and DSH 0.3.0-rc.2 are certified. npm-based CLI upgrades now serialize per install prefix and can fall back to an offline snapshot.
- **Clearer errors and update notes** — pre-switch errors fold into a neutral expandable row, and the desktop update dialog shows release notes in your interface language.

### Bug fixes

- **Subagent zoom and Mission Control sizing** — the subagent zoom window has its rounded corners back, and Mission Control quick zoom now matches its width and height.
- **Antigravity quota and failover** — quota exhaustion is no longer misclassified, newer rolling-limit notices trigger account failover, and stale process frames no longer interrupt switching.
- **Codex handover restore** — fixed missing model provider metadata that could permanently downgrade restored sessions.
- **Mobile fixes** — the image lightbox no longer closes when the desktop replies to an image question, and jumping to an earlier question from unloaded history now loads the page with feedback instead of failing silently.
- **Sidebar and chat polish** — the hover-peek sidebar now collapses on session switch, blur, or pointer leave; the send button no longer flickers back between dispatch and turn start; the built-in browser rail icon stays highlighted when not focused.
- **Engine stability** — Kimi read-only side chat no longer misjudges delayed mode echoes, DSH no longer restarts from startup key jitter, and Oh My Pi auto-compaction now shows before/after context levels with proper skipped fallback.

## [1.1.3] - 2026-12-15

### New in this release

- **Engine upgrades & certification** — Kimi Code 2.10.0, Oh My Pi 19.6.0, Pi 1.10.0, DSH 0.3.0-rc.1, Codex 0.177.4, and Antigravity 1.5.30 are certified. Antigravity adds in-flight usage and native PDF documents, DSH adds built-in chat and background workflows that survive across turns, and Oh My Pi supports explicit approval flags.
- **Workspace panels remember everything** — right-dock panels are now kept alive in memory, so switching sessions or collapsing the dock no longer loses scroll position, drafts, or selections. The workspace file viewer adds multi-tab editing and `Ctrl+B` collapse, with zero disk writes.
- **Built-in browser pop-out fixed** — popping a tab out or docking it back no longer leaves the page black, tab switches in the same window no longer rebuild the view, and all tabs return to their original positions when re-docked.
- **Subagent browser & computer actions on the host** — XAgent subagent browser and computer-use actions are rolled up into the host session's activity view, with the live view following the active subagent and cleaning up when it exits.
- **Side chat navigation** — branch panels on desktop and mobile now include a pinned question capsule and a jump-to-latest button.
- **macOS packaging** — ad-hoc releases now re-sign inside-out and ship properly bundled platform sidecars.

### Bug fixes

- **Stale context after compaction** — context usage from before a compaction is now cleared on both desktop and mobile.
- **Oh My Pi progress frames** — oversized tool-progress frames no longer stall the stream; envelope diagnostics and wire capture are bounded.

[1.3.1]: https://github.com/seeyaSisyphus/cyberslots/compare/v1.3.0...v1.3.1
[1.3.0]: https://github.com/seeyaSisyphus/cyberslots/compare/v1.2.1...v1.3.0
[1.2.1]: https://github.com/seeyaSisyphus/cyberslots/compare/v1.2.0...v1.2.1
[1.2.0]: https://github.com/seeyaSisyphus/cyberslots/compare/v1.1.3...v1.2.0
[1.1.3]: https://github.com/seeyaSisyphus/cyberslots/compare/v1.1.2...v1.1.3
