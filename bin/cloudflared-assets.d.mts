export declare const CLOUDFLARED_VERSION: string;

export interface CloudflaredReleaseAsset {
  url: string;
  sha256: string;
  archive: 'binary' | 'tgz';
}

export declare const CLOUDFLARED_RELEASE_ASSETS: Partial<Record<string, CloudflaredReleaseAsset>>;

export declare function cloudflaredBinaryName(platform?: NodeJS.Platform): string;
export declare function cloudflaredAssetFor(platform?: NodeJS.Platform, arch?: string): CloudflaredReleaseAsset | null;
export declare function resolveHttpsProxyForUrl(targetUrl: string, env?: NodeJS.ProcessEnv): string;

export declare function downloadCloudflaredAsset(options?: {
  platform?: NodeJS.Platform;
  arch?: string;
  cacheDir?: string;
  fetcher?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}): Promise<{ asset: CloudflaredReleaseAsset; bytes: Buffer; fromCache: boolean }>;

export declare function installCloudflaredToPath(options: {
  targetPath: string;
  platform?: NodeJS.Platform;
  arch?: string;
  cacheDir?: string;
  dirMode?: number;
  fetcher?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}): Promise<{ targetPath: string; version: string; fromCache: boolean }>;
