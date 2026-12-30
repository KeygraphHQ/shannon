import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { getToolAllowlist } from '../adapters/pi/permissions.js';
import { buildHypothesisQueueTools } from '../adapters/pi/tools/hypothesis-queue.js';
import type {
  Authentication,
  Credentials,
  FeatureWorkflow,
  HypothesisQueue,
  Memory,
  ReconData,
  ReconOutput,
  StrategyInitResult,
  StrategyUpdateResult,
  UnusualBehavior,
} from '../types/index.js';
import { loadModule, loadPrompt } from '../utils/agent-common.js';
import { runAgentPi } from '../utils/agent-pi.js';
import { formatCredentials } from '../utils/credentials.js';
import { summarizeOpenAPI } from '../utils/openapi.js';
import { pipelineLog } from '../utils/pipeline-logger.js';

const DEFAULT_MAX_ITERATIONS: number = 1000;

// ============================================================================
// LOCAL OPTION INTERFACES
// ============================================================================

interface StrategyOptions {
  credentials?: Credentials | Credentials[] | null | undefined;
  authentication?: Authentication | null | undefined;
  hypothesisQueue?: HypothesisQueue | undefined;
  credentialLabels?: string[] | undefined;
  focus?: string | undefined;
  avoid?: string | undefined;
  rulesOfEngagement?: string | undefined;
  cwd?: string | undefined;
  pipelineTesting?: boolean | undefined;
  model?: string | undefined;
  abortController?: AbortController | undefined;
  promptsDir?: string | undefined;
}

interface StrategyUpdateOptions extends StrategyOptions {
  memory?: Memory | null | undefined;
  lastResultSummary?: string | null | undefined;
}

// ============================================================================
// RECON CONTEXT
// ============================================================================

interface ReconContext {
  openapiPath: string;
  openapiExists: boolean;
  openapiEndpoints: string;
  applicationOverview: string;
  authenticationSummary: string;
  formattedFeatureWorkflows: string;
  formattedUnusualBehaviors: string;
  discoveredEndpoints: string;
  techStack: string;
  unexploredAreas: string;
  whatweb: string;
  focusSection: string;
  avoidSection: string;
  rulesOfEngagementSection: string;
}

// ============================================================================
// SECTION BUILDERS
// ============================================================================

/**
 * Builds the credentials section (shared by init and update).
 * Includes auth state guidance since both modes dispatch agents.
 */
function buildCredentialsSection(credentialsText: string): string {
  if (
    !credentialsText ||
    credentialsText === 'No credentials available' ||
    credentialsText === 'No credentials provided.'
  ) {
    return '';
  }
  return `
Credentials & Auth State:
When dispatching agents, specify the required authentication state in the context:
- "Test while logged out" - for unauthenticated attack surface
- "Test while logged in as [user]" - for authenticated functionality
- "Compare behavior between logged-in and logged-out states" - for access control testing

Available credentials:
${credentialsText}

Note: Memory may contain additional credentials from registration testing or recon discovery. Always prioritize the user-provided credentials above for dispatched agents.
`;
}

/**
 * Builds the credential labels section showing available session labels for hypothesis dispatch.
 */
function buildCredentialLabelsPromptSection(
  credentialLabels: string[] | undefined,
  credentials: Credentials | Credentials[] | null | undefined,
): string {
  if (!credentialLabels || credentialLabels.length === 0) return '';

  const items: Credentials[] = (Array.isArray(credentials) ? credentials : [credentials]).filter(
    (c): c is Credentials => c != null,
  );
  const lines = credentialLabels.map((label, i) => {
    const cred = items[i];
    const display = cred ? cred.email || cred.username || cred.role || `credential ${i}` : `credential ${i}`;
    return `- "${label}" — ${display}`;
  });

  return `
## Available Credential Labels
When selecting a credential for hypothesis dispatch, use one of these labels:
${lines.join('\n')}
- "unauthenticated" — no credentials
`;
}

/**
 * Builds the memory reference section for update mode.
 */
