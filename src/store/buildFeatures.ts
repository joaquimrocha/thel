import { invoke } from "@tauri-apps/api/core";
import { create } from "zustand";

/** Optional features compiled into this build (lib.rs::BuildFeatures). */
export interface BuildFeatures {
  browserAccess: boolean;
  sshKeySetup: boolean;
}

const NO_FEATURES: BuildFeatures = { browserAccess: false, sshKeySetup: false };

/** Optional features compiled into this build. Fails closed until hydrated so
 * disabled controls never flash or trigger backend calls before startup finishes. */
export const useBuildFeatures = create<BuildFeatures>(() => NO_FEATURES);

let pending: Promise<BuildFeatures> | null = null;

/** Reads the backend's compiled-in feature flags once per window. */
export function hydrateBuildFeatures(): Promise<BuildFeatures> {
  return (pending ??= invoke<Partial<BuildFeatures> | null>("build_features")
    .catch((e) => {
      console.error("failed to load build features", e);
      return NO_FEATURES;
    })
    .then((raw) => {
      const features: BuildFeatures = { ...NO_FEATURES, ...(raw ?? undefined) };
      useBuildFeatures.setState(features);
      return features;
    }));
}
