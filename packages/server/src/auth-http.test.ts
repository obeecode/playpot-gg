import test from "node:test";
import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { EmailAuth } from "./email.ts";
import { Accounts } from "./accounts.ts";
import { authRoute } from "./auth-http.ts";

async function boot() {
  const sent: string[] = [];
  const dir = mkdtempSync(join(tmpdir(), "playpot-authhttp-"));
  const email = new EmailAuth({ dataDir: dir, mailer: { sendCode: async (_t, c) => void sent.push(c) } });
  const accounts = new Accounts({ dataDir: dir, email });
  const srv = createServer((req, res) => {
    let b = "";
    req.on("data", (d) => (b += d));
    req.on("end", () => void authRoute(accounts, req, res, new URL(req.url ?? "/", "http://x").pathname, async () => b, "9.9.9.9"));
  });
  await new Promise<void>((r) => srv.listen(0, r));
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  const post = (p: string, body: unknown, cookie = "", host = "") => fetch(base + p, { method: "POST", body: JSON.stringify(body), headers: { cookie, ...(host ? { host } : {}) } });
  return { sent, srv, base, post };
}

test("sign up by emailed code sets an HttpOnly cookie that /auth/me understands, and logout clears it", async () => {
  const t = await boot();
  const s = await t.post("/auth/signup", { username: "alice", email: "alice@example.com", password: "correct horse" });
  assert.equal(s.status, 200);
  const bad = await t.post("/auth/signup/verify", { email: "alice@example.com", code: "000000" });
  assert.equal(bad.status, 401);
  const ok = await t.post("/auth/signup/verify", { email: "alice@example.com", code: t.sent[0] });
  assert.equal(ok.status, 200);
  const sc = ok.headers.get("set-cookie") ?? "";
  assert.match(sc, /^pp_auth=/);
  assert.match(sc, /HttpOnly/);
  assert.match(sc, /SameSite=Lax/);
  const cookie = sc.split(";")[0];
  assert.deepEqual(await (await fetch(t.base + "/auth/me", { headers: { cookie } })).json(), { username: "alice", wallets: [] });
  assert.deepEqual(await (await fetch(t.base + "/auth/me")).json(), { username: null, wallets: [] });
  const out = await t.post("/auth/logout", {});
  assert.match(out.headers.get("set-cookie") ?? "", /Max-Age=0/);
  t.srv.closeAllConnections(); t.srv.close();
});

function rawPost(base: string, path: string, body: unknown, headers: Record<string, string>): Promise<{ status: number; setCookie: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(base + path);
    const rq = httpRequest({ host: u.hostname, port: u.port, path, method: "POST", headers }, (r) => { r.resume(); r.on("end", () => resolve({ status: r.statusCode ?? 0, setCookie: String(r.headers["set-cookie"] ?? "") })); });
    rq.on("error", reject);
    rq.end(JSON.stringify(body));
  });
}

test("on playpot.gg the cookie covers both sites and is Secure behind https", async () => {
  const t = await boot();
  const h = { host: "app.playpot.gg", "x-forwarded-proto": "https", connection: "close" };
  await rawPost(t.base, "/auth/signup", { username: "bob", email: "bob@example.com", password: "correct horse" }, h);
  const r = await rawPost(t.base, "/auth/signup/verify", { email: "bob@example.com", code: t.sent[0] }, h);
  assert.equal(r.status, 200);
  assert.match(r.setCookie, /Domain=\.playpot\.gg/);
  assert.match(r.setCookie, /Secure/);
  t.srv.closeAllConnections(); t.srv.close();
});

test("login errors do not say whether the account exists, and garbage input is a 400 not a crash", async () => {
  const t = await boot();
  const r = await t.post("/auth/login", { identifier: "nobody", password: "whatever-1" });
  assert.equal(r.status, 401);
  assert.equal((await r.json() as { error: string }).error, "Wrong email, username or password.");
  const g = await fetch(t.base + "/auth/login", { method: "POST", body: "{not json" });
  assert.equal(g.status, 400);
  t.srv.closeAllConnections(); t.srv.close();
});

test("linking a wallet needs a login, a good signature and a fresh timestamp; a wallet cannot be linked twice", async () => {
  const t = await boot2();
  const A = "0x00000000000000000000000000000000000000a1";
  const nowS = Math.floor(Date.now() / 1000);
  const noLogin = await t.post("/auth/wallet", { address: A, issued: nowS, signature: "0xab" });
  assert.equal(noLogin.status, 401);
  const cookie = await t.signup("carol", "carol@example.com");
  const bad = await t.post("/auth/wallet", { address: A, issued: nowS, signature: "0xbad0" }, cookie);
  assert.equal(bad.status, 401, "a signature the wallet did not make");
  const old = await t.post("/auth/wallet", { address: A, issued: nowS - 3600, signature: "0xcafe" }, cookie);
  assert.equal(old.status, 400, "too old");
  const ok = await t.post("/auth/wallet", { address: A, issued: nowS, signature: "0xcafe" }, cookie);
  assert.equal(ok.status, 200);
  assert.deepEqual(((await ok.json()) as { wallets: string[] }).wallets, [A.toLowerCase()]);
  assert.deepEqual(((await (await fetch(t.base + "/auth/me", { headers: { cookie } })).json()) as { wallets: string[] }).wallets, [A.toLowerCase()]);
  const other = await t.signup("dave", "dave@example.com");
  assert.equal((await t.post("/auth/wallet", { address: A, issued: nowS, signature: "0xcafe" }, other)).status, 409, "already linked to carol");
  t.srv.closeAllConnections(); t.srv.close();
});

async function boot2() {
  const sent: string[] = [];
  const dir = mkdtempSync(join(tmpdir(), "playpot-authwallet-"));
  const email = new EmailAuth({ dataDir: dir, mailer: { sendCode: async (_t, c) => void sent.push(c) } });
  const accounts = new Accounts({ dataDir: dir, email });
  const verify = async (_a: string, _t: unknown, sig: string) => sig === "0xcafe";
  const srv = createServer((req, res) => {
    let b = "";
    req.on("data", (d) => (b += d));
    req.on("end", () => void authRoute(accounts, req, res, new URL(req.url ?? "/", "http://x").pathname, async () => b, "9.9.9.9", verify));
  });
  await new Promise<void>((r) => srv.listen(0, r));
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  const post = (p: string, body: unknown, cookie = "") => fetch(base + p, { method: "POST", body: JSON.stringify(body), headers: { cookie } });
  const signup = async (u: string, e: string) => {
    await post("/auth/signup", { username: u, email: e, password: "correct horse" });
    const r = await post("/auth/signup/verify", { email: e, code: sent[sent.length - 1] });
    return (r.headers.get("set-cookie") ?? "").split(";")[0];
  };
  return { srv, base, post, signup };
}