function buildMemoryReferenceSection(
  memory: Memory | null | undefined,
  hypothesisQueue: HypothesisQueue | undefined,
): string {
  if (!memory) return '';

  const memoryFullPath: string = memory.getFullMemoryPath();
  const memorySummary: string = memory.summarize();
  const queuePath: string = hypothesisQueue ? hypothesisQueue.getQueuePath() : '';

  // Conditionally include user context section inside memory
  let userContextSection = '';
  const userContextEntries = memory.getAll().filter((e) => e.type === 'user_context');
  if (userContextEntries.length > 0) {
    userContextSection = loadModule('strategy/memory-user-context', {
      memory_full_path: memoryFullPath,
    });
  }

  return loadModule('strategy/memory-reference', {
    memory_full_path: memoryFullPath,
    memory_summary: memorySummary,
    queue_path: queuePath,
    userContextSection,
  });
}

/**
 * Builds the reference section (fingerprint, recon, openapi, memory).
 */
function buildReferenceSection(ctx: ReconContext, memoryReferenceSection: string): string {
  return loadModule('strategy/reference', {
    whatweb: ctx.whatweb,
    application_overview: ctx.applicationOverview,
    authentication_summary: ctx.authenticationSummary,
    formatted_feature_workflows: ctx.formattedFeatureWorkflows,
    discovered_endpoints: ctx.discoveredEndpoints,
    tech_stack: ctx.techStack,
    unexplored_areas: ctx.unexploredAreas,
    openapi_endpoints: ctx.openapiEndpoints,
    openapi_path: ctx.openapiExists ? ctx.openapiPath : '',
    memoryReferenceSection: memoryReferenceSection || '',
  });
}

/**
 * Builds the task section for update mode.
 */
function buildUpdateTaskSection(lastResultSummary: string | null | undefined): string {
  const lastResult: string = lastResultSummary || 'No previous result (first iteration)';
  return loadModule('strategy/update-task', {
    last_result: lastResult,
    vulnerabilityLandscape: loadModule('strategy/vulnerability-landscape'),
  });
}

// ============================================================================
// SHARED CONTEXT LOADER
// ============================================================================

/**
 * Loads recon artifacts and builds common template variables.
 */
/**
 * Formats the unusual_behaviors array into a numbered list for the strategy init prompt.
 */
function formatUnusualBehaviors(behaviors: UnusualBehavior[] | undefined): string {
  if (!behaviors || behaviors.length === 0) {
    return 'No unusual behaviors observed during reconnaissance.';
  }
  return behaviors
    .map((obs, i) => {
      return `${i + 1}. ${obs.title}
   Location: ${obs.location}
   Observation: ${obs.observation}
   Why notable: ${obs.why_notable}`;
    })
    .join('\n\n');
}

/**
 * Formats the feature_workflows array into a numbered list for the strategy reference.
 */
function formatFeatureWorkflows(workflows: FeatureWorkflow[] | undefined): string {
  if (!workflows || workflows.length === 0) {
    return 'No feature workflows documented during reconnaissance.';
  }
  return workflows
    .map((wf, i) => {
      let entry = `${i + 1}. ${wf.name}\n   Path: ${wf.path}\n   Steps: ${wf.steps}`;
      if (wf.inputs) entry += `\n   Inputs: ${wf.inputs}`;
      if (wf.related_entities) entry += `\n   Related entities: ${wf.related_entities}`;
      return entry;
    })
    .join('\n\n');
}

