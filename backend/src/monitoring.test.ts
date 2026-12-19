import { test } from "node:test";
import assert from "node:assert/strict";
import { hashPassword, verifyPassword } from "./auth.js";
import { joinUrl, monitorSchema } from "./monitors.js";
import { checkAddress, validateMonitorUrl } from "./safeHttp.js";
import { decrypt, decryptJson, encrypt, encryptJson, maskTarget } from "./secrets.js";

test("SSRF guard always blocks metadata, link-local and reserved addresses", () => {
  for (const ip of ["169.254.169.254", "0.0.0.0", "::ffff:169.254.169.254", "fe80::1", "fd00:ec2::254", "255.255.255.255"]) {
    assert.ok(checkAddress(ip, true), `${ip} should be blocked even when private networks are allowed`);
  }
});

test("SSRF guard blocks private ranges unless allowed", () => {
  for (const ip of ["10.0.0.5", "172.16.3.4", "192.168.1.1", "127.0.0.1", "::1", "::ffff:10.1.2.3", "100.64.0.1", "fd12::1"]) {
    assert.ok(checkAddress(ip, false), `${ip} should be blocked`);
    assert.equal(checkAddress(ip, true), null, `${ip} should be allowed with MONITOR_ALLOW_PRIVATE_NETWORKS`);
  }
  assert.equal(checkAddress("8.8.8.8", false), null);
  assert.equal(checkAddress("2606:4700::1111", false), null);
});

test("monitor URLs: only http(s), no embedded credentials, literal IPs checked", () => {
  assert.throws(() => validateMonitorUrl("file:///etc/passwd"));
  assert.throws(() => validateMonitorUrl("ftp://example.com"));
  assert.throws(() => validateMonitorUrl("https://user:pass@example.com"));
  assert.throws(() => validateMonitorUrl("http://169.254.169.254/latest/meta-data"));
  assert.throws(() => validateMonitorUrl("http://[::ffff:169.254.169.254]/"));
  assert.doesNotThrow(() => validateMonitorUrl("https://api.example.com/v1"));
});

test("joinUrl keeps base path prefixes and avoids double slashes", () => {
  assert.equal(joinUrl("https://x.com/api/", "/vouchers"), "https://x.com/api/vouchers");
  assert.equal(joinUrl("https://x.com", "vouchers?a=1"), "https://x.com/vouchers?a=1");
});

test("secrets round-trip and are tamper-evident", () => {
  const sealed = encrypt("Bearer abc123");
  assert.notEqual(sealed, encrypt("Bearer abc123"), "random IV per encryption");
  assert.equal(decrypt(sealed), "Bearer abc123");
  assert.deepEqual(decryptJson(encryptJson({ "*": { Authorization: "x" } })), { "*": { Authorization: "x" } });
  const [v, iv, tag, data] = sealed.split(".");
  const flipped = Buffer.from(data, "base64");
  flipped[0] ^= 1;
  assert.throws(() => decrypt([v, iv, tag, flipped.toString("base64")].join(".")));
});

test("masked targets don't reveal webhook secrets or full emails", () => {
  assert.equal(maskTarget("https://hooks.slack.com/services/T0/B0/abcdWXYZ"), "hooks.slack.com/…WXYZ");
  assert.equal(maskTarget("alice@example.com, bob@corp.io"), "a***@example.com, b***@corp.io");
});

test("password hashes verify only the right password", async () => {
  const hash = await hashPassword("correct horse battery");
  assert.match(hash, /^scrypt\$/);
  assert.equal(await verifyPassword("correct horse battery", hash), true);
  assert.equal(await verifyPassword("wrong password", hash), false);
  assert.equal(await verifyPassword("anything", "garbage"), false);
});

test("monitor schema: baseline must be an environment, names unique", () => {
  const base = {
    name: "Vouchers",
    service: "voucher-service",
    path: "/vouchers",
    environments: [
      { name: "dev", baseUrl: "https://dev.example.com" },
      { name: "uat", baseUrl: "https://uat.example.com" }
    ],
    baselineEnvironment: "dev"
  };
  const ok = monitorSchema.safeParse(base);
  assert.ok(ok.success);
  assert.equal(ok.data?.method, "GET");
  assert.equal(ok.data?.intervalSeconds, 300);
  assert.equal(monitorSchema.safeParse({ ...base, baselineEnvironment: "prod" }).success, false);
  assert.equal(
    monitorSchema.safeParse({ ...base, environments: [base.environments[0], { ...base.environments[1], name: "dev" }] }).success,
    false
  );
  assert.equal(monitorSchema.safeParse({ ...base, path: "vouchers" }).success, false);
  assert.equal(monitorSchema.safeParse({ ...base, intervalSeconds: 5 }).success, false);
});
