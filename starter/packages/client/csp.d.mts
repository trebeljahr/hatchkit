type Env = Record<string, string | undefined>;

export const EXTRA: Record<
  "script" | "connect" | "img" | "media" | "font" | "frame" | "form",
  string[]
>;
export const STATIC_SECURITY_HEADERS: ReadonlyArray<readonly [string, string]>;
export const FRAME_ANCESTORS: string;
export const HEADERS_BLOCK_START: string;
export const HEADERS_BLOCK_END: string;

export function cspOrigins(env?: Env): {
  api: string | null;
  socket: string | null;
  plausible: string | null;
  reports: string | null;
};

export function buildCsp(options?: {
  env?: Env;
  dev?: boolean;
  nonce?: string;
  scriptHashes?: readonly string[];
  meta?: boolean;
}): string;

export function inlineScriptHashes(html: string): Promise<string[]>;
export function headersFileBlock(): string;