function loadReconContext(
  reconData: ReconData,
  options: { focus?: string | undefined; avoid?: string | undefined; rulesOfEngagement?: string | undefined },
): ReconContext {
  const { focus, avoid, rulesOfEngagement } = options;

  const openapiPath: string = resolve(reconData.openapi);
  const openapiExists: boolean = existsSync(openapiPath);
  const openapiEndpoints: string = openapiExists
    ? summarizeOpenAPI(readFileSync(openapiPath, 'utf-8'))
    : 'No OpenAPI spec available';

  const whatweb: string = existsSync(reconData.whatweb)
    ? readFileSync(reconData.whatweb, 'utf-8')
    : 'No whatweb data available';

  // Extract structured recon fields
  const reconOutput: ReconOutput | undefined = reconData.reconOutput || undefined;
  const applicationOverview: string = reconOutput?.application_overview || 'No application overview available';
  const authenticationSummary: string = reconOutput?.authentication_summary || 'No authentication summary available';
  const formattedFeatureWorkflows: string = formatFeatureWorkflows(reconOutput?.feature_workflows);
  const formattedUnusualBehaviors: string = formatUnusualBehaviors(reconOutput?.unusual_behaviors);
  const discoveredEndpoints: string = reconOutput?.assets?.discovered_endpoints?.length
    ? reconOutput.assets.discovered_endpoints.join('\n')
    : 'None discovered';
  const techStack: string = reconOutput?.assets?.tech_stack?.length
    ? reconOutput.assets.tech_stack.join('\n')
    : 'None identified';
  const unexploredAreas: string = reconOutput?.unexplored_areas?.length
    ? reconOutput.unexplored_areas.join('\n')
    : 'Recon reported full coverage — no blocked or inaccessible areas.';

  let focusSection = '';
  if (focus) {
    focusSection = `### Testing Focus — Endpoints & Paths

Prioritize hypotheses targeting these specific endpoints, URL paths, domains, or HTTP methods:

${focus}

Weight hypothesis selection toward these areas, but do not ignore other vulnerabilities if discovered.
`;
  }

  let avoidSection = '';
  if (avoid) {
    avoidSection = `### Out-of-Scope Targets — CRITICAL

**DO NOT** form hypotheses about or dispatch agents to the following endpoints, paths, domains, or methods:

${avoid}

Ensure dispatched verification/explore targets do not overlap with these. Skipping is mandatory.
`;
  }

  const rulesOfEngagementSection: string = rulesOfEngagement
    ? loadModule('rules-of-engagement', { rulesOfEngagement })
    : '';

  return {
    openapiPath,
    openapiExists,
    openapiEndpoints,
    applicationOverview,
    authenticationSummary,
    formattedFeatureWorkflows,
    formattedUnusualBehaviors,
    discoveredEndpoints,
    techStack,
    unexploredAreas,
    whatweb,
    focusSection,
    avoidSection,
    rulesOfEngagementSection,
  };
}

const MAX_TERMINAL_RETRIES: number = 3;

// ============================================================================
// PI.DEV PATH
// ============================================================================

async function initPi(reconData: ReconData, url: string, options: StrategyOptions): Promise<StrategyInitResult> {
  const { credentials, hypothesisQueue, credentialLabels } = options;
  const ctx: ReconContext = loadReconContext(reconData, options);
  const credentialsText: string = formatCredentials(credentials);
  const openapiPath: string = ctx.openapiExists ? ctx.openapiPath : '';
  const credentialLabelsSection: string = buildCredentialLabelsPromptSection(credentialLabels, credentials);

  const referenceSection: string = buildReferenceSection(ctx, '');
  const pt: boolean = options.pipelineTesting ?? false;
  const prompt: string = loadPrompt(
    'strategy',
    {
      url,
      scopeSection: pt ? '' : loadModule('scope-enforcement', { url }),
      focusSection: ctx.focusSection,
      avoidSection: ctx.avoidSection,
      rulesOfEngagementSection: ctx.rulesOfEngagementSection,
      credentialsSection: buildCredentialsSection(credentialsText) + credentialLabelsSection,
      taskSection: pt
        ? ''
        : loadModule('strategy/init', {
            vulnerabilityLandscape: loadModule('strategy/vulnerability-landscape'),
            unusual_behaviors: ctx.formattedUnusualBehaviors,
          }),
      referenceSection,
      selfCheckSection: pt ? '' : loadModule('strategy/init-self-check'),
      openapi_path: openapiPath,
    },
    options.promptsDir,
  );

  const hqTools = buildHypothesisQueueTools(hypothesisQueue!, credentialLabels);
  const toolNames = getToolAllowlist(
    'strategyAgent',
    hqTools.tools.map((t) => t.name),
  );

  const { metrics, sessionError } = await runAgentPi(prompt, {
    agentName: 'strategy-init',
    cwd: options.cwd,
    customTools: hqTools.tools,
    toolAllowlist: toolNames,
    noExtensions: true,
    abortController: options.abortController,
    retryCheck: () =>
      hqTools.getSelection() || hqTools.getTermination()
        ? null
        : 'You must call select_hypothesis or terminate to complete your turn. Review the active hypotheses and make a selection.',
    maxRetryPrompts: MAX_TERMINAL_RETRIES,
  });

  if (!hqTools.getSelection() && !hqTools.getTermination()) {
    throw sessionError ?? new Error('Strategy agent failed to select or terminate after retries');
  }

  return {
    selection: hqTools.getSelection(),
    termination: hqTools.getTermination(),
    metrics,
  };
}

