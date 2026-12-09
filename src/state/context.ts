import { createContext, useContext } from 'react';
import type { GardenStore } from './GardenStore';

export const StoreContext = createContext<GardenStore | null>(null);

export function useStore(): GardenStore {
  const store = useContext(StoreContext);
  if (!store) throw new Error('GardenStore 未注入');
  return store;
}
