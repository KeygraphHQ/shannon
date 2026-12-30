# Scan Modes: White Box and Black Box

Shannon pentests a running web application in one of two modes:

- **White box** (the default) reads the application's source code, then attacks the running application to prove what is exploitable. Pass the repository with `-r`.
- **Black box** (`--blackbox`) tests the running application, the way an external attacker would, with no source code.

Both modes use the same CLI, credentials, configuration file, workspaces, and safety rules, and both report a vulnerability only when Shannon demonstrates it.

## White Box or Black Box?

| | White box | Black box |
| --- | --- | --- |
| Start with | `-r <repo>` | `--blackbox` |
| Needs source code | Yes | No |
| How it finds vulnerabilities | Reads the code, then attacks the running app | Explores the running app, then forms and tests hypotheses against it |
| Findings | Proven by exploitation, with code locations | Proven by exploitation, with HTTP-level evidence |
| Reports | PDF, Markdown, and SARIF | PDF and Markdown |
| Agentic static analysis | Optional (`agentic_sast`) | Not applicable |
| Your OpenAPI spec (`openapi`) | Not used | Used |
| Typical duration | About 1 to 1.5 hours | Up to 40 strategy iterations; several hours on a large app |

**Use white box** when you have the source code. Reading the code lets Shannon find attack paths it would not see from outside, trace each finding to the code, and produce SARIF for code scanning.

**Use black box** when you don't have the source code, or when you want to see what an outside attacker can reach.

## White-Box Scans

### Run a White-Box Scan

```bash
npx @keygraph/shannon@latest start -u https://your-app.com -r /path/to/your-repo
```

With a configuration file and a named workspace:

```bash
npx @keygraph/shannon@latest start -u https://your-app.com -r /path/to/your-repo -c ./my-app-config.yaml -w q1-audit
```

Source-build equivalents:

```bash
./shannon start -u https://your-app.com -r /path/to/your-repo
./shannon start -u https://your-app.com -r /path/to/your-repo -c ./my-app-config.yaml -w q1-audit
```

The repository is mounted read-only inside the worker container. A local application must be passed as `http://host.docker.internal:<port>`; see [Platforms and networking](platforms.md).

### How a White-Box Scan Works

