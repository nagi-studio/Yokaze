export const FALLBACK_DIRECTORY: string;
export const WAYLAND_FALLBACK_DIRECTORY: string;

export interface PatchLinuxAppImageOptions {
  artifactPath?: string;
  execute?: (
    command: string,
    args: string[],
    options?: { cwd?: string; env?: Record<string, string | undefined> }
  ) => string | void;
  mksquashfsPath?: string;
  environment?: Record<string, string | undefined>;
  log?: (message: string) => void;
}

export interface PatchLinuxAppImageResult {
  offset: number;
  moved: string[];
  signed: boolean;
}

export function isBundledWaylandLibrary(name: string): boolean;

export function resolveLinuxAppImage(options?: {
  root?: string;
  targetTriple?: string;
}): string;

export function patchLinuxAppImage(
  options?: PatchLinuxAppImageOptions
): Promise<PatchLinuxAppImageResult>;
