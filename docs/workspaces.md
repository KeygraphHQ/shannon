# Workspaces and Resuming

Shannon uses workspaces to store scan state, logs, and deliverables. Workspaces allow interrupted or failed runs to resume without re-running completed agents.

## How Workspaces Work

- Every run creates a workspace.
- Auto-named workspaces use the target hostname and a session ID, such as `example-com_shannon-1771007534808`.
- `npx` mode stores workspaces in `~/.shannon/workspaces/`.
- Source-build mode stores workspaces in `./workspaces/`.
- Use `-w <name>` to give a run a custom name.
- To resume a run, pass the same workspace name with `-w`.
- Each agent's progress is checkpointed so resumed runs can skip completed work.
- Resuming a `partial` white-box scan retries only the agents that failed. Shannon then writes the report again so it includes the retried results, so finding numbers and wording can differ from the previous report.
- The final report is surfaced at the workspace root as `Security-Assessment-Report.pdf` and `Security-Assessment-Report.md`. Run internals — deliverables, logs, and session state — live under a hidden `.shannon/` directory.

> [!NOTE]
> The URL must match the original workspace URL when resuming. Shannon rejects mismatched URLs to prevent cross-target contamination.

## Examples

Start with a named workspace:

```bash
npx @keygraph/shannon start -u https://example.com -r /path/to/repo -w my-audit
```

Resume the same workspace:

```bash
npx @keygraph/shannon start -u https://example.com -r /path/to/repo -w my-audit
```

Resume an auto-named workspace:

```bash
npx @keygraph/shannon start -u https://example.com -r /path/to/repo -w example-com_shannon-1771007534808
```

List running and completed scans:

```bash
npx @keygraph/shannon scans
```

Source-build equivalents:

```bash
./shannon start -u https://example.com -r /path/to/repo -w my-audit
./shannon start -u https://example.com -r /path/to/repo -w example-com_shannon-1771007534808
./shannon scans
```

## Black-Box Workspaces

[Black-box scans](scan-modes.md#black-box-scans) use workspaces the same way. Resume one with the same `-w`, the same URL, and `--blackbox`:

```bash
npx @keygraph/shannon start -u https://example.com --blackbox -w my-dast
```

- A workspace belongs to the mode that created it. A white-box workspace can't be resumed with `--blackbox`, and a black-box workspace can't be resumed without it.
- A resumed black-box scan with iterations left runs preflight, cyber access verification, browser preflight, and the login again, reuses its reconnaissance results, and continues the strategy loop with the iterations it has left. A scan that has used all 40 iterations goes straight to reporting.
- A completed black-box scan can't be resumed. Start a new scan with a different `-w` name.
