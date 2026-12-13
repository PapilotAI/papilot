export function isRuntimeBuild(value: unknown): value is string;
export function pruneSshRuntimes(runtime: string, current: string): Promise<void>;
