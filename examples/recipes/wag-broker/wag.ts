// Workload Authorization Grant (draft-carleton-workload-authz-grant-02) for a broker outside the hub.
// Node built-ins only: ES256 keys, JWS compact signing and verification, and the RFC 7523 + RFC 8707 token exchange.
import { createPublicKey, generateKeyPairSync, randomUUID, sign, verify, type KeyObject } from "node:crypto";

export interface JsonWebKey {
  kty?: string;
  crv?: string;
  x?: string;
  y?: string;
  kid?: string;
  alg?: string;
  use?: string;
  key_ops?: string[];
  [member: string]: unknown;
}

export const WAG_TYPE = "oauth-wag+jwt";
export const JWT_BEARER = "urn:ietf:params:oauth:grant-type:jwt-bearer";
export const DEFAULT_TTL_SECONDS = 300;
export const MAX_TTL_SECONDS = 900;
const MAX_NICKNAME = 64;
const RESERVED = new Set(["iss", "sub", "aud", "iat", "exp", "nbf", "jti", "scope", "nickname"]);

export class WagError extends Error {
  code: string;
  constructor(code: string, detail: string) {
    super(`${code}: ${detail}`);
    this.code = code;
  }
}

export interface IssuerKeys {
  kid: string;
  privateKey: KeyObject;
  publicKey: KeyObject;
}

export interface Jwks {
  keys: JsonWebKey[];
}

export function generateIssuerKeys(kid: string = randomUUID()): IssuerKeys {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return { kid, privateKey, publicKey };
}

/** Public keys only: whatever is passed, `d` never leaves. */
export function exportJwks(keys: IssuerKeys | IssuerKeys[]): Jwks {
  return {
    keys: [keys].flat().map((entry) => {
      const { kty, crv, x, y } = entry.publicKey.export({ format: "jwk" });
      return { kty, crv, x, y, kid: entry.kid, alg: "ES256", use: "sig" };
    }),
  };
}

export interface WagClaims {
  iss: string;
  sub: string;
  aud: string;
  iat: number;
  exp: number;
  nbf?: number;
  jti: string;
  scope?: string;
  nickname?: string;
  [claim: string]: unknown;
}

export interface MintOptions {
  keys: Pick<IssuerKeys, "kid" | "privateKey">;
  iss: string;
  sub: string;
  aud: string;
  scope?: string;
  nickname?: string;
  ttlSeconds?: number;
  /** Seconds since the epoch; the caller's clock by default. */
  now?: number;
  jti?: string;
  extraClaims?: Record<string, unknown>;
}

