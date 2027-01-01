import { LlmModel, ReasoningEffort } from '.'

export const claudeThinkingBudgetTokens = (reasoning_effort?: ReasoningEffort) => {
  switch (reasoning_effort) {
    case 'low':
      return 1024
    case 'medium':
      return 2048
    case 'high':
      return 4096
    default:
      return undefined
  }
}

export const claude3HaikuModel: LlmModel = {
  id: 'claude-3-haiku',
  model: 'claude-3-haiku-20240307',
  name: 'Claude 3 Haiku',
  description: 'Fastest and most compact model for near-instant responsiveness',
  provider: 'anthropic',
  owned_by: 'anthropic',
  context_length: 200000,
  capabilities: {
    vision: true,
    function_calling: true,
  },
  tags: ['obsolete'],
  maxOutputTokens: 4096,
}

export const claude3SonnetModel: LlmModel = {
  id: 'claude-3-sonnet',
  model: 'claude-3-sonnet-20240229',
  name: 'Claude 3 Sonnet',
  description: 'Balance of intelligence and speed',
  provider: 'anthropic',
  owned_by: 'anthropic',
  context_length: 200000,
  capabilities: {
    vision: true,
    function_calling: true,
  },
  tags: ['obsolete'],
  maxOutputTokens: 4096,
}

export const claude3OpusModel: LlmModel = {
  id: 'claude-3-opus',
  model: 'claude-3-opus-latest',
  name: 'Claude 3 Opus',
  description: 'Powerful model for highly complex tasks',
  provider: 'anthropic',
  owned_by: 'anthropic',
  context_length: 200000,
  capabilities: {
    vision: true,
    function_calling: true,
  },
  tags: ['obsolete'],
  maxOutputTokens: 4096,
}

export const claude35HaikuModel: LlmModel = {
  id: 'claude-3-5-haiku',
  model: 'claude-3-5-haiku-latest',
  name: 'Claude 3.5 Haiku',
  description: 'Anthropic fastest model',
  provider: 'anthropic',
  owned_by: 'anthropic',
  context_length: 200000,
  capabilities: {
    vision: false,
    function_calling: true,
    web_search: true,
    supportedMedia: ['application/pdf'],
    nativePdfPageLimit: 100,
  },
  tags: ['obsolete'],
  maxOutputTokens: 8192,
}

export const claude35SonnetModel: LlmModel = {
  id: 'claude-3-5-sonnet',
  model: 'claude-3-5-sonnet-latest',
  name: 'Claude 3.5 Sonnet',
  description: 'Most intelligent model yet',
  provider: 'anthropic',
  owned_by: 'anthropic',
  context_length: 200000,
  capabilities: {
    vision: true,
    function_calling: true,
    web_search: true,
    supportedMedia: ['application/pdf'],
    nativePdfPageLimit: 100,
  },
  tags: ['obsolete'],
  maxOutputTokens: 8192,
}

export const claude37SonnetModel: LlmModel = {
  id: 'claude-3-7-sonnet',
  model: 'claude-3-7-sonnet-latest',
  name: 'Claude 3.7 Sonnet',
  description:
    'Hybrid reasoning model with extended thinking mode and advanced coding capabilities.',
  provider: 'anthropic',
  owned_by: 'anthropic',
  context_length: 200000,
  capabilities: {
    vision: true,
    function_calling: true,
    web_search: true,
    supportedMedia: ['application/pdf'],
    nativePdfPageLimit: 100,
  },
  supportedReasoningEfforts: ['low', 'medium', 'high'],
  tags: ['obsolete'],
  maxOutputTokens: 8192,
}

export const claude4SonnetModel: LlmModel = {
  id: 'claude-sonnet-4',
  model: 'claude-sonnet-4-20250514',
  name: 'Claude 4 Sonnet',
  description:
    'High-performance hybrid reasoning model with exceptional efficiency, enhanced coding and memory capabilities, and support for extended thinking mode.',
  provider: 'anthropic',
  owned_by: 'anthropic',
  context_length: 200000,
  capabilities: {
    vision: true,
    function_calling: true,
    web_search: true,
    supportedMedia: ['application/pdf'],
    nativePdfPageLimit: 100,
  },
  supportedReasoningEfforts: ['low', 'medium', 'high'],
  tags: ['obsolete'],
  maxOutputTokens: 64000,
}

export const claude4OpusModel: LlmModel = {
  id: 'claude-opus-4',
  model: 'claude-opus-4-20250514',
  name: 'Claude 4 Opus',
  description:
    'Most capable hybrid reasoning model with advanced coding prowess, sustained autonomous operation for multi-hour tasks, and extended thinking mode.',
  provider: 'anthropic',
  owned_by: 'anthropic',
  context_length: 200000,
  capabilities: {
    vision: true,
    function_calling: true,
    web_search: true,
    supportedMedia: ['application/pdf'],
    nativePdfPageLimit: 100,
    promptCaching: true,
  },
  supportedReasoningEfforts: ['low', 'medium', 'high'],
  maxOutputTokens: 32000,
}

