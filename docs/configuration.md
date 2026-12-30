# Configuration

Shannon can run without a configuration file, but configuration enables authenticated testing, scope guidance, rules of engagement, and report filtering.

One configuration file serves both white-box scans and [black-box scans](scan-modes.md#black-box-scans). Each scan reads the settings it uses and ignores the rest; see [White-Box and Black-Box Settings](#white-box-and-black-box-settings).

## Credential Precedence

Source-build mode resolves credentials from:

1. Environment variables, such as `export ANTHROPIC_API_KEY=...`
2. `./.env`

`npx` mode resolves credentials from:

1. Environment variables
2. `~/.shannon/config.toml`, created by `npx @keygraph/shannon setup`

Environment variables always win, so you can override saved config for a single session without editing files.

## Create a Configuration File

Copy and modify the example configuration:

```bash
cp configs/example-config.yaml ./my-app-config.yaml
```

Run with:

```bash
npx @keygraph/shannon start -u https://example.com -r /path/to/repo -c ./my-app-config.yaml
```

Source-build equivalent:

```bash
./shannon start -u https://example.com -r /path/to/repo -c ./my-app-config.yaml
```

## Basic Configuration Structure

```yaml
# Describe your target environment.
description: "Next.js e-commerce app on PostgreSQL. Local dev environment; .env files contain local-only credentials."

# Specific background notes, each a one-line summary plus details (optional).
# context:
#   - summary: "Payments run in Stripe test mode"
#     details: "Checkout uses Stripe test keys, so card 4242 4242 4242 4242 works."

# Every white-box scan runs all five vulnerability classes.

# Agentic static analysis. `enabled` is its only setting. White-box only.
# agentic_sast:
#   enabled: "true"

# Skip the exploitation phase. White-box only.
# exploit: "false"

# OpenAPI spec for the target, relative to this file. Black-box only.
# openapi: ./openapi.yaml

# Free-form rules of engagement.
# rules_of_engagement: |
#   - No password brute-force; cap login attempts at 5 per account.
#   - Throttle to under 5 requests per second per endpoint; back off 60s on any 429.
#   - Use placeholders like [order_id] in deliverables; no real data values.

authentication:
  login_type: form
  login_url: "https://your-app.com/login"
  credentials:
    username: "test@example.com"
    role: "admin"  # optional: the account's role in the app
    password: "yourpassword"
    totp_secret: "LB2E2RX7XFHSTGCK"

    # Optional mailbox credentials for magic-link or email-OTP flows.
    # email_login:
    #   address: "inbox@example.com"
    #   password: "mailbox-password"
    #   totp_secret: "JBSWY3DPEHPK3PXP"

  login_flow:
    - "Type $username into the email field"
    - "Type $password into the password field"
    - "Click the 'Sign In' button"

  success_condition:
    type: url_contains
    value: "/dashboard"

rules:
  avoid:
    - value: "Do not submit the contact form; it emails real staff"

    - description: "AI should avoid testing logout functionality"
      type: url_path
      value: "/logout"

    # code_path values are repo-relative file paths or globs. White-box only.
    # - description: "Out-of-scope vendored libraries"
    #   type: code_path
    #   value: "src/vendor/**"

  focus:
    - description: "AI should emphasize testing API endpoints"
      type: url_path
      value: "/api"

# Report options applied when assembling the final report.
# report:
#   min_severity: low
#   min_confidence: low
#   guidance: |
#     Drop findings about missing security headers and rate-limit gaps.
#   sarif: "false"
```

A rule with no `type` is an `instruction`: a plain sentence the agent follows as written, such as "Do not submit the contact form". Typed rules match one aspect of a request or of the source: `url_path`, `subdomain`, `domain`, `method`, `header`, `parameter`, and `code_path`.

## White-Box and Black-Box Settings

A setting the current scan doesn't use is ignored, and Shannon names it in a warning when the scan starts. The one exception is `authentication.login_type` and `login_url`: every `authentication` block must have them, so black-box scans ignore them without a warning.

| Setting | White box | Black box |
| --- | --- | --- |
| `description`, `context` | Yes | Yes |
| `authentication` | Yes | Yes, and `login_flow` steps are required |
| `rules.avoid`, `rules.focus` | Yes | Yes, except `code_path` rules |
| `rules_of_engagement` | Yes | Yes |
| `report.min_severity`, `report.guidance` | Yes | Yes |
| `report.min_confidence` | Only when `exploit` is `"false"` | Yes |
| `report.sarif` | Yes | No |
| `agentic_sast`, `exploit` | Yes | No |
| `openapi` | No | Yes |

`openapi` names an OpenAPI spec (YAML) for the target, relative to the configuration file. A black-box scan merges it with the endpoints it observes during reconnaissance. See [Supplying an OpenAPI spec](scan-modes.md#supplying-an-openapi-spec).

## Analysis Scope and Agentic SAST

Every white-box scan runs all five analysis classes: Injection, Cross-Site Scripting, Authentication, Authorization, and
Server-Side Request Forgery. The class set is fixed and has no configuration selector.

Agentic static analysis is opt-in:

```yaml
agentic_sast:
  enabled: "true"
```

`enabled` is the only setting. Omitting the block, or setting `enabled: "false"`, turns agentic static analysis off;
`"true"` turns it on. Either way, all five vulnerability classes still run.

Agentic static analysis reads the repository for vulnerabilities before the pentest and passes what it finds into the
exploitation phase. It adds model time and cost. If it fails, the pentest continues without its findings and the scan
finishes as "partial".

## Report Options

| Key | Effect |
| --- | --- |
| `min_severity` | Drops findings rated below this severity. Applies in both exploitative and analysis-only runs. |
| `min_confidence` | Drops findings rated below this confidence. In white-box scans it applies only when `exploit` is `"false"`; black-box scans always apply it. |
| `guidance` | Free-text instruction to the report agent, such as which topics to exclude. |
| `sarif` | SARIF 2.1.0 log alongside the Markdown report. On by default for exploit runs; set `"false"` to opt out. Ignored when `exploit` is `"false"`. White-box only. |

Every finding carries a severity, but it does not mean the same thing in each mode: an exploitative run measures severity from what the exploit demonstrated, while an analysis-only run assesses it from the class of flaw and the impact it would have. An analysis-only finding carries a confidence rating alongside its severity, since nothing was proven. Setting `min_confidence` on a white-box exploitative run is ignored, and Shannon logs a warning naming the threshold to use instead. Black-box scans always apply it.

### SARIF Output

On exploit-mode runs Shannon writes `report.sarif` next to `Security-Assessment-Report.pdf` at the workspace root by default, for upload to GitHub code scanning or any other SARIF consumer. No configuration is needed; set `sarif: "false"` to opt out.

```yaml
report:
  sarif: "false"
```

Each finding becomes one SARIF result, filed under a rule per vulnerability class (`shannon/injection`, `shannon/xss`, `shannon/auth`, `shannon/authz`, `shannon/ssrf`, and `shannon/miscellaneous` for findings outside those classes) and tagged with its OWASP Top Ten 2025 category. Results are anchored to the code location the analysis phase recorded, falling back to the HTTP entry point when the finding names no file. Severity maps onto SARIF's three levels: `critical` and `high` become `error`, `medium` becomes `warning`, everything else becomes `note`.

If the SARIF log cannot be written, the JSON and Markdown reports are still produced and the scan finishes as "partial".

The log is written only for exploitative runs. `sarif` is ignored when `exploit` is `"false"`.

## Writing Login Flow

Log in once in a fresh private browser window. Write the steps in the same order you perform them:

- When typing into a field, reference the field by its exact label or placeholder.
- When clicking a button, reference the exact button text.

Supported placeholders:

- `$username`
- `$password`
- `$totp`
- `$email_address`
- `$email_password`
- `$email_totp`

At runtime, Shannon replaces these placeholders with the credentials passed in the config.

```yaml
login_flow:
  - "Type $username in <exact email field label or placeholder>"
  - "Click <exact button text>"
  - "Type $password in <exact password field label or placeholder>"
  - "Click <exact button text>"
  - "If prompted for 2FA, type $totp in <exact code field label or placeholder>"
  - "Click <exact button text>"
```

### Validating Authentication Only

To confirm your login flow works before committing to a full scan, add `--validate-auth` to `start`:

```bash
npx @keygraph/shannon start -u https://your-app.com -r /path/to/repo -c config.yaml --validate-auth
```

The run performs preflight and the single real login, then stops. No pentest, reconciliation, or report
is produced. It requires an `authentication` block in the config.

For a black-box scan, add `--blackbox` and leave out `-r`. The `authentication` block must include `login_flow` steps, because a black-box scan logs in by following them:

```bash
npx @keygraph/shannon start -u https://your-app.com --blackbox -c config.yaml --validate-auth
```
