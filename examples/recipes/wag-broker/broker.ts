#!/usr/bin/env node
// Wraps a command with a short-lived, resource-bound access token obtained through a Workload Authorization Grant.
// Usage: node broker.ts [config.json] -- <command> [args...]   (or set WAG_BROKER_CONFIG)
// Identity, scope and resource come from the local config only; nothing from argv after "--", stdin or event text.
import { spawn } from "node:child_process";
import { createPrivateKey } from "node:crypto";
import { readFileSync, writeSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { exchangeWag, mintWag } from "./wag.ts";

interface BrokerConfig {
  issuer: string;
  kid: string;
  privateKeyFile: string;
  subject: string;
  audience: string;
  tokenEndpoint: string;
  resource: string;
  scope?: string;
  nickname?: string;
  ttlSeconds?: number;
  tokenEnv?: string;
  /** Additional environment variable names explicitly allowed through to the child process. */
  passEnv?: string[];
  /** Extra variable names to drop before the command starts, e.g. where the key lives. */
  scrubEnv?: string[];
}

const BASE_ENV = new Set([
  "PATH",
  "PATHEXT",
  "COMSPEC",
  "SYSTEMROOT",
  "WINDIR",
  "TEMP",
  "TMP",
  "TMPDIR",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "LANG",
  "LC_ALL",
  "TZ",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
]);

// sysexits(3): EX_TEMPFAIL for something that passes by itself, EX_NOPERM for something a person must fix.
const RETRY = 75;
const ASK_OWNER = 77;

function fail(code: number, detail: Record<string, unknown>): never {
  // Synchronous: process.exit would drop a pending write to a pipe on some platforms.
  writeSync(2, `${JSON.stringify({ broker: "wag", ...detail })}\n`);
  process.exit(code);
}

const args = process.argv.slice(2);
const split = args.indexOf("--");
if (split < 0 || split === args.length - 1) {
  fail(64, { error: "usage: broker.ts [config.json] -- <command> [args...]" });
}
const configPath = args.slice(0, split)[0] ?? process.env.WAG_BROKER_CONFIG;
if (!configPath) fail(64, { error: "no config: pass a path or set WAG_BROKER_CONFIG" });
const [command, ...commandArgs] = args.slice(split + 1);

const config = JSON.parse(readFileSync(configPath, "utf8")) as BrokerConfig;
const tokenEnv = config.tokenEnv ?? "WAG_ACCESS_TOKEN";
if (!/^[A-Z_][A-Z0-9_]*$/.test(tokenEnv)) fail(64, { error: "tokenEnv must be an upper-case variable name" });
const privateKey = createPrivateKey(readFileSync(resolve(dirname(configPath), config.privateKeyFile)));

let assertion: string;
try {
  assertion = mintWag({
    keys: { kid: config.kid, privateKey },
    iss: config.issuer,
    sub: config.subject,
    aud: config.audience,
    scope: config.scope,
    nickname: config.nickname,
    ttlSeconds: config.ttlSeconds,
  });
} catch (error) {
  fail(ASK_OWNER, { action: "ask_owner", retryable: false, reason: (error as Error).message });
}

const result = await exchangeWag({
  tokenEndpoint: config.tokenEndpoint,
  assertion,
  resource: config.resource,
  scope: config.scope,
}).catch((error: Error) => fail(ASK_OWNER, { action: "ask_owner", retryable: false, reason: error.message }));
if (!result.ok) {
  const { ok: _, ...failure } = result;
  fail(failure.action === "retry" ? RETRY : ASK_OWNER, failure);
}

// The command gets the exchanged token and an explicit minimal environment allowlist, never unrequested parent secrets.
const allow = new Set([...BASE_ENV, ...(config.passEnv ?? [])].map((name) => name.toUpperCase()));
const scrub = new Set((config.scrubEnv ?? []).map((name) => name.toUpperCase()));
const env: Record<string, string | undefined> = {};
for (const [name, value] of Object.entries(process.env)) {
  const upper = name.toUpperCase();
  if (!allow.has(upper) || upper.startsWith("WAG_BROKER_") || scrub.has(upper)) continue;
  env[name] = value;
}
env[tokenEnv] = result.accessToken;

const child = spawn(command, commandArgs, { stdio: "inherit", env, windowsHide: true });
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => child.kill(signal));
child.on("error", (error) => fail(127, { error: error.message }));
child.on("exit", (code, signal) => process.exit(code ?? (signal ? 128 : 1)));