export const claude41OpusModel: LlmModel = {
  id: 'claude-opus-4-1',
  model: 'claude-opus-4-1',
  name: 'Claude 4.1 Opus',
  description:
    'Most capable hybrid reasoning model with advanced coding prowess, sustained autonomous operation for multi-hour tasks, and extended thinking mode.',
  provider: 'anthropic',
  owned_by: 'anthropic',
  context_length: 200000,
  capabilities: {
    vision: true,
    function_calling: true,
    web_search: true,
    supportedMedia: ['application/pdf'],
    nativePdfPageLimit: 100,
    promptCaching: true,
  },
  supportedReasoningEfforts: ['low', 'medium', 'high'],
  maxOutputTokens: 32000,
}

export const claude45SonnetModel: LlmModel = {
  id: 'claude-sonnet-4-5',
  model: 'claude-sonnet-4-5',
  name: 'Claude 4.5 Sonnet',
  description:
    'High-performance hybrid reasoning model with exceptional efficiency, enhanced coding and memory capabilities, and support for extended thinking mode.',
  provider: 'anthropic',
  owned_by: 'anthropic',
  context_length: 200000,
  capabilities: {
    vision: true,
    function_calling: true,
    web_search: true,
    supportedMedia: ['application/pdf'],
    nativePdfPageLimit: 100,
    promptCaching: true,
  },
  supportedReasoningEfforts: ['low', 'medium', 'high'],
  maxOutputTokens: 64000,
}

export const claude45HaikuModel: LlmModel = {
  id: 'claude-haiku-4-5',
  model: 'claude-haiku-4-5',
  name: 'Claude 4.5 Haiku',
  description:
    'Hybrid reasoning large language model. The model has a combination of speed and intelligence that make it particularly effective at coding tasks and computer use',
  provider: 'anthropic',
  owned_by: 'anthropic',
  context_length: 200000,
  capabilities: {
    vision: true,
    function_calling: true,
    web_search: true,
    supportedMedia: ['application/pdf'],
    nativePdfPageLimit: 100,
    promptCaching: true,
  },
  supportedReasoningEfforts: ['low', 'medium', 'high'],
  maxOutputTokens: 64000,
}

export const claude45OpusModel: LlmModel = {
  id: 'claude-opus-4-5',
  model: 'claude-opus-4-5',
  name: 'Claude 4.5 Opus',
  description: 'Hybrid reasoning model that pushes the frontier for coding and AI agents',
  provider: 'anthropic',
  owned_by: 'anthropic',
  context_length: 200000,
  capabilities: {
    vision: true,
    function_calling: true,
    web_search: true,
    supportedMedia: ['application/pdf'],
    nativePdfPageLimit: 100,
    promptCaching: true,
  },
  supportedReasoningEfforts: ['low', 'medium', 'high'],
  maxOutputTokens: 64000,
}

export const claude46SonnetModel: LlmModel = {
  id: 'claude-sonnet-4-6', // was incorrectly 4-5
  model: 'claude-sonnet-4-6',
  name: 'Claude 4.6 Sonnet',
  description:
    'High-performance hybrid reasoning model with exceptional efficiency, enhanced coding capabilities, and support for extended/adaptive thinking.',
  provider: 'anthropic',
  owned_by: 'anthropic',
  context_length: 1_000_000,
  capabilities: {
    vision: true,
    function_calling: true,
    web_search: true,
    supportedMedia: ['application/pdf'],
    nativePdfPageLimit: 100,
    promptCaching: true,
  },
  supportedReasoningEfforts: ['low', 'medium', 'high'],
  maxOutputTokens: 64000,
}

export const claude5SonnetModel: LlmModel = {
  id: 'claude-sonnet-5', // was incorrectly 4-5
  model: 'claude-sonnet-5',
  name: 'Claude 5 Sonnet',
  description:
    'High-performance hybrid reasoning model with exceptional efficiency, enhanced coding capabilities, and support for extended/adaptive thinking.',
  provider: 'anthropic',
  owned_by: 'anthropic',
  context_length: 1_000_000,
  capabilities: {
    vision: true,
    function_calling: true,
    web_search: true,
    supportedMedia: ['application/pdf'],
    nativePdfPageLimit: 100,
    promptCaching: true,
    temperature: false,
  },
  supportedReasoningEfforts: [],
  maxOutputTokens: 64000,
}

export const claude55SonnetModel: LlmModel = {
  ...claude5SonnetModel,
  id: 'claude-sonnet-5-5',
  model: 'claude-sonnet-5-5',
  name: 'Claude Sonnet 5.5',
  description: 'Fast model for coding, visual understanding, and agentic tool use',
  maxOutputTokens: 128_000,
}

export const claudeSonnetLatest: LlmModel = {
  ...claude55SonnetModel,
  name: 'Claude Sonnet latest (5.5)',
  id: 'claude-sonnet-latest',
  tags: ['latest'],
}

export const anthropicModels: LlmModel[] = [
  claudeSonnetLatest,
  claude3OpusModel,
  claude3SonnetModel,
  claude3HaikuModel,
  claude35SonnetModel,
  claude35HaikuModel,
  claude37SonnetModel,
  claude4SonnetModel,
  claude4OpusModel,
  claude41OpusModel,
  claude45HaikuModel,
  claude45SonnetModel,
  claude45OpusModel,
  claude46SonnetModel,
  claude5SonnetModel,
  claude55SonnetModel,
]
