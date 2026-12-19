// Types for server.mjs (plain JS so node scripts can run it without a build).
export interface FixtureRequest {
  method: string;
  path: string;
  /** The query string, with its ? ('' when none). */
  search: string;
  range: string | null;
  /** Sec-Fetch-Dest: 'video' for the media element, 'empty' for fetch(). */
  dest: string;
  status: number;
  bytes: number;
}
export interface FixtureServer {
  url: string;
  port: number;
  requests: FixtureRequest[];
  /** Moves the /roll/index.m3u8 live window forward by `n` 4 s segments; returns its new first sequence number. */
  roll(n?: number): number;
  /** Queues the next answers to /roll/chunks.m3u8?v=<variant>: an HTTP status, or 'empty' for a live playlist with no segment. */
  answerChunks(variant: string, ...answers: (number | 'empty')[]): void;
  resetLog(): void;
  /** Resolves once every response the server has started is finished or closed. */
  idle(): Promise<void>;
  close(): Promise<void>;
}
export interface FixtureServerOptions {
  /** Transform only the first partial response to fetch, leaving video requests alone. */
  firstFetchRange?: import('node:stream').Transform;
  port?: number;
  cors?: boolean;
  /** false: send Access-Control-Allow-Origin but expose only the safelisted response headers. */
  exposeHeaders?: boolean;
  range?: boolean;
  /** Answer this status to script (fetch) requests for /media/ and /big/, but not to the <video> element. */
  refuseFetches?: number;
  root?: string;
  mounts?: Record<string, string>;
}
export const CONTENT_TYPES: Record<string, string>;
export function parseRange(header: string | undefined, size: number): null | 'unsatisfiable' | { start: number; end: number };
export function startFixtureServer(options?: FixtureServerOptions): Promise<FixtureServer>;
