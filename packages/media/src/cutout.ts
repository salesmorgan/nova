// MED-03 / F-51: background removal is a *model* job - the models are big,
// ML service or a user-installed runtime (an ONNX runtime, an external
// inference binary, a paid API). Nova never bundles one: a project registers
// an adapter (`registerBackgroundRemovalAdapter`) and the pipeline + Studio
// call it through this interface. The offline core around it - asset storage,
// the original staying restorable, clear errors when no adapter exists - is
// what this file owns.

/** The result of one background-removal pass. */
export interface BackgroundRemovalResult {
  /** The image with the background removed (PNG with alpha, RGBA). */
  bytes: Uint8Array;
  /** The label of the backend that produced the result (for the report). */
  model: string;
}

/** A pluggable background-removal backend (MED-03). */
export interface BackgroundRemovalAdapter {
  /** Stable id ("onnx-u2net", "api-photoroom", ...). */
  id: string;
  /**
   * Remove the background of `input` (png/jpeg/webp bytes).
   * The adapter owns how it reaches its model: an API call, a local runtime,
   * a worker. It must not mutate the input and must reject unsupported formats.
   */
  removeBackground(input: Uint8Array): Promise<BackgroundRemovalResult>;
}

const adapters = new Map<string, BackgroundRemovalAdapter>();

/** Register (or replace) an adapter. Returns the previous one, if any. */
export function registerBackgroundRemovalAdapter(
  adapter: BackgroundRemovalAdapter
): BackgroundRemovalAdapter | undefined {
  const previous = adapters.get(adapter.id);
  adapters.set(adapter.id, adapter);
  return previous;
}

export function unregisterBackgroundRemovalAdapter(id: string): boolean {
  return adapters.delete(id);
}

export function getBackgroundRemovalAdapter(
  id: string
): BackgroundRemovalAdapter | undefined {
  return adapters.get(id);
}

export function listBackgroundRemovalAdapters(): string[] {
  return [...adapters.keys()].sort();
}

/** The default adapter id used when none is named. */
export const DEFAULT_BACKGROUND_REMOVAL_ADAPTER = "default";

/**
 * Resolve the adapter to use: the named one, or the project's registered
 * default. Refuses loudly when nothing is available - a cutout must never
 * silently degrade to garbage.
 */
export function requireBackgroundRemovalAdapter(id: string): BackgroundRemovalAdapter {
  const adapter = adapters.get(id);
  if (!adapter) {
    const available = listBackgroundRemovalAdapters();
    throw new Error(
      `No background-removal adapter '${id}' is registered.` +
        (available.length > 0
          ? ` Available: ${available.join(", ")}.`
          : " Nova does not bundle a model: register one with registerBackgroundRemovalAdapter().")
    );
  }
  return adapter;
}