const PCHAR = "(?:%[0-9A-Fa-f]{2}|[A-Za-z0-9\\-._~!$&'()*+,;=:@])";
const SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*$/;
const USERINFO_RE = /^(?:%[0-9A-Fa-f]{2}|[A-Za-z0-9\-._~!$&'()*+,;=:])*$/;
const REG_NAME_RE = /^(?:%[0-9A-Fa-f]{2}|[A-Za-z0-9\-._~!$&'()*+,;=])*$/;
const PATH_RE = new RegExp(`^(?:${PCHAR}|/)*$`);
const QUERY_RE = new RegExp(`^(?:${PCHAR}|/|\\?)*$`);
const IPVFUTURE_RE = /^[vV][0-9A-Fa-f]+\.[A-Za-z0-9\-._~!$&'()*+,;=:]+$/;
const DEC = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]\\d|\\d)";
const IPV4 = `${DEC}\\.${DEC}\\.${DEC}\\.${DEC}`;
const H16 = "[0-9A-Fa-f]{1,4}";
const LS32 = `(?:${H16}:${H16}|${IPV4})`;
const IPV6_RE = new RegExp(
  `^(?:` +
    `(?:${H16}:){6}${LS32}|` +
    `::(?:${H16}:){5}${LS32}|` +
    `(?:${H16})?::(?:${H16}:){4}${LS32}|` +
    `(?:(?:${H16}:){0,1}${H16})?::(?:${H16}:){3}${LS32}|` +
    `(?:(?:${H16}:){0,2}${H16})?::(?:${H16}:){2}${LS32}|` +
    `(?:(?:${H16}:){0,3}${H16})?::${H16}:${LS32}|` +
    `(?:(?:${H16}:){0,4}${H16})?::${LS32}|` +
    `(?:(?:${H16}:){0,5}${H16})?::${H16}|` +
    `(?:(?:${H16}:){0,6}${H16})?::` +
    `)$`,
);

function isRfc3986AbsoluteUri(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const colon = raw.indexOf(":");
  if (colon < 1 || !SCHEME_RE.test(raw.slice(0, colon))) return false;
  const rest = raw.slice(colon + 1);
  const q = rest.indexOf("?");
  const hier = q < 0 ? rest : rest.slice(0, q);
  const query = q < 0 ? undefined : rest.slice(q + 1);
  if (query !== undefined && !QUERY_RE.test(query)) return false;
  if (!hier.startsWith("//")) return PATH_RE.test(hier);
  const body = hier.slice(2);
  const slash = body.indexOf("/");
  const authority = slash < 0 ? body : body.slice(0, slash);
  const path = slash < 0 ? "" : body.slice(slash);
  if (!PATH_RE.test(path)) return false;
  const at = authority.indexOf("@");
  const userinfo = at >= 0 ? authority.slice(0, at) : "";
  const hostPort = at >= 0 ? authority.slice(at + 1) : authority;
  if (!USERINFO_RE.test(userinfo)) return false;
  if (hostPort.startsWith("[")) {
    const close = hostPort.indexOf("]");
    if (close < 0) return false;
    const literal = hostPort.slice(1, close);
    const after = hostPort.slice(close + 1);
    if (after && !/^:[0-9]*$/.test(after)) return false;
    return IPVFUTURE_RE.test(literal) || IPV6_RE.test(literal);
  }
  const portSep = hostPort.indexOf(":");
  const host = portSep < 0 ? hostPort : hostPort.slice(0, portSep);
  const port = portSep < 0 ? "" : hostPort.slice(portSep + 1);
  if (!/^[0-9]*$/.test(port)) return false;
  return REG_NAME_RE.test(host);
}

function parseHttpUrl(raw: unknown): URL | null {
  if (!isRfc3986AbsoluteUri(raw)) return null;
  const match = /^https?:\/\/([^/?]*)/i.exec(raw);
  if (!match || !match[1] || match[1].includes("@")) return null;
  const hostPort = match[1];
  const host = hostPort.startsWith("[") ? hostPort.slice(0, hostPort.indexOf("]") + 1) : hostPort.split(":")[0];
  if (!host) return null;
  try {
    const url = new URL(raw);
    return url.hostname ? url : null;
  } catch {
    return null;
  }
}

function checkIssuer(iss: unknown): asserts iss is string {
  const url = parseHttpUrl(iss);
  if (!url || url.protocol !== "https:" || (iss as string).includes("?")) {
    throw new WagError("invalid_iss", "iss must be an https URL without query, fragment or credentials");
  }
}

function checkNickname(nickname: unknown) {
  if (nickname === undefined) return;
  if (typeof nickname !== "string" || [...nickname].length > MAX_NICKNAME) {
    throw new WagError("invalid_nickname", `nickname must be a string of at most ${MAX_NICKNAME} characters`);
  }
}

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

export function mintWag(options: MintOptions): string {
  const { keys, iss, sub, aud, scope, nickname, extraClaims = {} } = options;
  if (
    keys.privateKey.type !== "private" ||
    keys.privateKey.asymmetricKeyType !== "ec" ||
    keys.privateKey.asymmetricKeyDetails?.namedCurve !== "prime256v1"
  ) {
    throw new WagError("invalid_key", "ES256 requires an EC P-256 private key");
  }
  if (typeof keys.kid !== "string" || !keys.kid.trim()) {
    throw new WagError("invalid_key", "kid must be a non-empty string");
  }
  checkIssuer(iss);
  if (typeof sub !== "string" || !sub.trim()) {
    throw new WagError("invalid_sub", "sub must be a non-empty opaque string");
  }
  if (typeof aud !== "string" || !aud.trim()) {
    throw new WagError("invalid_aud", "aud must be a single non-empty string");
  }
  const ttl = options.ttlSeconds ?? DEFAULT_TTL_SECONDS;
  if (!Number.isInteger(ttl) || ttl <= 0 || ttl > MAX_TTL_SECONDS) {
    throw new WagError("invalid_ttl", `ttl must be a whole number of seconds between 1 and ${MAX_TTL_SECONDS}`);
  }
  if (scope !== undefined && (typeof scope !== "string" || !scope.trim())) {
    throw new WagError("invalid_scope", "scope must be a non-empty string");
  }
  checkNickname(nickname);
  for (const name of Object.keys(extraClaims)) {
    if (RESERVED.has(name)) throw new WagError("reserved_claim", `extra claim ${name} is reserved`);
  }
  const iat = options.now ?? Math.floor(Date.now() / 1000);
  const claims: WagClaims = {
    ...extraClaims,
    iss,
    sub,
    aud,
    iat,
    exp: iat + ttl,
    jti: options.jti ?? randomUUID(),
    ...(scope === undefined ? {} : { scope }),
    ...(nickname === undefined ? {} : { nickname }),
  };
  const input = `${b64({ typ: WAG_TYPE, alg: "ES256", kid: keys.kid })}.${b64(claims)}`;
  const signature = sign("sha256", Buffer.from(input), { key: keys.privateKey, dsaEncoding: "ieee-p1363" });
  return `${input}.${signature.toString("base64url")}`;
}

export interface IssuerRegistration {
  issuer: string;
  jwks: Jwks;
  /** Several tenants may share one issuer; the grant must carry this claim with this value. */
  tenant?: { claim: string; value: string };
}

export interface ReplayGuard {
  /** Records a registration-scoped (scope, jti) until exp; false when already seen. */
  remember(scope: string, jti: string, exp: number, now: number): boolean;
}

export function createReplayGuard(): ReplayGuard {
  const seen = new Map<string, number>();
  return {
    remember(scope, jti, exp, now) {
      for (const [key, until] of seen) if (until <= now) seen.delete(key);
      const key = JSON.stringify([scope, jti]);
      if (seen.has(key)) return false;
      seen.set(key, exp);
      return true;
    },
  };
}

export interface VerifyOptions {
  audience: string;
  now?: number;
  clockSkewSeconds?: number;
  maxTtlSeconds?: number;
  replay?: ReplayGuard;
}

export interface VerifiedWag {
  /** Who the caller is. Built from registered issuer/tenant and sub only: nickname is display text and never part of it. */
  identity: { issuer: string; subject: string; tenant?: { claim: string; value: string } };
  claims: WagClaims;
  registration: IssuerRegistration;
}

const SEGMENT = /^[A-Za-z0-9_-]*$/;

function decode(segment: string, what: string): Record<string, unknown> {
  try {
    const value = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch {}
  throw new WagError("malformed", `${what} is not a JSON object`);
}

const ofTenant = (entry: IssuerRegistration, claims: WagClaims) =>
  entry.tenant === undefined ||
  (Object.hasOwn(claims, entry.tenant.claim) && claims[entry.tenant.claim] === entry.tenant.value);

function isWagType(typ: unknown): boolean {
  if (typeof typ !== "string") return false;
  const normalized = typ.toLowerCase();
  return normalized === WAG_TYPE || normalized === `application/${WAG_TYPE}`;
}

function isVerifyJwk(jwk: JsonWebKey): boolean {
  if (!jwk || typeof jwk !== "object" || Array.isArray(jwk)) return false;
  if (jwk.kty !== "EC" || jwk.crv !== "P-256") return false;
  if (typeof jwk.x !== "string" || !jwk.x || typeof jwk.y !== "string" || !jwk.y) return false;
  if (jwk.alg !== undefined && jwk.alg !== "ES256") return false;
  if (jwk.use !== undefined && jwk.use !== "sig") return false;
  if (jwk.key_ops !== undefined) {
    if (!Array.isArray(jwk.key_ops) || !jwk.key_ops.every((op) => typeof op === "string")) return false;
    if (new Set(jwk.key_ops).size !== jwk.key_ops.length) return false;
    if (!jwk.key_ops.includes("verify")) return false;
    if (jwk.key_ops.some((op) => op !== "verify" && op !== "sign")) return false;
  }
  return true;
}

export function verifyWag(jwt: string, registrations: IssuerRegistration[], options: VerifyOptions): VerifiedWag {
  if (!Array.isArray(registrations)) {
    throw new WagError("invalid_registration", "registrations must be an array");
  }
  const issuerModes = new Map<string, boolean>();
  for (const entry of registrations) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new WagError("invalid_registration", "issuer registration must be an object");
    }
    checkIssuer(entry.issuer);
    if (!entry.jwks || typeof entry.jwks !== "object" || !Array.isArray(entry.jwks.keys)) {
      throw new WagError("invalid_registration", "issuer registration must include a JWKS key array");
    }
    const hasTenant = entry.tenant !== undefined;
    if (hasTenant) {
      if (
        !entry.tenant ||
        typeof entry.tenant !== "object" ||
        Array.isArray(entry.tenant) ||
        typeof entry.tenant.claim !== "string" ||
        !entry.tenant.claim.trim() ||
        RESERVED.has(entry.tenant.claim) ||
        typeof entry.tenant.value !== "string" ||
        !entry.tenant.value.trim()
      ) {
        throw new WagError("invalid_registration", "tenant registration must use a non-empty non-reserved claim");
      }
    }
    const priorMode = issuerModes.get(entry.issuer);
    if (priorMode !== undefined && priorMode !== hasTenant) {
      throw new WagError("invalid_registration", "shared issuer cannot mix tenant-scoped and unscoped registrations");
    }
    issuerModes.set(entry.issuer, hasTenant);
  }
  const parts = typeof jwt === "string" ? jwt.split(".") : [];
  if (parts.length !== 3 || !parts.every((part) => SEGMENT.test(part))) {
    throw new WagError("malformed", "not a compact JWS");
  }
  const [rawHeader, rawClaims, rawSignature] = parts;
  const header = decode(rawHeader, "header");
  if (!isWagType(header.typ)) throw new WagError("invalid_type", `typ must be ${WAG_TYPE}`);
  if (header.alg !== "ES256") throw new WagError("invalid_alg", "alg must be ES256");
  if (header.crit !== undefined) throw new WagError("unsupported_crit", "no critical header extension is understood");
  const claims = decode(rawClaims, "claims") as WagClaims;
  checkIssuer(claims.iss);

  // The issuer is chosen by registration only; jwk, jku, x5u or x5c in the header are never consulted.
  const matches = registrations.filter((entry) => entry.issuer === claims.iss && ofTenant(entry, claims));
  if (matches.length !== 1) {
    throw new WagError("unknown_issuer", matches.length ? "issuer registration is ambiguous" : "issuer is not trusted");
  }
  const [registration] = matches;
  if (typeof header.kid !== "string" || !header.kid) {
    throw new WagError("unknown_key", "kid is required");
  }
  const matchingKeys = registration.jwks.keys.filter((key) => isVerifyJwk(key) && key.kid === header.kid);
  if (matchingKeys.length !== 1) {
    throw new WagError(
      "unknown_key",
      matchingKeys.length
        ? "kid matches multiple ES256 verification keys"
        : "kid is not a registered ES256 verification key",
    );
  }
  const [jwk] = matchingKeys;
  const signature = Buffer.from(rawSignature, "base64url");
  let key: KeyObject;
  try {
    key = createPublicKey({ key: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y }, format: "jwk" });
  } catch {
    throw new WagError("unknown_key", "registered JWK is not a valid P-256 public key");
  }
  const signed = Buffer.from(`${rawHeader}.${rawClaims}`);
  if (signature.length !== 64 || !verify("sha256", signed, { key, dsaEncoding: "ieee-p1363" }, signature)) {
    throw new WagError("invalid_signature", "signature does not verify with the registered key");
  }

  if (typeof claims.sub !== "string" || !claims.sub.trim()) throw new WagError("invalid_sub", "sub is missing");
  if (typeof claims.aud !== "string" || claims.aud !== options.audience) {
    throw new WagError("invalid_audience", "aud does not name us");
  }
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const skew = options.clockSkewSeconds ?? 0;
  if (!Number.isFinite(claims.exp) || !Number.isFinite(claims.iat)) {
    throw new WagError("malformed", "exp and iat are required");
  }
  if (claims.nbf !== undefined) {
    if (!Number.isFinite(claims.nbf)) throw new WagError("malformed", "nbf must be a finite number");
    if (now + skew < claims.nbf) throw new WagError("not_yet_valid", "grant is not valid yet");
  }
  if (now >= claims.exp + skew) throw new WagError("expired", "grant has expired");
  if (claims.iat > now + skew) throw new WagError("invalid_iat", "grant is issued in the future");
  if (claims.exp <= claims.iat) throw new WagError("malformed", "exp must be after iat");
  if (claims.exp - claims.iat > (options.maxTtlSeconds ?? MAX_TTL_SECONDS)) {
    throw new WagError("lifetime_too_long", "grant lives longer than allowed");
  }
  if (typeof claims.jti !== "string" || !claims.jti.trim()) throw new WagError("malformed", "jti is required");
  if (claims.scope !== undefined && (typeof claims.scope !== "string" || !claims.scope.trim())) {
    throw new WagError("invalid_scope", "scope must be a non-empty string");
  }
  checkNickname(claims.nickname);
  const replayScope = JSON.stringify(
    registration.tenant
      ? [registration.issuer, registration.tenant.claim, registration.tenant.value]
      : [registration.issuer],
  );
  if (options.replay && !options.replay.remember(replayScope, claims.jti, claims.exp + skew, now)) {
    throw new WagError("replayed", "jti was already used by this issuer");
  }
  return {
    identity: {
      issuer: claims.iss,
      subject: claims.sub,
      ...(registration.tenant ? { tenant: { ...registration.tenant } } : {}),
    },
    claims,
    registration,
  };
}

export type AuthFailure = {
  action: "ask_owner" | "retry";
  retryable: boolean;
  reason: string;
  errorUri?: string;
};

const OWNER_ERRORS = new Set(["invalid_scope", "invalid_target", "access_denied", "unauthorized_client"]);

/** Splits token endpoint failures into what a person must fix and what passes by itself. */
export function classifyAuthError(status: number, body: unknown, networkError?: unknown): AuthFailure {
  if (networkError !== undefined) {
    return { action: "retry", retryable: true, reason: `network: ${(networkError as Error)?.message ?? networkError}` };
  }
  if (status === 429 || status >= 500) return { action: "retry", retryable: true, reason: `http_${status}` };
  let value = body;
  if (typeof body === "string") {
    try {
      value = JSON.parse(body);
    } catch {}
  }
  const parsed: Record<string, unknown> = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const error = typeof parsed.error === "string" ? parsed.error : "";
  const description = typeof parsed.error_description === "string" ? parsed.error_description : "";
  const errorUri = typeof parsed.error_uri === "string" ? { errorUri: parsed.error_uri } : {};
  let reason = error || `http_${status}`;
  if (error === "invalid_grant" && /unknown_issuer|untrusted|not trusted/i.test(description)) {
    reason = `untrusted_issuer: ${description}`;
  } else if (!OWNER_ERRORS.has(error) && description) reason = `${reason}: ${description}`;
  // Any other refusal is permanent too: a fresh grant with the same configuration would be refused again.
  return { action: "ask_owner", retryable: false, reason, ...errorUri };
}

export interface ExchangeOptions {
  tokenEndpoint: string;
  assertion: string;
  resource: string;
  scope?: string;
  timeoutMs?: number;
}

export type ExchangeResult =
  | { ok: true; accessToken: string; tokenType: string; expiresIn?: number; scope?: string }
  | ({ ok: false } & AuthFailure);

function checkEndpoint(raw: string) {
  const url = parseHttpUrl(raw);
  const loopback = url !== null && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  if (!url || (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))) {
    throw new WagError("invalid_endpoint", "token endpoint must use https (plain http only on loopback)");
  }
}

