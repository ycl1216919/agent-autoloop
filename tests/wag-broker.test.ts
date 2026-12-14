// Failure modes: a grant is accepted with the wrong media type, a forged or tampered signature, a key named by the
// token itself, the wrong audience, an expired or future-dated lifetime, another tenant's registration, or a replayed
// jti; a display nickname changes who the caller is; an exchanged token is not bound to the requested resource or comes
// with a refresh token; a permanent authorization error is retried forever or an outage is escalated to the owner; the
// broker hands the issuer's private key, its path or the grant to the wrapped command, or runs it after a failed
// exchange.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import {
  classifyAuthError,
  createReplayGuard,
  exchangeWag,
  exportJwks,
  generateIssuerKeys,
  mintWag,
  verifyWag,
  type IssuerRegistration,
  type WagClaims,
} from "../examples/recipes/wag-broker/wag.ts";

const broker = join(import.meta.dirname, "../examples/recipes/wag-broker/broker.ts");
const ISSUER = "https://workloads.example.test";
const AUDIENCE = "https://as.example.test";
const RESOURCE = "https://api.example.test/repos";
const ALLOWED_RESOURCES = new Set([
  RESOURCE,
  "https://api.example.test/my%20report",
  "example:",
  "example://[v1.a]/orders",
  "https://api.123/orders",
  "urn:example:orders",
]);
const SUB = "workload:ci-runner";
const HEADER = { typ: "oauth-wag+jwt", alg: "ES256", kid: "key-1" };
const keys = generateIssuerKeys("key-1");
const now = () => Math.floor(Date.now() / 1000);

// A local authorization server: it fetches the issuer's JWKS from where the registration says, verifies the grant
// strictly and issues tokens bound to one resource.
type Mode =
  "normal" | "refresh" | "outage" | "untrusted" | "missing_token_type" | "unsupported_token_type" | "lowercase_bearer";
let mode: Mode = "normal";
let base = "";
const issued = new Map<string, { sub: string; resource: string; scope?: string }>();
const seenRequests: Record<string, string>[] = [];
const guard = createReplayGuard();
const server = createServer(async (req, res) => {
  try {
    await route(req, res);
  } catch (error) {
    json(res, 500, { error: "server_error", error_description: String(error) });
  }
});

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function route(req: IncomingMessage, res: ServerResponse) {
  if (req.url === "/issuer/jwks.json") return json(res, 200, exportJwks(keys));
  if (req.url !== "/token" || req.method !== "POST") return json(res, 404, { error: "not_found" });
  let text = "";
  for await (const chunk of req) text += chunk;
  const form = Object.fromEntries(new URLSearchParams(text));
  seenRequests.push(form);
  if (mode === "outage") return json(res, 503, { error: "temporarily_unavailable" });
  if (form.grant_type !== "urn:ietf:params:oauth:grant-type:jwt-bearer") {
    return json(res, 400, { error: "unsupported_grant_type" });
  }
  const jwks = await (await fetch(`${base}/issuer/jwks.json`)).json();
  const trusted: IssuerRegistration[] = mode === "untrusted" ? [] : [{ issuer: ISSUER, jwks }];
  let claims: WagClaims;
  try {
    claims = verifyWag(form.assertion, trusted, { audience: AUDIENCE, replay: guard }).claims;
  } catch (error) {
    return json(res, 400, { error: "invalid_grant", error_description: (error as Error).message });
  }
  if (!ALLOWED_RESOURCES.has(form.resource)) {
    return json(res, 400, { error: "invalid_target", error_uri: "https://as.example.test/errors#target" });
  }
  const token = randomUUID();
  issued.set(token, { sub: claims.sub, resource: form.resource, scope: form.scope });
  const body: Record<string, unknown> = { access_token: token, expires_in: 300 };
  if (mode === "unsupported_token_type") body.token_type = "DPoP";
  else if (mode === "lowercase_bearer") body.token_type = "bearer";
  else if (mode !== "missing_token_type") body.token_type = "Bearer";
  if (mode === "refresh") body.refresh_token = "long-lived";
  json(res, 200, body);
}

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const registrations: IssuerRegistration[] = [{ issuer: ISSUER, jwks: exportJwks(keys) }];
const mint = (extra: Partial<Parameters<typeof mintWag>[0]> = {}) =>
  mintWag({ keys, iss: ISSUER, sub: SUB, aud: AUDIENCE, scope: "repo:read", ...extra });
