/**
 * The runtime side of the SDK: hot-reload sinks.
 *
 * A "sink" is anything that reacts to a hot-reload event on a channel.
 * The DevServer emits every asset event through `emitHotReloadEvent`; the
 * example plugins install their handlers as sinks on the "assets" channel
 * through `installExamplePluginHooks`. Embedders can register further
 * sinks for any channel — including custom ones — with the same pair.
 *
 * The registry is module-global for two reasons:
 *   - sinks survive across the SDK's stateless plugin objects (the
 *     examples keep their own module-level state, so the wiring must too);
 *   - the DevServer is created per test, so installs are idempotent by
 *     key: installing the same sink for the same channel twice is a no-op.
 */

import type { PluginHotReloadEvent } from "./index";

/** A function that reacts to a hot-reload event. */
export type HotReloadSink = (event: PluginHotReloadEvent) => void;

const sinksByChannel = new Map<string, Map<HotReloadSink, HotReloadSink>>();

/** The canonical channel for asset events. */
export const ASSETS_HOT_RELOAD_CHANNEL = "assets";

/** Resolves the channel an event belongs to (defaults to "assets"). */
export function hotReloadChannelOf(event: PluginHotReloadEvent): string {
  return event.pluginId && event.pluginId.length > 0 ? event.pluginId : ASSETS_HOT_RELOAD_CHANNEL;
}

/**
 * Registers a sink on a channel. Answers an unsubscribe function; the
 * Set-keying makes re-installing the exact same sink a no-op.
 */
export function registerHotReloadSink(channel: string, sink: HotReloadSink): () => void {
  let sinks = sinksByChannel.get(channel);
  if (!sinks) {
    sinks = new Map();
    sinksByChannel.set(channel, sinks);
  }
  const key = sink;
  if (sinks.has(key)) return () => sinks!.delete(key);
  sinks.set(key, sink);
  return () => {
    const current = sinksByChannel.get(channel);
    if (!current) return;
    current.delete(key);
    if (current.size === 0) sinksByChannel.delete(channel);
  };
}

/** Delivers an event to every sink registered on the event's channel. */
export function emitHotReloadEvent(event: PluginHotReloadEvent): number {
  const channel = hotReloadChannelOf(event);
  const sinks = sinksByChannel.get(channel);
  if (!sinks) return 0;
  let delivered = 0;
  for (const sink of sinks.keys()) {
    try {
      sink(event);
      delivered += 1;
    } catch {
      // A failing plugin must not break the asset pipeline.
    }
  }
  return delivered;
}

/** Answers whether any sink is registered on a channel. */
export function hasHotReloadSinks(channel: string): boolean {
  const sinks = sinksByChannel.get(channel);
  return !!sinks && sinks.size > 0;
}
