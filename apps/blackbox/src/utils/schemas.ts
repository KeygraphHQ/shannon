export const AUTH_VALIDATION_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    login_success: { type: 'boolean' },
    failure_point: {
      type: 'string',
      enum: ['username_or_password', 'totp_secret', 'out_of_band'],
    },
    failure_detail: {
      type: 'string',
      maxLength: 250,
      description:
        'Free-form 1-2 sentence diagnostic of what the page showed (error messages, page state) when login failed. Required when login_success is false. All sensitive information like password, totp secret must be fully redacted and email should be partially masked.',
    },
  },
  required: ['login_success'],
  additionalProperties: false,
} as const satisfies Record<string, unknown>;

export const BROWSER_PREFLIGHT_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    target_page_loaded: { type: 'boolean' },
    failure_detail: {
      type: 'string',
      maxLength: 250,
      description:
        'Free-form 1-2 sentence diagnostic of what the browser showed (timeout, network error, blank page) when the page did not load. Required when target_page_loaded is false.',
    },
  },
  required: ['target_page_loaded'],
  additionalProperties: false,
} as const satisfies Record<string, unknown>;

export const VERIFICATION_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    verdict: {
      type: 'string',
      enum: ['confirmed', 'inconclusive', 'not_vulnerable'],
    },
    failure_details: { type: 'string' },
    suggested_leads: {
      type: 'array',
      items: { type: 'string' },
    },
    negative_signals: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          target: { type: 'string' },
          reason: { type: 'string' },
        },
        required: ['target', 'reason'],
      },
    },
    summary: { type: 'string' },
    auth_state: { type: 'string' },
    details: { type: 'string' },
    poc: { type: 'string' },
    attempts: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          payload: { type: 'string' },
          result: { type: 'string' },
        },
      },
    },
    useful_data: {
      type: 'array',
      items: { type: 'string' },
    },
    modified_assets: {
      type: 'array',
      items: { type: 'object' },
    },
    severity: {
      type: 'string',
      enum: ['Critical', 'High', 'Medium', 'Low', 'N/A'],
    },
    severity_reasoning: { type: 'string' },
  },
  required: [
    'verdict',
    'summary',
    'details',
    'suggested_leads',
    'negative_signals',
    'severity',
    'severity_reasoning',
    'auth_state',
    'poc',
  ],
  additionalProperties: false,
} as const satisfies Record<string, unknown>;

export const EXPLORE_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    findings: { type: 'string' },
    summary: { type: 'string' },
    auth_state: { type: 'string' },
    business_logic: { type: 'string' },
    relevant_data: {
      type: 'array',
      items: { type: 'string' },
    },
    suggested_leads: {
      type: 'array',
      items: { type: 'string' },
    },
    negative_signals: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          target: { type: 'string' },
          reason: { type: 'string' },
        },
        required: ['target', 'reason'],
      },
    },
  },
  required: ['findings'],
  additionalProperties: false,
} as const satisfies Record<string, unknown>;

