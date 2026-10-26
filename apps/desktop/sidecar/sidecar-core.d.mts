export interface EngineIdentity {
  kind: string;
  node: string;
  verified: boolean;
  runtimePath?: string;
}

/**
 * Verifies the appended runtime.json identity hash of the vendored engine.
 */
export function verifyEngineIdentity(
  emitError?: (message: string) => void,
  ctx?: { scriptPath?: string; version?: string; exit?: (code: number) => void }
): EngineIdentity;

export interface SidecarOptions {
  projectDir: string;
  port: number;
  applyUpdate: boolean;
}

export function parseSidecarArgs(argv: string[]): SidecarOptions;

export function runSidecar(
  DevServer: new () => {
    start(dir: string, port: number): Promise<number>;
    stop(): Promise<void>;
    enableCapabilityGating?(options: { gateReads: boolean }): void;
  },
  hooks?: {
    argv?: string[];
    emitError?: (message: string) => void;
    updateCheck?: (options: object) => Promise<{
      available: boolean;
      version: string;
      platform: string;
      notes?: string;
    }>;
    updateApply?: (options: object) => Promise<unknown>;
  }
): Promise<{ port: number; previewPort: number }>;