const exchange = (resource = RESOURCE, scope?: string, tokenEndpoint = `${base}/token`) =>
  exchangeWag({ tokenEndpoint, assertion: mint(), resource, scope });
const rejects = (jwt: string, code: string, regs = registrations, options = {}) =>
  assert.throws(
    () => verifyWag(jwt, regs, { audience: AUDIENCE, ...options }),
    (error: unknown) => (error as { code?: string }).code === code,
  );

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
function forge(claims: Record<string, unknown>, header: Record<string, unknown> = HEADER, key = keys.privateKey) {
  const input = `${b64(header)}.${b64(claims)}`;
  const signature = sign("sha256", Buffer.from(input), { key, dsaEncoding: "ieee-p1363" }).toString("base64url");
  return `${input}.${signature}`;
}
const goodClaims = () => ({ iss: ISSUER, sub: SUB, aud: AUDIENCE, iat: now(), exp: now() + 300, jti: randomUUID() });

test("an exchanged grant, checked against the fetched JWKS, yields a token bound to one resource", async () => {
  mode = "normal";
  const result = await exchange(RESOURCE, "repo:read");
  assert.ok(result.ok, JSON.stringify(result));
  assert.deepEqual(issued.get(result.accessToken), { sub: SUB, resource: RESOURCE, scope: "repo:read" });
  assert.equal(seenRequests.at(-1)?.resource, RESOURCE);

  assert.deepEqual(await exchange("https://api.example.test/admin"), {
    ok: false,
    action: "ask_owner",
    retryable: false,
    reason: "invalid_target",
    errorUri: "https://as.example.test/errors#target",
  });
});

const UNSAFE_ISSUERS = [
  "http://w.example.test",
  "https://w.example.test/?t=1",
  "https://w.example.test/#x",
  "https:w.example.test",
  "https:///path",
  "https://user:pass@w.example.test",
  "nope",
];

test("minting refuses an unsafe issuer, an empty subject, multi-audience, non-P256 key, a long lifetime and a long nickname", () => {
  for (const iss of UNSAFE_ISSUERS) {
    assert.throws(() => mint({ iss }), /iss/);
  }
  assert.throws(() => mint({ sub: " " }), /sub/);
  assert.throws(() => mint({ aud: "" }), /aud/);
  assert.throws(() => mint({ aud: [AUDIENCE, "https://other.example.test"] as unknown as string }), /aud/);
  const wrongEc = generateKeyPairSync("ec", { namedCurve: "P-384" });
  assert.throws(() => mint({ keys: { kid: "k-384", privateKey: wrongEc.privateKey } }), /P-256/);
  const ed = generateKeyPairSync("ed25519");
  assert.throws(() => mint({ keys: { kid: "k-ed", privateKey: ed.privateKey } }), /P-256/);
  assert.throws(() => mint({ ttlSeconds: 901 }), /ttl/i);
  assert.throws(() => mint({ nickname: "x".repeat(65) }), /nickname/);
  assert.throws(() => mint({ extraClaims: { sub: "workload:admin" } }), /reserved/);
  const parts = mint().split(".").slice(0, 2);
  const [header, payload] = parts.map((part) => JSON.parse(Buffer.from(part, "base64url").toString()));
  assert.deepEqual(header, HEADER);
  assert.equal(payload.exp - payload.iat, 300);
});

