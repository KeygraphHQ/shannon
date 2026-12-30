# Coverage and Roadmap

Shannon focuses on exploitable findings that can be validated against a running application.

## White-Box Coverage

[White-box scans](scan-modes.md#white-box-scans) read the source code and test the running application for:

- Broken Authentication
- Broken Authorization
- Injection
- Cross-Site Scripting
- Server-Side Request Forgery

## Black-Box Coverage

[Black-box scans](scan-modes.md#black-box-scans) test the running application without its source code. They cover:

- Broken access control, including IDOR, privilege escalation, SSRF, CSRF, and token manipulation
- Injection, including cross-site scripting
- Authentication failures
- Known vulnerabilities in the technologies the scan fingerprints

## Reporting Philosophy

Shannon follows a proof-by-exploitation model. Findings that cannot be demonstrated with a working proof of concept are not included in the final report.

This reduces speculative noise, but it also means Shannon does not aim to report every possible security issue in a repository. In particular, many dependency, policy, configuration, and broad static-analysis findings are outside the core Shannon workflow.

## Roadmap Direction

Planned coverage areas should continue to live in the repository's canonical roadmap document if one exists. The README should link to that document rather than carrying detailed roadmap history inline.

For organizations that need broader static and organizational coverage now, see [Keygraph Pro and Enterprise](keygraph-platform.md).