1. **Preflight** checks the repository path, the configuration file and its `code_path` rules, the model credential (with one real request), and that the target answers.
2. **Cyber access verification** confirms your model provider will serve security workloads. See [AI providers](ai-providers.md#cyber-safeguards-do-this-before-your-first-scan).
3. **Browser preflight** loads the target page, and the login page when one is configured, in the agents' browser.
4. **Authentication**, when configured, performs one real login and saves the session for the agents to reuse.
5. **Agentic static analysis**, when `agentic_sast` is enabled, reads the repository for vulnerabilities alongside the pentest.
6. **Pre-recon** reads the source code to map the architecture, entry points, authentication, and dangerous sinks.
7. **Recon** maps the live attack surface and ties what the running application does back to the code.
8. **Vulnerability analysis** runs one agent per class in parallel: injection, cross-site scripting, authentication, authorization, and SSRF.
9. **Finding reconciliation** merges each class's candidates with any agentic static analysis findings, removes duplicates, and groups them into exploitation tasks.
10. **Exploitation** attempts a real proof of concept for each task against the running application. Candidates Shannon can't demonstrate are discarded.
11. **Reporting** writes the PDF, Markdown, and SARIF reports from the demonstrated findings.

While the pentest runs, Shannon checks that the target is still answering. If it stops responding, the scan stops instead of reporting the outage as findings.

With `exploit: "false"`, Shannon skips exploitation and reports the analysis findings instead, each with a confidence rating. See [Configuration](configuration.md#report-options).

The five classes run as parallel lanes. On a slow or rate-limited model endpoint, `SHANNON_MAX_CONCURRENCY` and `SHANNON_AGENT_TIMEOUT_HOURS` tune them; see [Slow model endpoints](ai-providers.md#slow-model-endpoints).

### What White-Box Scans Test

- Injection
- Cross-site scripting
- Broken authentication
- Broken authorization
- Server-side request forgery

When agentic static analysis is enabled, findings outside these five classes are tested in a separate exploitation lane.

### White-Box Settings

White-box scans use every configuration setting except `openapi`. See [Configuration](configuration.md) and its [settings table](configuration.md#white-box-and-black-box-settings).

### White-Box Output

```text
workspaces/{hostname}_{sessionId}/
|-- Security-Assessment-Report.pdf   # the final report (PDF)
|-- Security-Assessment-Report.md    # the final report (Markdown)
|-- report.sarif                     # SARIF 2.1.0, on exploit runs
`-- .shannon/                        # internals
    |-- deliverables/                # report source, per-phase analysis, queues
    |-- reconciliation/              # finding reconciliation artifacts
    |-- agents/                      # per-agent logs, one file per agent
    |-- scratchpad/                  # screenshots, scripts
    |-- session.json                 # resume state
    `-- workflow.log                 # the scan log
```

`-o <path>` also copies the reports to another folder. See [SARIF output](configuration.md#sarif-output).

### Resuming a White-Box Scan

Pass the same `-w`, URL, and `-r` to resume:

```bash
npx @keygraph/shannon@latest start -u https://your-app.com -r /path/to/your-repo -w q1-audit
```

Completed agents are skipped. Resuming a `partial` scan retries only the agents that failed and writes the report again, so finding numbers and wording can change. See [Workspaces and resuming](workspaces.md).

### White-Box Limitations

- It needs the application's source code.
- Don't point it at an untrusted repository: content in the code can try to steer the agents.
- A full run takes roughly 1 to 1.5 hours.

## Black-Box Scans

### Run a Black-Box Scan

```bash
npx @keygraph/shannon@latest start -u https://your-app.com --blackbox
```

With a configuration file and a named workspace:

```bash
npx @keygraph/shannon@latest start -u https://your-app.com --blackbox -c ./my-app-config.yaml -w q1-dast
```

Source-build equivalents:

```bash
./shannon start -u https://your-app.com --blackbox
./shannon start -u https://your-app.com --blackbox -c ./my-app-config.yaml -w q1-dast
```

A local application must be passed as `http://host.docker.internal:<port>`; see [Platforms and networking](platforms.md).

If you pass `-r` with `--blackbox`, Shannon ignores it and says so. The same applies to the white-box-only settings `SHANNON_MAX_CONCURRENCY` and `SHANNON_AGENT_TIMEOUT_HOURS`.

### How a Black-Box Scan Works

1. **Preflight** checks the model credential with one real request, and checks that the target answers. A bad key or an unreachable target fails here, before any agent runs.
2. **Cyber access verification** confirms your model provider will serve security workloads, as in a white-box scan.
3. **Browser preflight** loads the target page in the agents' browser.
4. **Authentication**, when configured, performs one real login using your `login_flow` steps.
5. **Reconnaissance** maps the application. A recon agent sends browser agents to explore the application one area at a time, while a proxy records every request and response, and WhatWeb fingerprints the technology stack. Shannon turns the recorded traffic into an OpenAPI description of the endpoints it saw, and merges it with your own spec if you supplied one.
6. **The strategy loop** forms hypotheses about likely vulnerabilities and works through them. Each iteration either sends a verification agent to try to exploit one hypothesis, or an explore agent to gather more information. The loop runs for up to 40 iterations, or until the strategy agent concludes there is nothing left worth testing.
7. **Reporting** writes the PDF and Markdown reports from the exploits that were confirmed.

While reconnaissance and the strategy loop run, Shannon checks that the target is still answering. If it stops responding, the scan stops instead of reporting the outage as findings.

### What Black-Box Scans Test

Black-box scans work through the OWASP Top 10 2025 categories that can be proven without source code, including:

- **Broken access control**: IDOR, privilege escalation, forced browsing, path traversal, SSRF, CSRF, CORS misconfiguration, open redirects, sensitive data exposure, and JWT or token manipulation.
- **Injection**: SQL, NoSQL, OS command, template, and other injection types, and reflected, stored, and DOM-based cross-site scripting.
- **Authentication failures**: brute-force and rate-limit gaps, default credentials, account enumeration, session handling, password recovery, authentication bypass, OAuth and SSO weaknesses, and MFA bypass.
- **Known vulnerabilities** in the technologies the fingerprint identifies.

### Black-Box Settings

Black-box scans use these settings:

- `description` and `context`, to understand the application
- `authentication`, which must include `login_flow` steps (see below)
- `rules.avoid` and `rules.focus`, except `code_path` rules
- `rules_of_engagement`
- `report.min_severity`, `report.min_confidence`, and `report.guidance`
- `openapi`, an OpenAPI spec for the target

Settings that only white-box scans use are ignored, and Shannon names them in a warning when the scan starts: `agentic_sast`, `exploit`, `report.sarif`, and `code_path` rules.

#### Login Flow Is Required for Authenticated Scans

A black-box scan logs in by following your `login_flow` steps, so any `authentication` block must include them. Shannon refuses to start a black-box scan whose `authentication` block has no `login_flow`. `login_type` and `login_url` are still required by the configuration format, but black-box scans don't use them. See [Writing login flow](configuration.md#writing-login-flow).

#### Supplying an OpenAPI Spec

If you have an OpenAPI description of the target's API, pass it with `openapi`. The path is relative to the configuration file, and the spec must be YAML (`.yaml` or `.yml`):

```yaml
openapi: ./openapi.yaml
```

Shannon checks the file before the scan starts: it must exist, parse as YAML, and contain a `paths` key. During reconnaissance Shannon merges it with the endpoints it observed. Endpoints that appear only in your spec are marked as unverified, so the agents know they were not seen in traffic.

#### Report Filters

`min_severity`, `min_confidence`, and `guidance` work as described in [Report options](configuration.md#report-options). Unlike white-box exploit runs, black-box scans apply `min_confidence` too.

### Black-Box Output

```text
workspaces/{hostname}_{sessionId}/
|-- Security-Assessment-Report.pdf   # the final report (PDF)
|-- Security-Assessment-Report.md    # the final report (Markdown)
`-- .shannon/                        # internals
    |-- workflow.log                 # the scan log
    |-- agent.log                    # agent activity, including each browser agent's steps
    |-- session.json                 # scan state
    |-- recon-output.json            # reconnaissance results
    |-- openapi.yaml                 # endpoints observed during recon, merged with your spec
    |-- output.har                   # the HTTP traffic recorded during recon
    |-- whatweb.txt                  # technology fingerprint
    |-- memory.md                    # what the strategy loop has tested so far
    `-- confirmed_exploits.json      # the structured findings behind the report
```

Black-box scans do not produce SARIF. `-o <path>` also copies the reports to another folder.

> [!WARNING]
> `output.har` holds the raw HTTP traffic recorded during reconnaissance, including any session cookies and tokens for your test accounts. Shannon redacts common credential patterns in `agent.log`, but not in `output.har` or the other workspace files. Treat the whole workspace as sensitive.

### Resuming a Black-Box Scan

Pass the same `-w` and URL with `--blackbox` to resume:

```bash
npx @keygraph/shannon@latest start -u https://your-app.com --blackbox -w q1-dast
```

A resumed scan that still has iterations left:

- runs preflight, cyber access verification, browser preflight, and the login again, because the environment may have changed;
- reuses the reconnaissance results when they are already in the workspace; and
- continues the strategy loop with the iterations it has left. The 40-iteration budget covers the whole scan, not each resume.

A scan that has used all 40 iterations, for example one that failed during reporting, runs preflight and goes straight to reporting.

A completed black-box scan can't be resumed. Start a new scan with a different `-w` name.

### Black-Box Limitations

- Findings carry HTTP-level evidence but no source code locations.
- Agents stay on the target's origin: the same scheme, hostname, and port, plus another port on the same host when the application itself uses it. When authentication is configured, they may also use the login provider the login flow requires.
- Black-box scans work through up to 40 iterations, so a large application can take several hours, and model costs grow with the number of iterations.
- Content in the target's pages and responses can try to steer the agents, as repository content can in a white-box scan.

## Shared by Both Modes

### Validate Before the Long Run

Two cheap checks catch most failures before a full scan. Each runs in a fresh workspace:

```bash
# Confirm the model, the credential, and cyber-safeguard approval.
npx @keygraph/shannon@latest start -u https://your-app.com -r /path/to/your-repo --validate-model
npx @keygraph/shannon@latest start -u https://your-app.com --blackbox --validate-model

# Perform one real login with the configured login flow, then stop.
npx @keygraph/shannon@latest start -u https://your-app.com -r /path/to/your-repo -c ./my-app-config.yaml --validate-auth
npx @keygraph/shannon@latest start -u https://your-app.com --blackbox -c ./my-app-config.yaml --validate-auth
```

`--validate-auth` needs an `authentication` block; a black-box one must include `login_flow` steps.

### Monitoring

`status`, `logs`, `scans`, and `stop` work the same way in both modes:

- `status` shows each mode's own stages. A white-box scan shows Preflight, Cyber access verification, Browser Preflight, Authentication, Pre-Recon, Recon, Vulnerability Analysis, Exploitation, and Reporting, plus Agentic SAST when enabled. A black-box scan shows Preflight, Cyber access, Browser preflight, Authentication, Recon, Strategy loop (with the current iteration, such as `iteration 7/40`), and Reporting.
- `logs` follows `.shannon/workflow.log` in both. A white-box scan also writes one log per agent under `.shannon/agents/`, which `logs --agent <name>` and `logs --list-agents` read. A black-box scan writes all agent activity to a single `.shannon/agent.log` instead.

See [Source build and CLI commands](development.md#common-commands).

### Workspaces

A workspace belongs to the mode that created it. A white-box workspace can't be resumed with `--blackbox`, and a black-box workspace can't be resumed without it. See [Workspaces and resuming](workspaces.md).

### Safety

The same rules apply to both modes: test only systems you own or are authorized to test, and never production. See [Safety and limitations](safety.md).