test("a grant of another type, algorithm or with a tampered signature is refused", () => {
  assert.ok(
    verifyWag(forge(goodClaims(), { ...HEADER, typ: "application/oauth-wag+jwt" }), registrations, {
      audience: AUDIENCE,
    }),
  );
  assert.ok(
    verifyWag(forge(goodClaims(), { ...HEADER, typ: "Application/OAuth-WAG+JWT" }), registrations, {
      audience: AUDIENCE,
    }),
  );
  assert.ok(verifyWag(forge(goodClaims(), { ...HEADER, typ: "OAUTH-WAG+JWT" }), registrations, { audience: AUDIENCE }));
  rejects(forge(goodClaims(), { ...HEADER, typ: "JWT" }), "invalid_type");
  rejects(forge(goodClaims(), { ...HEADER, typ: "at+jwt" }), "invalid_type");
  rejects(forge(goodClaims(), { ...HEADER, typ: "application/jwt" }), "invalid_type");
  rejects(forge(goodClaims(), { ...HEADER, typ: "text/oauth-wag+jwt" }), "invalid_type");
  rejects(forge(goodClaims(), { ...HEADER, typ: "application/application/oauth-wag+jwt" }), "invalid_type");
  rejects(`${b64({ ...HEADER, alg: "none" })}.${b64(goodClaims())}.`, "invalid_alg");
  const [h, p, s] = mint().split(".");
  rejects(`${h}.${p}.${s.slice(0, 10)}${s[10] === "A" ? "B" : "A"}${s.slice(11)}`, "invalid_signature");
  const changed = b64({ ...JSON.parse(Buffer.from(p, "base64url").toString()), sub: "workload:admin" });
  rejects(`${h}.${changed}.${s}`, "invalid_signature");
});

test("only the registered key verifies: a key or URL carried in the header is ignored", () => {
  const attacker = generateIssuerKeys("key-1");
  const [jwk] = exportJwks(attacker).keys;
  rejects(forge(goodClaims(), { ...HEADER, jwk }, attacker.privateKey), "invalid_signature");
  rejects(forge(goodClaims(), { ...HEADER, jku: `${base}/evil` }, attacker.privateKey), "invalid_signature");
  rejects(forge(goodClaims(), { ...HEADER, kid: "other" }), "unknown_key");
  rejects(mint({ iss: "https://elsewhere.example.test" }), "unknown_issuer");
  for (const iss of UNSAFE_ISSUERS) {
    rejects(forge({ ...goodClaims(), iss }), "invalid_iss");
    rejects(forge({ ...goodClaims(), iss }), "invalid_iss", [{ issuer: iss, jwks: exportJwks(keys) }]);
  }

  const [baseJwk] = exportJwks(keys).keys;
  rejects(mint(), "unknown_key", [{ issuer: ISSUER, jwks: { keys: [{ ...baseJwk, alg: "RS256" }] } }]);
  rejects(mint(), "unknown_key", [{ issuer: ISSUER, jwks: { keys: [{ ...baseJwk, use: "enc" }] } }]);
  rejects(mint(), "unknown_key", [
    { issuer: ISSUER, jwks: { keys: [{ ...baseJwk, use: undefined, key_ops: ["sign"] }] } },
  ]);
  rejects(mint(), "unknown_key", [
    { issuer: ISSUER, jwks: { keys: [{ ...baseJwk, use: undefined, key_ops: ["encrypt"] }] } },
  ]);
  rejects(mint(), "unknown_key", [
    { issuer: ISSUER, jwks: { keys: [{ ...baseJwk, use: "sig", key_ops: ["verify", "encrypt"] }] } },
  ]);
  rejects(mint(), "unknown_key", [
    { issuer: ISSUER, jwks: { keys: [{ ...baseJwk, use: undefined, key_ops: ["verify", "verify"] }] } },
  ]);
  rejects(mint(), "unknown_key", [
    { issuer: ISSUER, jwks: { keys: [{ ...baseJwk, use: undefined, key_ops: ["verify", "encrypt"] }] } },
  ]);
  assert.ok(
    verifyWag(mint(), [{ issuer: ISSUER, jwks: { keys: [{ ...baseJwk, use: undefined, key_ops: ["verify"] }] } }], {
      audience: AUDIENCE,
    }),
  );
  assert.ok(
    verifyWag(mint(), [{ issuer: ISSUER, jwks: { keys: [{ ...baseJwk, use: "enc" }, baseJwk] } }], {
      audience: AUDIENCE,
    }),
  );
});

