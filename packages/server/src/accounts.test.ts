import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EmailAuth, type Mailer } from "./email.ts";
import { Accounts, passwordProblem } from "./accounts.ts";

function setup() {
  const sent: Array<{ to: string; code: string }> = [];
  let now = 1_000_000;
  const mailer: Mailer = { sendCode: async (to, code) => void sent.push({ to, code }) };
  const dir = mkdtempSync(join(tmpdir(), "playpot-acct-"));
  let n = 0;
  const make = () => {
    const email = new EmailAuth({ dataDir: dir, mailer, now: () => now, makeCode: () => String(100000 + n++) });
    return new Accounts({ dataDir: dir, email, now: () => now });
  };
  return { acc: make(), remake: make, sent, dir, tick: (ms: number) => (now += ms) };
}
async function signUp(s: ReturnType<typeof setup>, user = "alice", mail = "alice@example.com", pw = "correct horse") {
  assert.equal(await s.acc.signupStart(user, mail, pw, "1.1.1.1"), "sent");
  const r = s.acc.signupFinish(mail, s.sent[s.sent.length - 1].code);
  assert.equal(r.ok, true);
  return r;
}

test("sign up needs the emailed code, then the account works and signs in", async () => {
  const s = setup();
  const r = await signUp(s);
  assert.equal(r.ok && r.username, "alice");
  assert.equal(s.acc.whoami(r.ok ? r.token : "")?.username, "alice");
  const l = await s.acc.login("alice@example.com", "correct horse", "1.1.1.1");
  assert.equal(l.ok, true);
  assert.equal((await s.acc.login("ALICE", "correct horse", "1.1.1.1")).ok, true, "the username works too, in any case");
});

test("no account exists until the code is right", async () => {
  const s = setup();
  await s.acc.signupStart("alice", "alice@example.com", "correct horse", "1.1.1.1");
  assert.deepEqual(s.acc.signupFinish("alice@example.com", "000000"), { ok: false, reason: "wrong" });
  assert.equal((await s.acc.login("alice", "correct horse", "1.1.1.1")).ok, false);
});

test("bad names, addresses and weak passwords are refused before any email is sent", async () => {
  const s = setup();
  assert.equal(await s.acc.signupStart("a", "a@b.co", "correct horse", "i"), "bad-username");
  assert.equal(await s.acc.signupStart("alice", "nope", "correct horse", "i"), "bad-email");
  assert.equal(await s.acc.signupStart("alice", "a@b.co", "short", "i"), "weak-password");
  assert.equal(await s.acc.signupStart("alice", "a@b.co", "password", "i"), "weak-password");
  assert.equal(s.sent.length, 0);
  assert.ok(passwordProblem("alice1234", "alice1234"));
});

test("a taken username or email is refused", async () => {
  const s = setup();
  await signUp(s);
  assert.equal(await s.acc.signupStart("ALICE", "other@example.com", "correct horse", "i"), "username-taken");
  assert.equal(await s.acc.signupStart("bob", "Alice@Example.com", "correct horse", "i"), "email-taken");
});

test("a wrong password is refused, five wrong tries lock the account, and the right one is refused while locked", async () => {
  const s = setup();
  await signUp(s);
  for (let i = 0; i < 4; i++) assert.deepEqual(await s.acc.login("alice", "wrong-pass-1", "1.1.1.1"), { ok: false, reason: "wrong" });
  assert.deepEqual(await s.acc.login("alice", "wrong-pass-1", "1.1.1.1"), { ok: false, reason: "locked" });
  assert.deepEqual(await s.acc.login("alice", "correct horse", "1.1.1.1"), { ok: false, reason: "locked" });
  s.tick(16 * 60_000);
  assert.equal((await s.acc.login("alice", "correct horse", "1.1.1.1")).ok, true, "the lock ends after 15 minutes");
});

test("an unknown account gives the same answer as a wrong password", async () => {
  const s = setup();
  assert.deepEqual(await s.acc.login("nobody", "whatever-1", "1.1.1.1"), { ok: false, reason: "wrong" });
});

test("forgot password: the code sets a new password, and old sign-ins stop working", async () => {
  const s = setup();
  const r = await signUp(s);
  const old = r.ok ? r.token : "";
  assert.equal(await s.acc.resetStart("alice@example.com", "1.1.1.1"), "sent");
  s.tick(30_000);
  const code = s.sent[s.sent.length - 1].code;
  assert.deepEqual(await s.acc.resetFinish("alice@example.com", code, "short"), { ok: false, reason: "weak-password" });
  const f = await s.acc.resetFinish("alice@example.com", code, "a brand new pass");
  assert.equal(f.ok, true);
  assert.equal(s.acc.whoami(old), undefined, "the old sign-in is ended");
  assert.equal(s.acc.whoami(f.ok ? f.token : "")?.username, "alice");
  assert.equal((await s.acc.login("alice", "correct horse", "1.1.1.1")).ok, false);
  assert.equal((await s.acc.login("alice", "a brand new pass", "1.1.1.1")).ok, true);
});

test("forgot password for an address with no account says sent but emails nothing", async () => {
  const s = setup();
  assert.equal(await s.acc.resetStart("ghost@example.com", "1.1.1.1"), "sent");
  assert.equal(s.sent.length, 0);
});

test("a forged or expired sign-in cookie is refused", async () => {
  const s = setup();
  const r = await signUp(s);
  const t = r.ok ? r.token : "";
  assert.equal(s.acc.whoami(t.slice(0, -1) + (t.endsWith("0") ? "1" : "0")), undefined);
  assert.equal(s.acc.whoami("garbage"), undefined);
  s.tick(31 * 86_400_000);
  assert.equal(s.acc.whoami(t), undefined);
});

test("accounts survive a restart, and no password or address is stored in clear", async () => {
  const s = setup();
  await signUp(s);
  const again = s.remake();
  assert.equal((await again.login("alice", "correct horse", "1.1.1.1")).ok, true);
  const file = readFileSync(join(s.dir, "accounts.jsonl"), "utf8");
  assert.ok(!file.includes("correct horse") && !file.includes("alice@example.com"));
});
