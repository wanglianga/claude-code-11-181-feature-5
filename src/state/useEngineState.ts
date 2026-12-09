import { useSyncExternalStore } from 'react';
import type { GardenStore } from './GardenStore';
import type { EngineState } from '../core/engine';

export function useEngineState(store: GardenStore): EngineState {
  return useSyncExternalStore(store.subscribe, store.getState, store.getState);
}
