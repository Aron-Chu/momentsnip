/**
 * A logging reverse proxy in front of a fixture server. The fixture server's own
 * log cannot tell the page's <video> requests from Momentsnip's fetches (both use
 * Range); this one records Sec-Fetch-Dest ('video' for the media element,
 * 'empty' for fetch()) and can hold fetches, pace them, or drop off the network mid-save.
 */
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { Transform } from 'node:stream';

/** A body rate for fetch() responses: `bytes` every `everyMs`. */
export interface Pace {
  bytes: number;
  everyMs: number;
  /** After this many delayed pieces, pass the remaining bytes through. */
  pieces?: number;
}

export interface ProxyRequest {
  method: string;
  path: string;
  range: string | null;
  /** Sec-Fetch-Dest: 'video' / 'audio' for media elements, 'empty' for fetch(). */
  dest: string;
  status: number;
  /** Body bytes handed to the client. */
  bytes: number;
  /** 'open' until the response ends; 'aborted' when the client or the proxy cut it. */
  state: 'held' | 'open' | 'done' | 'aborted';
}

export interface LoggingProxy {
  url: string;
  port: number;
  requests: ProxyRequest[];
  /** Requests made with fetch() (Sec-Fetch-Dest: empty): Momentsnip's engine, not the player. */
  fetches(): ProxyRequest[];
  /** Hold fetch() requests (not the player's) until release() or kill(). */
  hold(on: boolean): void;
  /**
   * Send the bodies of fetch() requests made from now on at this rate (null: as fast as the link
   * goes). On loopback, kernel socket buffers take megabytes before a client's cancel lands; a
   * paced body makes the bytes sent reflect how soon the client stopped reading.
   */
  pace(rate: Pace | null): void;
  release(): void;
  /** Cut every connection and stop listening: the media origin drops off the network. */
  kill(): Promise<void>;
  close(): Promise<void>;
}

export async function startLoggingProxy(target: string, port = 0): Promise<LoggingProxy> {
  const base = new URL(target);
  const requests: ProxyRequest[] = [];
  const sockets = new Set<Socket>();
  const waiting: (() => void)[] = [];
  let holding = false;
  let pacing: Pace | null = null;

  const server = http.createServer((req, res) => {
    const entry: ProxyRequest = {
      method: req.method ?? 'GET',
      path: new URL(req.url ?? '/', base).pathname,
      range: (req.headers.range as string | undefined) ?? null,
      dest: String(req.headers['sec-fetch-dest'] ?? ''),
      status: 0,
      bytes: 0,
      state: 'open',
    };
    requests.push(entry);
    const rate = entry.dest === 'empty' ? pacing : null;
    const forward = (): void => {
      if (entry.state === 'aborted') return;
      entry.state = 'open';
      let body: NodeJS.ReadableStream & { destroy(): void } | null = null;
      const up = http.request(
        { host: base.hostname, port: base.port, method: req.method, path: req.url, headers: { ...req.headers, host: base.host } },
        (upRes) => {
          entry.status = upRes.statusCode ?? 0;
          res.writeHead(upRes.statusCode ?? 502, upRes.headers);
          body = rate ? upRes.pipe(paced(rate)) : upRes;
          body.on('data', (c: Buffer) => (entry.bytes += c.length));
          body.pipe(res);
          body.on('end', () => {
            if (entry.state === 'open') entry.state = 'done';
          });
        },
      );
      up.on('error', () => res.destroy());
      res.on('close', () => {
        if (entry.state !== 'done') entry.state = 'aborted';
        up.destroy();
        body?.destroy();
      });
      req.pipe(up);
    };
    res.on('close', () => {
      if (entry.state === 'held') entry.state = 'aborted';
    });
    if (holding && entry.dest === 'empty' && req.method !== 'OPTIONS') {
      entry.state = 'held';
      waiting.push(forward);
    } else forward();
  });
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  await new Promise<void>((ok, fail) => {
    server.once('error', fail);
    server.listen(port, '127.0.0.1', () => ok());
  });
  const actual = (server.address() as AddressInfo).port;
  const release = (): void => {
    for (const go of waiting.splice(0)) go();
  };
  const stop = (): Promise<void> =>
    new Promise((ok) => {
      for (const s of sockets) s.destroy();
      server.close(() => ok());
    });

  return {
    url: `http://127.0.0.1:${actual}`,
    port: actual,
    requests,
    fetches: () => requests.filter((r) => r.dest === 'empty' && r.method !== 'OPTIONS'),
    hold(on) {
      holding = on;
      if (!on) release();
    },
    pace(rate) {
      pacing = rate;
    },
    release,
    async kill() {
      holding = false;
      waiting.length = 0;
      await stop();
    },
    close: stop,
  };
}

/** Passes data on in `bytes`-sized pieces, one every `everyMs`. */
export function paced({ bytes, everyMs, pieces = Infinity }: Pace): Transform {
  let sent = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      let at = 0;
      const next = (): void => {
        if (this.destroyed) return;
        if (at >= chunk.length) return done();
        if (sent++ >= pieces) {
          this.push(chunk.subarray(at));
          return done();
        }
        this.push(chunk.subarray(at, at + bytes));
        at += bytes;
        setTimeout(next, everyMs);
      };
      next();
    },
  });
}