export const RECON_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    status: {
      type: 'string',
      enum: ['completed', 'app_unreachable'],
      description: 'Whether recon completed successfully or the application was unreachable',
    },
    error_details: {
      type: 'string',
      description: 'Details about why the application was unreachable (when status is app_unreachable)',
    },
    auth_status: {
      type: 'string',
      enum: ['success', 'partial', 'all_failed', 'not_applicable'],
      description: 'Overall authentication outcome across all configured credentials',
    },
    auth_failure_details: {
      type: 'string',
      description: 'Details about authentication failures (when auth_status is partial or all_failed)',
    },
    credential_results: {
      type: 'array',
      description: 'Per-credential login attempt results',
      items: {
        type: 'object',
        properties: {
          identifier: {
            type: 'string',
            description: 'The credential identifier (e.g. username or email)',
          },
          status: {
            type: 'string',
            enum: ['success', 'failed'],
            description: 'Whether login succeeded or failed for this credential',
          },
          role_observed: {
            type: 'string',
            description: 'The role or privilege level observed after login',
          },
          failure_reason: {
            type: 'string',
            description: 'Why login failed (when status is failed)',
          },
        },
        required: ['identifier', 'status'],
        additionalProperties: false,
      },
    },
    discovered_credentials: {
      type: 'array',
      description: 'Credentials discovered during reconnaissance (e.g. default accounts, leaked creds)',
      items: {
        type: 'object',
        properties: {
          email: {
            type: 'string',
            description: 'The email or username for the discovered credential',
          },
          password: {
            type: 'string',
            description: 'The password for the discovered credential',
          },
          role: {
            type: 'string',
            description: 'The role or privilege level associated with this credential',
          },
          source: {
            type: 'string',
            description: 'Where or how this credential was discovered',
          },
        },
        required: ['email', 'password'],
        additionalProperties: false,
      },
    },
    application_overview: {
      type: 'string',
      description: 'High-level description of the application, its purpose, and key functionality',
    },
    authentication_summary: {
      type: 'string',
      description: 'Summary of authentication mechanisms, login flows, and session handling',
    },
    feature_workflows: {
      type: 'array',
      description: 'Step-by-step documentation of how each application feature works',
      items: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description: 'Feature name (e.g. "User Invitation")',
          },
          path: {
            type: 'string',
            description: 'Primary URL path for this feature',
          },
          steps: {
            type: 'string',
            description: 'Numbered step-by-step description of the happy path',
          },
          inputs: {
            type: 'string',
            description: 'What inputs the feature accepts',
          },
          related_entities: {
            type: 'string',
            description: 'What data objects are involved',
          },
        },
        required: ['name', 'path', 'steps'],
        additionalProperties: false,
      },
    },
    unusual_behaviors: {
      type: 'array',
      description: 'Unusual or unexpected behaviors noticed while mapping the application',
      items: {
        type: 'object',
        properties: {
          title: {
            type: 'string',
            description: 'Short factual title for this behavior',
          },
          location: {
            type: 'string',
            description: 'Where in the application this was observed (URL, endpoint, page)',
          },
          observation: {
            type: 'string',
            description: 'What was observed',
          },
          why_notable: {
            type: 'string',
            description: 'Why this behavior caught your attention',
          },
        },
        required: ['title', 'location', 'observation', 'why_notable'],
        additionalProperties: false,
      },
    },
    assets: {
      type: 'object',
      description: 'Discovered assets cataloged during reconnaissance',
      properties: {
        discovered_users: {
          type: 'array',
          description: 'User accounts discovered in the application',
          items: {
            type: 'object',
            properties: {
              username: {
                type: 'string',
                description: 'The username or email of the discovered user',
              },
              role: {
                type: 'string',
                description: 'The role or privilege level of the discovered user',
              },
            },
            required: ['username'],
            additionalProperties: false,
          },
        },
        tech_stack: {
          type: 'array',
          description: 'Technologies, frameworks, and libraries identified',
          items: { type: 'string' },
        },
        discovered_endpoints: {
          type: 'array',
          description: 'API endpoints or URL paths discovered during reconnaissance',
          items: { type: 'string' },
        },
      },
      additionalProperties: false,
    },
    unexplored_areas: {
      type: 'array',
      description: 'Parts of the application that were not explored during recon and may warrant further investigation',
      items: { type: 'string' },
    },
  },
  required: [
    'status',
    'auth_status',
    'discovered_credentials',
    'application_overview',
    'authentication_summary',
    'feature_workflows',
    'unusual_behaviors',
    'assets',
    'unexplored_areas',
  ],
  additionalProperties: false,
} as const satisfies Record<string, unknown>;

export const SCOUT_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    feature_workflows: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          path: { type: 'string' },
          steps: { type: 'string' },
          inputs: { type: 'string' },
          related_entities: { type: 'string' },
        },
        required: ['name', 'path', 'steps'],
        additionalProperties: false,
      },
    },
    unusual_behaviors: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          location: { type: 'string' },
          observation: { type: 'string' },
          why_notable: { type: 'string' },
        },
        required: ['title', 'location', 'observation', 'why_notable'],
        additionalProperties: false,
      },
    },
    useful_data: {
      type: 'array',
      items: { type: 'string' },
    },
    modified_assets: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          asset: { type: 'string' },
          field: { type: 'string' },
          new_value: { type: 'string' },
        },
        additionalProperties: false,
      },
    },
    blockers: {
      type: 'array',
      items: { type: 'string' },
    },
    additional_findings: {
      type: 'string',
    },
  },
  additionalProperties: false,
} as const satisfies Record<string, unknown>;
