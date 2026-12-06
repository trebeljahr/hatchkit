type Env = Record<string, string | undefined>;

export function routeOf(root: string, file: string): string;
export function withMetaPolicy(html: string, env?: Env): Promise<string | null>;
export function withHeadersBlock(text: string): string;
export function processExport(outDir: string, env?: Env): Promise<{ pages: number; wroteHeaders: boolean }>;
export function processServerBuild(nextDir: string): Promise<{ pages: number; targets: string[] }>;
