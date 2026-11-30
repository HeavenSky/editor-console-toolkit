# Find and stop processes on your ports

**English** · [简体中文](../zh/docs/ports.md)

Use Port Toolkit to find the process that holds a local port in a local desktop window of VS Code 1.101 or newer. Termination controls appear only when the native process handle is available.

## Open the view

Click the Port Toolkit icon in the Activity Bar. The view shows one row per listening process and groups its port numbers on that row. The example below shows a window with termination controls available.

```text
PORT TOOLKIT                            👁  ⊞  ⊟  ⟳  🗑
  🔍 Search                for example 3000, node, ~/repo
  ☑ node                5173, 24678  ·  this workspace
      PID: 41802  ·  PPID: 41799  ·  sky
      Uptime: 12:33
      Working directory: ~/repo/web/apps/site
      Listening on: TCP 0.0.0.0:5173  ·  TCP 127.0.0.1:24678
      Command: node vite --host --port 5173
  ☑ node                3000  ·  this workspace
  ☐ java                8080
  🔒 Code Helper         6001  ·  the editor itself
```

The title bar lets you show or hide system processes, expand or collapse all rows, and refresh the list. When termination is available, it also shows Kill Checked Processes (trash icon). Port Toolkit commands have no default shortcuts.

## Tell processes apart

The `this workspace` marker means the process was started from inside one of your open workspace folders; when several `node` processes are listening, it tells you which one is yours. Expand or hover a row for the rest:

| Field             | Meaning                                                          |
| ----------------- | ---------------------------------------------------------------- |
| PID, PPID         | process and parent process IDs                                   |
| User              | the process owner                                                |
| Uptime            | how long it has been running                                     |
| Working directory | where it was started, shortened to `~` under your home directory |
| Listening on      | every endpoint, with protocol and bind address                   |
| Command           | the full command line, never truncated                           |

## Search the list

Click the search row at the top and type; the list narrows after a short pause. The term matches process name, command line, PID, working directory and any port number, so `5173`, `vite` and `~/repo/web` all work.

- Enter keeps the filter; Esc restores the filter you had before opening the box.
- While a filter is active, the search row shows the term and a match count, with a clear button next to it.

```text
PORT TOOLKIT                            👁  ⊞  ⊟  ⟳  🗑
  🔍 Search: 3000                       2 of 7 shown  ✕
  ☑ node                3000  ·  this workspace
  ☐ java                30001
```

A filter does not clear your ticks: a process ticked before you filtered stays ticked while hidden and will be terminated with the rest. The confirmation dialog always lists every process about to go down.

## Terminate processes

1. Tick the rows you want to stop. Refreshes keep the ticks while the process and selected bindings stay the same.
2. Run Kill Checked Processes from the title bar. A modal dialog lists exactly what will be terminated.
3. Confirm. A summary reports how many processes went down and which were skipped.

To stop a single process, use the ✕ that appears when you hover its row.

Linux sends `SIGTERM` through a pidfd. If the process survives `editorConsoleToolkit.ports.killTimeout`, the extension rechecks the target before sending `SIGKILL` through the same descriptor. Windows stops the process immediately through its handle.

- After opening the handle, the extension checks the creation marker, command line and selected listening addresses. It skips the signal if any of them changed and reports a failure if the checks are unavailable.
- The handle targets the selected process. Its children, the editor's own processes and processes owned by other users are outside the operation.

## Tune refresh and filtering

The view rescans only while it is visible: switch to another Activity Bar icon and the timer stops. A failed scan shows one error row in the view instead of a notification on every cycle.

All Port Toolkit settings use the `editorConsoleToolkit.ports.*` ids. Each one's meaning, accepted range and default are shown in the Settings UI (search for "Port Toolkit") and on the marketplace page's Feature Contributions tab — those are generated from the extension manifest, so they stay correct without this page repeating them.

A process counts as a system process when it was started from a system directory, or when every port it listens on is at or below `systemPortMax`. One port above the threshold keeps it visible, so a system process squatting on `8080` is never hidden silently.

## Check platform support

macOS lists ports through `lsof`. Linux lists them through `ss` or `netstat`, and Windows uses PowerShell. Linux termination requires a kernel with pidfd support and `/usr/bin/python3` with both pidfd APIs (Python 3.9 or later). Windows termination requires Windows PowerShell and access to the Win32 process APIs. macOS and environments without the required native support offer a read-only list.

When the system will not say who owns a socket (on Linux this happens without root), the row is still listed with its port and the owner marked unknown, so you at least learn that the port is taken.