test("audience, nbf, expiry and issue time are enforced, with the allowed clock skew only", () => {
  rejects(mint({ aud: "https://other-as.example.test" }), "invalid_audience");
  rejects(forge({ ...goodClaims(), aud: [AUDIENCE, "https://other-as.example.test"] }), "invalid_audience");
  const current = now();
  rejects(mint({ now: current - 400 }), "expired");
  rejects(forge({ ...goodClaims(), iat: current - 300, exp: current }), "expired", registrations, { now: current });
  rejects(forge({ ...goodClaims(), iat: current - 330, exp: current - 30 }), "expired", registrations, {
    now: current,
    clockSkewSeconds: 30,
  });
  assert.ok(verifyWag(mint({ now: current - 310 }), registrations, { audience: AUDIENCE, clockSkewSeconds: 30 }));
  rejects(forge({ ...goodClaims(), nbf: current + 60 }), "not_yet_valid", registrations, { now: current });
  assert.ok(
    verifyWag(forge({ ...goodClaims(), nbf: current + 20 }), registrations, {
      audience: AUDIENCE,
      now: current,
      clockSkewSeconds: 30,
    }),
  );
  rejects(forge({ ...goodClaims(), nbf: "soon" }), "malformed");
  rejects(forge({ ...goodClaims(), iat: current + 120, exp: current + 300 }), "invalid_iat");
  rejects(forge({ ...goodClaims(), exp: current + 3600 }), "lifetime_too_long");
});

test("a shared issuer resolves only to the non-nickname tenant the grant names and isolates replay", () => {
  rejects(mint({ nickname: "admin" }), "invalid_registration", [
    { issuer: ISSUER, jwks: exportJwks(keys), tenant: { claim: "nickname", value: "admin" } },
  ]);
  rejects(mint(), "invalid_registration", [
    { issuer: ISSUER, jwks: exportJwks(keys), tenant: { claim: "sub", value: SUB } },
  ]);
  const mixedTenants: IssuerRegistration[] = [
    { issuer: ISSUER, jwks: exportJwks(keys) },
    { issuer: ISSUER, jwks: exportJwks(keys), tenant: { claim: "tenant", value: "acme" } },
  ];
  rejects(mint(), "invalid_registration", mixedTenants);
  rejects(mint({ extraClaims: { tenant: "unknown" } }), "invalid_registration", mixedTenants);
  const mixedNullTenant = [
    { issuer: ISSUER, jwks: exportJwks(keys), tenant: null },
    { issuer: ISSUER, jwks: exportJwks(keys), tenant: { claim: "tenant", value: "acme" } },
  ] as unknown as IssuerRegistration[];
  rejects(mint(), "invalid_registration", mixedNullTenant);
  for (const badTenant of [null, false, "", ["tenant", "acme"]]) {
    rejects(mint(), "invalid_registration", [
      { issuer: ISSUER, jwks: exportJwks(keys), tenant: badTenant },
    ] as unknown as IssuerRegistration[]);
  }
  const tenants: IssuerRegistration[] = [
    { issuer: ISSUER, jwks: exportJwks(keys), tenant: { claim: "tenant", value: "acme" } },
    { issuer: ISSUER, jwks: exportJwks(generateIssuerKeys("key-1")), tenant: { claim: "tenant", value: "globex" } },
  ];
  const acme = verifyWag(mint({ extraClaims: { tenant: "acme" } }), tenants, { audience: AUDIENCE });
  assert.equal(acme.registration, tenants[0]);
  assert.deepEqual(acme.identity, { issuer: ISSUER, subject: SUB, tenant: { claim: "tenant", value: "acme" } });
  rejects(mint({ extraClaims: { tenant: "globex" } }), "invalid_signature", tenants);
  rejects(mint({ extraClaims: { tenant: "initech" } }), "unknown_issuer", tenants);
  rejects(mint(), "unknown_issuer", tenants);

  const sharedReplay = createReplayGuard();
  const sameKeyTenants: IssuerRegistration[] = [
    { issuer: ISSUER, jwks: exportJwks(keys), tenant: { claim: "tenant", value: "acme" } },
    { issuer: ISSUER, jwks: exportJwks(keys), tenant: { claim: "tenant", value: "globex" } },
  ];
  const acmeGrant = mint({ jti: "shared-jti", extraClaims: { tenant: "acme" } });
  const globexGrant = mint({ jti: "shared-jti", extraClaims: { tenant: "globex" } });
  assert.ok(verifyWag(acmeGrant, sameKeyTenants, { audience: AUDIENCE, replay: sharedReplay }));
  assert.ok(verifyWag(globexGrant, sameKeyTenants, { audience: AUDIENCE, replay: sharedReplay }));
  rejects(acmeGrant, "replayed", sameKeyTenants, { replay: sharedReplay });

  const eqBoundaryTenants: IssuerRegistration[] = [
    { issuer: ISSUER, jwks: exportJwks(keys), tenant: { claim: "org", value: "a=b" } },
    { issuer: ISSUER, jwks: exportJwks(keys), tenant: { claim: "org=a", value: "b" } },
  ];
  const eqLeftGrant = mint({ jti: "eq-jti", extraClaims: { org: "a=b" } });
  const eqRightGrant = mint({ jti: "eq-jti", extraClaims: { "org=a": "b" } });
  assert.ok(verifyWag(eqLeftGrant, eqBoundaryTenants, { audience: AUDIENCE, replay: sharedReplay }));
  assert.ok(verifyWag(eqRightGrant, eqBoundaryTenants, { audience: AUDIENCE, replay: sharedReplay }));
  rejects(eqLeftGrant, "replayed", eqBoundaryTenants, { replay: sharedReplay });
  rejects(eqRightGrant, "replayed", eqBoundaryTenants, { replay: sharedReplay });
});

