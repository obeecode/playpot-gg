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
  assert.deepEqual(await (await fetch(t.base + "/auth/me", { headers: { cookie } })).json(), { username: "alice" });
  assert.deepEqual(await (await fetch(t.base + "/auth/me")).json(), { username: null });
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
