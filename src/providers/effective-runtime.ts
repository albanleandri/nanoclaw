import type { ProviderProfileRow } from '../types.js';
import type { EffectiveProviderConfig } from './effective-provider.js';
import './runtime-descriptors/index.js';
import type { AgentRuntimeDescriptor, EffectiveRuntimeSelection, ModelEndpointProfile } from './runtime-descriptor.js';
import { getRuntimeDescriptorByContainerFactory } from './runtime-descriptor-registry.js';

export interface ResolvedEffectiveRuntime {
  selection: EffectiveRuntimeSelection;
  descriptor: AgentRuntimeDescriptor;
}

/** Resolve the harness and the session settings that use it together. */
export function resolveEffectiveRuntime(config: EffectiveProviderConfig): ResolvedEffectiveRuntime {
  const descriptor = getRuntimeDescriptorByContainerFactory(config.provider);
  if (!descriptor) {
    throw new Error(`No runtime descriptor maps to provider container factory: ${config.provider}`);
  }
  return {
    selection: {
      runtimeId: descriptor.id,
      endpointProfileId: config.profile?.id,
      model: config.model,
      effort: config.effort,
      runtimeStateKey: config.runtimeStateKey,
    },
    descriptor,
  };
}

export function modelEndpointProfileFromRow(row: ProviderProfileRow): ModelEndpointProfile {
  return {
    id: row.id,
    providerFamily: row.provider_name,
    protocol: row.protocol as ModelEndpointProfile['protocol'],
    baseUrl: row.base_url || undefined,
    authMode: row.auth_mode,
    authRef: row.auth_ref || undefined,
    defaultModel: row.default_model || undefined,
  };
}