test("a replayed jti from the same issuer is refused", () => {
  const replay = createReplayGuard();
  const jwt = mint();
  assert.ok(verifyWag(jwt, registrations, { audience: AUDIENCE, replay }));
  rejects(jwt, "replayed", registrations, { replay });
});

test("a nickname is display only: it never becomes the identity or reaches the policy", () => {
  const plain = verifyWag(mint(), registrations, { audience: AUDIENCE });
  const named = verifyWag(mint({ nickname: "workload:admin" }), registrations, { audience: AUDIENCE });
  assert.deepEqual(named.identity, plain.identity);
  assert.deepEqual(named.identity, { issuer: ISSUER, subject: SUB });
  assert.equal(named.claims.nickname, "workload:admin");
  rejects(forge({ ...goodClaims(), nickname: "n".repeat(65) }), "invalid_nickname");
});

test("a token response carrying a refresh token is refused", async () => {
  try {
    mode = "refresh";
    const result = await exchange();
    assert.deepEqual(result, { ok: false, action: "ask_owner", retryable: false, reason: "refresh_token_issued" });

    mode = "missing_token_type";
    assert.deepEqual(await exchange(), {
      ok: false,
      action: "ask_owner",
      retryable: false,
      reason: "token response has no token_type",
    });

    mode = "unsupported_token_type";
    assert.deepEqual(await exchange(), {
      ok: false,
      action: "ask_owner",
      retryable: false,
      reason: "unsupported_token_type: DPoP",
    });

    mode = "lowercase_bearer";
    const lower = await exchange();
    assert.ok(lower.ok && lower.tokenType === "Bearer");
  } finally {
    mode = "normal";
  }
});

