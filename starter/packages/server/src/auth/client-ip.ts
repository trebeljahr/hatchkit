/**
 * Which address a sign-in request came from.
 *
 * better-auth keys its rate limit on the client address, and it reads that
 * address from request headers only. Its default is `x-forwarded-for`, used
 * only when the header holds exactly one address. Behind Cloudflare and
 * Traefik that header holds two (or the address of a Cloudflare edge), so
 * every visitor lands in one bucket and one person who trips the limit locks
 * sign-in for everybody.
 *
 * Any forwarding header can also be typed by a client. So the address is
 * worked out HERE, from the one thing a client cannot choose — the socket —
 * and handed to better-auth in a header this server always overwrites:
 *
 *   1. The socket peer is a public address: nothing is in front of the app.
 *      That address is the client. Every header is ignored.
 *   2. The socket peer is private or loopback: it is the reverse proxy
 *      (Traefik on the container network). The proxy appends the address it
 *      accepted the connection from as the LAST `x-forwarded-for` entry, so
 *      that entry is the proxy's peer whatever the client sent before it.
 *   3. That entry is a Cloudflare address: the request came through
 *      Cloudflare, which sets `cf-connecting-ip` itself and replaces a
 *      client's value. Only then is `cf-connecting-ip` read.
 *
 * A client that reaches Traefik directly and sends `cf-connecting-ip` gets
 * step 2's answer: its own address. A Cloudflare range missing from the list
 * below degrades to one bucket per Cloudflare edge, never to a header a
 * client controls.
 *
 * Assumes what `app.set("trust proxy", 1)` already assumes: at most ONE proxy
 * of your own between Cloudflare (or the client) and this process. A second
 * one makes step 2 return the first proxy's address; rate limiting then
 * shares a bucket again, and nothing becomes spoofable.
 */

import type { IncomingMessage } from "node:http";
import { BlockList, isIP } from "node:net";

/** The header better-auth reads. Set by {@link stampClientIp} on every auth
 *  request, after removing whatever the client sent under this name. */
export const CLIENT_IP_HEADER = "x-app-client-ip";

/**
 * Cloudflare's published ranges (https://www.cloudflare.com/ips/), as of
 * 2026-10-19. They change rarely. A missing range is safe (see the header);
 * a range that is no longer Cloudflare's would let its new owner choose the
 * address their requests are counted under, so remove what Cloudflare removes.
 */
export const CLOUDFLARE_RANGES: readonly string[] = [
  "173.245.48.0/20",
  "103.21.244.0/22",
  "103.22.200.0/22",
  "103.31.4.0/22",
  "141.101.64.0/18",
  "108.162.192.0/18",
  "190.93.240.0/20",
  "188.114.96.0/20",
  "197.234.240.0/22",
  "198.41.128.0/17",
  "162.158.0.0/15",
  "104.16.0.0/13",
  "104.24.0.0/14",
  "172.64.0.0/13",
  "131.0.72.0/22",
  "2400:cb00::/32",
  "2606:4700::/32",
  "2803:f800::/32",
  "2405:b500::/32",
  "2405:8100::/32",
  "2a06:98c0::/29",
  "2c0f:f248::/32",
];

/** Addresses only a proxy on this host or its container network can have. */
const PROXY_PEER_RANGES: readonly string[] = [
  "127.0.0.0/8",
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "::1/128",
  "fc00::/7",
  "fe80::/10",
];

function blockList(ranges: readonly string[]): BlockList {
  const list = new BlockList();
  for (const range of ranges) {
    const [address, prefix] = range.split("/") as [string, string];
    list.addSubnet(address, Number(prefix), isIP(address) === 6 ? "ipv6" : "ipv4");
  }
  return list;
}

const cloudflare = blockList(CLOUDFLARE_RANGES);
const proxyPeers = blockList(PROXY_PEER_RANGES);

/** A literal address in one spelling, or null. IPv4-mapped IPv6 (what a
 *  dual-stack socket reports for an IPv4 peer) becomes plain IPv4. */
export function normalizeIp(value: string | undefined): string | null {
  const text = (value ?? "").trim();
  if (text.length === 0 || text.length > 64 || text.includes("%")) return null;
  const family = isIP(text);
  if (family === 4) return text;
  if (family !== 6) return null;
  const normalized = new URL(`http://[${text}]/`).hostname.slice(1, -1);
  const mapped = /^::ffff:([a-f0-9]+):([a-f0-9]+)$/.exec(normalized);
  if (!mapped) return normalized;
  const high = Number.parseInt(mapped[1]!, 16);
  const low = Number.parseInt(mapped[2]!, 16);
  return [high >> 8, high & 255, low >> 8, low & 255].join(".");
}

const inList = (list: BlockList, ip: string): boolean =>
  list.check(ip, isIP(ip) === 6 ? "ipv6" : "ipv4");

type HeaderValue = string | string[] | undefined;

/** One header as one string. A header sent twice is joined the way a proxy
 *  joins it, so "the last entry" still means the last one written. */
const headerText = (value: HeaderValue): string =>
  Array.isArray(value) ? value.join(",") : (value ?? "");

/**
 * The client address for one request, or null when the socket has none.
 * Pure: the socket peer and the headers in, an address out.
 */
export function resolveClientIp(
  socketPeer: string | undefined,
  headers: Readonly<Record<string, HeaderValue>>,
): string | null {
  const peer = normalizeIp(socketPeer);
  if (!peer) return null;
  // 1. Nothing in front of the app: no header is believed.
  if (!inList(proxyPeers, peer)) return peer;

  // 2. The entry the proxy itself appended.
  const forwarded = headerText(headers["x-forwarded-for"]);
  if (forwarded.length === 0 || forwarded.length > 4096) return peer;
  const hop = normalizeIp(forwarded.split(",").pop());
  if (!hop) return peer;

  // 3. Cloudflare's own header, only for a request Cloudflare delivered.
  if (inList(cloudflare, hop)) {
    const visitor = headerText(headers["cf-connecting-ip"]);
    return (visitor.includes(",") ? null : normalizeIp(visitor)) ?? hop;
  }
  return hop;
}

/**
 * Write the resolved address onto the request for better-auth to read.
 *
 * The delete is the point: a client that sends this header itself must never
 * have its value reach better-auth, including when no address resolves.
 */
export function stampClientIp(req: IncomingMessage): void {
  delete req.headers[CLIENT_IP_HEADER];
  const ip = resolveClientIp(req.socket.remoteAddress, req.headers);
  if (ip) req.headers[CLIENT_IP_HEADER] = ip;
}

/**
 * better-auth's `advanced.ipAddress`. One header, which only
 * {@link stampClientIp} writes. A request that never passed through it (a
 * server-side `auth.api.*` call) has no address and is not rate limited by
 * address at all.
 */
export const AUTH_IP_ADDRESS_OPTIONS = {
  ipAddressHeaders: [CLIENT_IP_HEADER],
};
