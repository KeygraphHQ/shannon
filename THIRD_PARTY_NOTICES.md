# Third-Party Notices

Shannon incorporates and adapts material from third-party open-source projects.

Shannon as a whole is distributed under the GNU Affero General Public License,
version 3.0 (see LICENSE). Third-party material incorporated into Shannon
remains subject to the attribution and notice requirements of its own license.

## Pi

Shannon uses Pi as part of its agent framework.

Project: https://github.com/earendil-works/pi
License: MIT

Copyright (c) 2025 Mario Zechner

The applicable license is reproduced at `LICENSES/MIT-Pi.txt`.

## Mantis

Portions of Shannon's Capella agentic SAST implementation, specifically the
agent prompts, are derived from the Mantis project.

- Project:         https://github.com/google/mantis
- Upstream commit: 876a0c8c6b92c92f34e0041b7dbbc0e4cccddc52
- Retrieved:       2026-08-25
- License:         Apache License, Version 2.0

The Apache License, Version 2.0 is reproduced at LICENSES/Apache-2.0.txt.

The Mantis-derived files are individually marked with a provenance header and
reside under:

- apps/worker/prompts/partials/      (capella-*.hbs prompt partials)
- apps/worker/prompts/sast/capella/  (prompt templates)

The Mantis-derived material has been substantially modified by Keygraph
for use within Shannon, including adaptation to Shannon's agent
architecture and the Pi agent framework.

Copyright and attribution notices from the original Mantis material
remain the property of their respective copyright holders.

Modifications:
Copyright © 2026 Keygraph, Inc.

## JWT secrets wordlist

The black-box `crack-jwt` tool tests JWT signing keys against a wordlist that
is an unmodified copy of the jwt-secrets list.

- Project: https://github.com/wallarm/jwt-secrets
- File:    `jwt.secrets.list`, included as `apps/blackbox/resources/jwt-secrets.txt`
- License: MIT

Copyright (c) 2020 Wallarm

The applicable license is reproduced at `LICENSES/MIT-jwt-secrets.txt`.

## mitmproxy

The Docker image includes the `mitmdump` binary from mitmproxy, which the
black-box engine uses to capture the target's HTTP traffic during recon.

- Project: https://github.com/mitmproxy/mitmproxy
- Version: 12.2.1 (unmodified release binary)
- License: MIT

Copyright (c) 2013, Aldo Cortesi. All rights reserved.

The applicable license is reproduced at `LICENSES/MIT-mitmproxy.txt`.

## mitmproxy2swagger

The black-box engine's HAR to OpenAPI converter, which turns the traffic
captured during recon into `openapi.yaml`, is adapted from mitmproxy2swagger.

- Project: https://github.com/alufers/mitmproxy2swagger
- License: MIT

The converter was ported to TypeScript and modified by Keygraph for use within
Shannon. It resides under `apps/blackbox/src/utils/har-to-openapi/`.

The upstream project states its license as MIT in its README and in its
`pyproject.toml` package metadata, and does not ship a separate license file.
The standard MIT License text is reproduced at
`LICENSES/MIT-mitmproxy2swagger.txt`.

Copyright (c) alufers and mitmproxy2swagger contributors

Modifications:
Copyright © 2026 Keygraph, Inc.

## WhatWeb

The Docker image includes WhatWeb, which the black-box engine runs as a
separate program to fingerprint the target's web technologies. Shannon invokes
the `whatweb` command and reads its output; no WhatWeb code is incorporated
into Shannon.

- Project: https://github.com/urbanadventurer/WhatWeb
- Version: v0.6.4
- License: GNU General Public License, version 2

The complete WhatWeb source, including its own LICENSE file, is included in
the image at `/opt/whatweb`. One file is modified at build time: in WhatWeb's
`Gemfile`, the `json` gem is replaced with `json_pure` so that its
dependencies install in the image. The GNU General Public License, version 2
is reproduced at `LICENSES/GPL-2.0.txt`.

## Typst

The Docker image includes the Typst binary, which both engines use to render
the PDF report.

- Project: https://github.com/typst/typst
- Version: 0.14.2 (unmodified release binary)
- License: Apache License, Version 2.0

The Apache License, Version 2.0 is reproduced at `LICENSES/Apache-2.0.txt`.
Typst's NOTICE file, which lists the licenses of third-party material it
includes, is reproduced at `LICENSES/NOTICE-typst.txt`.