function checkResource(raw: string) {
  if (!isRfc3986AbsoluteUri(raw)) {
    throw new WagError("invalid_resource", "resource must be an absolute URI without a fragment");
  }
}

export async function exchangeWag(options: ExchangeOptions): Promise<ExchangeResult> {
  checkEndpoint(options.tokenEndpoint);
  checkResource(options.resource);
  const { assertion, resource } = options;
  const form = new URLSearchParams({ grant_type: JWT_BEARER, assertion, resource });
  if (options.scope) form.set("scope", options.scope);
  let response: Response;
  let text: string;
  try {
    response = await fetch(options.tokenEndpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: form,
      redirect: "error",
      signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
    });
    text = await response.text();
  } catch (error) {
    return { ok: false, ...classifyAuthError(0, undefined, error) };
  }
  if (!response.ok) return { ok: false, ...classifyAuthError(response.status, text) };
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, action: "ask_owner", retryable: false, reason: "token response is not a JSON object" };
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return { ok: false, action: "retry", retryable: true, reason: "token response is not JSON" };
  }
  // The draft forbids refresh tokens for this grant: a long-lived credential would outlive the workload's proof.
  if (body.refresh_token !== undefined) {
    return { ok: false, action: "ask_owner", retryable: false, reason: "refresh_token_issued" };
  }
  if (typeof body.access_token !== "string" || !body.access_token) {
    return { ok: false, action: "ask_owner", retryable: false, reason: "token response has no access_token" };
  }
  if (typeof body.token_type !== "string" || !body.token_type) {
    return { ok: false, action: "ask_owner", retryable: false, reason: "token response has no token_type" };
  }
  if (body.token_type.toLowerCase() !== "bearer") {
    return {
      ok: false,
      action: "ask_owner",
      retryable: false,
      reason: `unsupported_token_type: ${body.token_type}`,
    };
  }
  return {
    ok: true,
    accessToken: body.access_token,
    tokenType: "Bearer",
    ...(typeof body.expires_in === "number" ? { expiresIn: body.expires_in } : {}),
    ...(typeof body.scope === "string" ? { scope: body.scope } : {}),
  };
}
