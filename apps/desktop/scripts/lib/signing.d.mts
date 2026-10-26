export interface SigningConfig {
  mode: "none" | "thumbprint" | "pfx";
  signtool: string;
  config: Record<string, unknown>;
}

export interface UpdateManifestUnsigned {
  version: string;
  notes: string;
  pub_date: string;
  platforms: Record<string, { url: string; sha256: string; size: number }>;
}

export function signingConfigFromEnv(env?: NodeJS.ProcessEnv): SigningConfig;
export function assertDistributionReady(signing: SigningConfig, options?: { allowUnsigned?: boolean }): void;
export function tauriOverride(signing: SigningConfig): { bundle: Record<string, unknown> };
export function platformKey(platform?: string, arch?: string): string;
export function buildUpdateManifest(options: {
  version: string;
  notes?: string;
  pubDate?: string;
  artifacts: Array<{ file: string; platform: string }>;
  baseUrl: string;
}): UpdateManifestUnsigned;
export function decodeSigningKey(value: string): string;
