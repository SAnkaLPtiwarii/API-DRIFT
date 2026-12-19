import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { config } from "./config.js";

// Outbound HTTP for monitors, with an SSRF guard.
// Monitors call URLs that users type in, so the server must not become a proxy into the
// internal network. The check runs on the *resolved* IP inside the socket's DNS lookup,
// so DNS rebinding (public IP at validation time, private at connect time) doesn't bypass it.

const alwaysBlocked = new net.BlockList();
alwaysBlocked.addSubnet("0.0.0.0", 8, "ipv4");
alwaysBlocked.addSubnet("169.254.0.0", 16, "ipv4"); // link-local incl. cloud metadata 169.254.169.254
alwaysBlocked.addSubnet("224.0.0.0", 4, "ipv4"); // multicast
alwaysBlocked.addSubnet("240.0.0.0", 4, "ipv4"); // reserved + broadcast
alwaysBlocked.addAddress("::", "ipv6");
alwaysBlocked.addSubnet("fe80::", 10, "ipv6");
alwaysBlocked.addSubnet("ff00::", 8, "ipv6");
alwaysBlocked.addAddress("fd00:ec2::254", "ipv6"); // AWS IMDS over IPv6

const privateRanges = new net.BlockList();
privateRanges.addSubnet("10.0.0.0", 8, "ipv4");
privateRanges.addSubnet("172.16.0.0", 12, "ipv4");
privateRanges.addSubnet("192.168.0.0", 16, "ipv4");
privateRanges.addSubnet("127.0.0.0", 8, "ipv4");
privateRanges.addSubnet("100.64.0.0", 10, "ipv4"); // carrier-grade NAT
privateRanges.addAddress("::1", "ipv6");
privateRanges.addSubnet("fc00::", 7, "ipv6");

export class BlockedAddressError extends Error {}

export function checkAddress(address: string, allowPrivate = config.monitorAllowPrivateNetworks): string | null {
  // Unwrap IPv4-mapped IPv6 (::ffff:10.0.0.1) so it can't sneak past the IPv4 rules.
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
  const ip = mapped ?? address;
  const family = net.isIPv4(ip) ? "ipv4" : net.isIPv6(ip) ? "ipv6" : null;
  if (!family) return `"${address}" is not an IP address`;
  if (alwaysBlocked.check(ip, family)) return `${ip} is a link-local, metadata or reserved address`;
  if (!allowPrivate && privateRanges.check(ip, family)) {
    return `${ip} is a private network address (set MONITOR_ALLOW_PRIVATE_NETWORKS=true to allow internal APIs)`;
  }
  return null;
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void;

function guardedLookup(hostname: string, options: dns.LookupOptions, callback: LookupCallback): void {
  dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, "");
    const list = addresses as dns.LookupAddress[];
    for (const entry of list) {
      const reason = checkAddress(entry.address);
      if (reason) return callback(new BlockedAddressError(`Blocked: ${hostname} resolves to ${reason}`), "");
    }
    if (options.all) return callback(null, list);
    callback(null, list[0].address, list[0].family);
  });
}

export type SafeResponse = {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  latencyMs: number;
};

export function validateMonitorUrl(raw: string): URL {
  const url = new URL(raw);
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("Only http and https URLs are allowed.");
  if (url.username || url.password) throw new Error("Put credentials in headers, not in the URL.");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(host)) {
    const reason = checkAddress(host);
    if (reason) throw new BlockedAddressError(`Blocked: ${reason}`);
  }
  return url;
}

export function safeRequest(args: {
  url: string;
  method: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs: number;
  maxBytes?: number;
}): Promise<SafeResponse> {
  const maxBytes = args.maxBytes ?? config.monitorMaxResponseBytes;
  return new Promise((resolve, reject) => {
    let url: URL;
    try {
      url = validateMonitorUrl(args.url);
    } catch (error) {
      return reject(error);
    }

    const started = performance.now();
    const client = url.protocol === "https:" ? https : http;
    const headers: Record<string, string> = {
      "user-agent": "api-drift-detective-monitor/1.0",
      accept: "application/json, */*;q=0.5",
      ...args.headers
    };
    if (args.body !== undefined) {
      headers["content-type"] ??= "application/json";
      headers["content-length"] = String(Buffer.byteLength(args.body));
    }

    const request = client.request(url, {
      method: args.method,
      headers,
      lookup: guardedLookup as unknown as net.LookupFunction,
      // Redirects are not followed: a redirect to an internal host would bypass the guard.
      agent: false
    });

    const timer = setTimeout(() => request.destroy(new Error(`Timed out after ${args.timeoutMs} ms`)), args.timeoutMs);

    request.on("response", (response) => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes) {
          request.destroy(new Error(`Response larger than ${maxBytes} bytes`));
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => {
        clearTimeout(timer);
        resolve({
          status: response.statusCode ?? 0,
          headers: response.headers,
          body: Buffer.concat(chunks),
          latencyMs: Math.round(performance.now() - started)
        });
      });
      response.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
    request.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    request.end(args.body);
  });
}