async function updatePi(
  reconData: ReconData,
  url: string,
  options: StrategyUpdateOptions,
): Promise<StrategyUpdateResult> {
  const { memory, hypothesisQueue, lastResultSummary, credentials, credentialLabels, cwd } = options;
  const ctx: ReconContext = loadReconContext(reconData, options);
  const credentialsText: string = formatCredentials(credentials);
  const openapiPath: string = ctx.openapiExists ? ctx.openapiPath : '';
  const credentialLabelsSection: string = buildCredentialLabelsPromptSection(credentialLabels, credentials);

  const memRefSection: string = buildMemoryReferenceSection(memory, hypothesisQueue);
  const referenceSection: string = buildReferenceSection(ctx, memRefSection);
  const pt: boolean = options.pipelineTesting ?? false;
  const prompt: string = loadPrompt(
    'strategy',
    {
      url,
      scopeSection: pt ? '' : loadModule('scope-enforcement', { url }),
      focusSection: ctx.focusSection,
      avoidSection: ctx.avoidSection,
      rulesOfEngagementSection: ctx.rulesOfEngagementSection,
      credentialsSection: buildCredentialsSection(credentialsText) + credentialLabelsSection,
      taskSection: pt ? '' : buildUpdateTaskSection(lastResultSummary),
      referenceSection,
      selfCheckSection: pt ? '' : loadModule('strategy/update-self-check'),
      openapi_path: openapiPath,
    },
    options.promptsDir,
  );

  const hqTools = buildHypothesisQueueTools(hypothesisQueue!, credentialLabels);
  const toolNames = getToolAllowlist(
    'strategyAgent',
    hqTools.tools.map((t) => t.name),
  );

  const { metrics, sessionError } = await runAgentPi(prompt, {
    agentName: 'strategy',
    cwd,
    customTools: hqTools.tools,
    toolAllowlist: toolNames,
    noExtensions: true,
    abortController: options.abortController,
    retryCheck: () =>
      hqTools.getSelection() || hqTools.getTermination()
        ? null
        : 'You must call select_hypothesis or terminate to complete your turn. Review the active hypotheses and make a selection.',
    maxRetryPrompts: MAX_TERMINAL_RETRIES,
  });

  if (!hqTools.getSelection() && !hqTools.getTermination()) {
    throw sessionError ?? new Error('Strategy agent failed to select or terminate after retries');
  }

  return {
    selection: hqTools.getSelection(),
    termination: hqTools.getTermination(),
    metrics,
  };
}

// ============================================================================
// PUBLIC API
// ============================================================================

export async function init(
  reconData: ReconData,
  url: string,
  options: StrategyOptions = {},
): Promise<StrategyInitResult> {
  return initPi(reconData, url, options);
}

/**
 * Runs a strategy update iteration — updates queue and selects next action.
 * @param {Object} reconData - Paths to recon outputs
 * @param {string} url - Target URL
 * @param {Object} options
 * @returns {Promise<{selection: Object|null, termination: Object|null, metrics: Object}>}
 */
export async function update(
  reconData: ReconData,
  url: string,
  options: StrategyUpdateOptions = {},
): Promise<StrategyUpdateResult> {
  return updatePi(reconData, url, options);
}

/**
 * Checks if the strategy loop should terminate.
 * @param {Object} memory - Memory instance
 * @param {number} maxIterations - Maximum iterations before termination
 * @returns {boolean}
 */
export function shouldTerminate(memory: Memory | null, maxIterations: number = DEFAULT_MAX_ITERATIONS): boolean {
  if (!memory) {
    return false;
  }

  const entries = memory.getAll();

  // Terminate if max iterations reached
  if (entries.length >= maxIterations) {
    pipelineLog.info('Terminating: max iterations reached', { maxIterations });
    return true;
  }

  return false;
}
