export {
  cancelAgent,
  createConsolidationAgent,
  hasToolDefinitionLookup,
  hasToolRegistrationLookup,
  resolveToolDefinition,
  workspaceDirectories,
  workspaceMainDirectory,
} from './host/compat.js'
export {
  discoverLlmModels,
  getLlmService,
  getProviderRegistry,
  hasLlmAdapterRegistration,
  hasLlmModelDiscovery,
  hasLlmModelListing,
  hasLlmProviderListing,
  hasProviderRegistration,
  listHostProviderModels,
  listHostProviders,
  lookupLlmModelInfo,
  lookupLlmRoute,
  probeHostProviderModels,
  registerLlmAdapter,
  registerLlmProvider,
} from './host/compat.js'
export { hasPreExecuteGuard, hasToolGuard, registerPreExecuteGuard, registerToolGuard } from './host/compat.js'