test("permanent authorization errors go to the owner, outages are retried", async () => {
  for (const error of ["invalid_scope", "invalid_target", "access_denied", "unauthorized_client"]) {
    assert.deepEqual(classifyAuthError(400, { error }), { action: "ask_owner", retryable: false, reason: error });
  }
  assert.equal(classifyAuthError(403, "").action, "ask_owner");
  assert.equal(classifyAuthError(401, JSON.stringify({ error: "invalid_client" })).action, "ask_owner");
  for (const status of [429, 500, 502, 503]) assert.equal(classifyAuthError(status, "").action, "retry");
  assert.equal(classifyAuthError(0, undefined, new Error("ECONNREFUSED")).retryable, true);

  mode = "untrusted";
  const untrusted = await exchange();
  assert.ok(!untrusted.ok && untrusted.action === "ask_owner" && untrusted.reason.startsWith("untrusted_issuer"));
  mode = "outage";
  const outage = await exchange();
  assert.ok(!outage.ok && outage.action === "retry" && outage.retryable);
  mode = "normal";
  const closed = await exchange(RESOURCE, undefined, "http://127.0.0.1:1/token");
  assert.ok(!closed.ok && closed.action === "retry");
  const beforeReject = seenRequests.length;
  for (const badEndpoint of ["http://as.example.test/token", "https:as.example.test/token", "https:///token"]) {
    await assert.rejects(exchange(RESOURCE, undefined, badEndpoint), /https/);
  }
  for (const bad of [
    "https://api.example.test/my report",
    "https://api.example.test/100%zz",
    "https://api.example.test/repos#frag",
    "https://[::1::2]/orders",
    "not-a-uri",
  ]) {
    await assert.rejects(exchange(bad), /resource/);
  }
  assert.equal(seenRequests.length, beforeReject);
  for (const valid of [
    "https://api.example.test/my%20report",
    "example:",
    "example://[v1.a]/orders",
    "https://api.123/orders",
    "urn:example:orders",
  ]) {
    const res = await exchange(valid);
    assert.ok(res.ok, valid);
    assert.equal(seenRequests.at(-1)?.resource, valid);
  }
});

function runBroker(env: Record<string, string>, command: string[]) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, [broker, "--", ...command], {
      env: { ...process.env, ...env },
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("the broker hands the command only allowlisted env and the access token from trusted config, never the issuer key", async () => {
  mode = "normal";
  const dir = mkdtempSync(join(tmpdir(), "autoloop-wag-broker-"));
  try {
    writeFileSync(join(dir, "issuer.pem"), keys.privateKey.export({ type: "pkcs8", format: "pem" }));
    const config = join(dir, "broker.json");
    writeFileSync(
      config,
      JSON.stringify({
        issuer: ISSUER,
        kid: "key-1",
        privateKeyFile: "issuer.pem",
        subject: SUB,
        audience: AUDIENCE,
        tokenEndpoint: `${base}/token`,
        resource: RESOURCE,
        scope: "repo:read",
        passEnv: ["ALLOWED_FLAG"],
        scrubEnv: ["SIGNING_KEY_PATH"],
      }),
    );
    // Look-alike and unlisted parent secrets: the broker must drop them unless explicitly allowlisted.
    const env = {
      WAG_BROKER_CONFIG: config,
      SIGNING_KEY_PATH: join(dir, "issuer.pem"),
      UNLISTED_PARENT_SECRET: "must-not-leak",
      ALLOWED_FLAG: "keep-me",
      WAG_SUBJECT: "workload:admin",
      WAG_SCOPE: "repo:admin",
    };
    const run = await runBroker(env, [process.execPath, "-e", "process.stdout.write(JSON.stringify(process.env))"]);
    assert.equal(run.code, 0, run.stderr);
    const childEnv = JSON.parse(run.stdout) as Record<string, string>;
    assert.deepEqual(issued.get(childEnv.WAG_ACCESS_TOKEN), { sub: SUB, resource: RESOURCE, scope: "repo:read" });
    assert.equal(childEnv.WAG_BROKER_CONFIG, undefined);
    assert.equal(childEnv.SIGNING_KEY_PATH, undefined);
    assert.equal(childEnv.UNLISTED_PARENT_SECRET, undefined);
    assert.equal(childEnv.WAG_SUBJECT, undefined);
    assert.equal(childEnv.WAG_SCOPE, undefined);
    assert.equal(childEnv.ALLOWED_FLAG, "keep-me");
    const text = JSON.stringify(childEnv);
    assert.ok(!text.includes("PRIVATE KEY") && !text.includes("issuer.pem"));
    assert.ok(!text.includes(seenRequests.at(-1)!.assertion), "the grant itself stays with the broker");

    mode = "outage";
    const marker = join(dir, "ran");
    const write = `require('fs').writeFileSync(${JSON.stringify(marker)}, '')`;
    const failed = await runBroker(env, [process.execPath, "-e", write]);
    mode = "normal";
    assert.equal(failed.code, 75);
    assert.match(failed.stderr, /"action":"retry"/);
    assert.throws(() => rmSync(marker), /ENOENT/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
