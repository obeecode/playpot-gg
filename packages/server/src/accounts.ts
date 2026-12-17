// PlayPot accounts: a username, an email and a password. This is who someone IS on the site; it holds no money and no wallet key.
// A wallet is connected separately, after signing in. The email address is proven with an emailed code (EmailAuth) when the
// account is made and when a password is reset. Passwords are stored only as scrypt hashes. Addresses are stored only as keyed hashes.
import { createHmac, randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { EmailAuth } from "./email.ts";

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number, opts: { N: number; r: number; p: number; maxmem: number }) => Promise<Buffer>;
const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export const SESSION_DAYS = 30;
const MAX_FAILS = 5;
const LOCK_MS = 15 * 60_000;
const PENDING_TTL_MS = 15 * 60_000;

export interface Account {
  id: string;
  ek: string; // keyed hash of the email
  username: string;
  hash: string; // scrypt, "salt:hash" in hex
  ver: number; // bumps on every password change, which ends every other sign-in
  created: number;
  /** Lower-case wallet addresses proven by signature. A wallet belongs to one account only. */
  wallets?: string[];
}

type Line = { t: "new"; a: Account } | { t: "pw"; id: string; hash: string; ver: number } | { t: "wallet"; id: string; address: string };

/** How many wallets one account may link. */
export const MAX_WALLETS = 3;

export type SignupStart = "sent" | "bad-username" | "bad-email" | "weak-password" | "username-taken" | "email-taken" | "limited" | "failed";
export type Signed = { ok: true; token: string; username: string } | { ok: false; reason: "wrong" | "locked" | "limited" };

const USERNAME = /^[A-Za-z0-9_]{3,20}$/;
const emailOk = (e: string) => e.length <= 254 && /^[^@\s]{1,64}@[^@\s.]+(\.[^@\s.]+)+$/.test(e);
/** At least 8 characters, and not just the username or the address. */
export function passwordProblem(pw: unknown, username = "", email = ""): string | undefined {
  if (typeof pw !== "string" || pw.length < 8) return "Your password needs at least 8 characters.";
  if (pw.length > 200) return "That password is too long.";
  const l = pw.toLowerCase();
  if (username && l === username.toLowerCase()) return "Your password cannot be your username.";
  if (email && l === email.toLowerCase()) return "Your password cannot be your email address.";
  if (/^(.)\1+$/.test(pw) || ["password", "12345678", "123456789", "qwertyui", "password1", "iloveyou"].includes(l)) return "That password is too easy to guess.";
  return undefined;
}

export interface AccountsOptions {
  dataDir: string;
  email: EmailAuth;
  now?: () => number;
}

export class Accounts {
  private now: () => number;
  private secret: Buffer;
  private byId = new Map<string, Account>();
  private byEk = new Map<string, string>();
  private byName = new Map<string, string>();
  private byWallet = new Map<string, string>();
  private pending = new Map<string, { username: string; hash: string; expires: number }>();
  private fails = new Map<string, { n: number; until: number }>();
  private hits = new Map<string, number[]>();
  private file: string;
  private o: AccountsOptions;

  constructor(o: AccountsOptions) {
    this.o = o;
    this.now = o.now ?? Date.now;
    mkdirSync(o.dataDir, { recursive: true });
    const secretFile = join(o.dataDir, "auth-secret.key");
    if (!existsSync(secretFile)) writeFileSync(secretFile, randomBytes(32).toString("hex"), { mode: 0o600 });
    this.secret = Buffer.from(readFileSync(secretFile, "utf8").trim(), "hex");
    this.file = join(o.dataDir, "accounts.jsonl");
    if (existsSync(this.file)) {
      for (const raw of readFileSync(this.file, "utf8").split("\n")) {
        if (!raw.trim()) continue;
        try {
          const l = JSON.parse(raw) as Line;
          if (l.t === "new") this.index(l.a);
          else if (l.t === "wallet") this.attach(l.id, l.address);
          else {
            const a = this.byId.get(l.id);
            if (a) { a.hash = l.hash; a.ver = l.ver; }
          }
        } catch {
          /* skip a damaged line */
        }
      }
    }
  }

  private index(a: Account) {
    this.byId.set(a.id, a);
    this.byEk.set(a.ek, a.id);
    this.byName.set(a.username.toLowerCase(), a.id);
  }
  private attach(id: string, address: string) {
    const a = this.byId.get(id);
    if (!a) return;
    a.wallets = [...(a.wallets ?? []), address];
    this.byWallet.set(address, id);
  }
  /** The wallets linked to an account. */
  walletsOf(id: string): string[] {
    return [...(this.byId.get(id)?.wallets ?? [])];
  }
  /** Which account a wallet belongs to, if any. */
  accountOfWallet(address: string): string | undefined {
    return this.byWallet.get(address.toLowerCase());
  }
  /** Links a wallet the caller has already proven they control. One account per wallet, and a few wallets per account. */
  linkWallet(id: string, addressRaw: string): "ok" | "already" | "taken" | "full" | "invalid" {
    if (!/^0x[0-9a-fA-F]{40}$/.test(addressRaw)) return "invalid";
    const address = addressRaw.toLowerCase();
    const a = this.byId.get(id);
    if (!a) return "invalid";
    const owner = this.byWallet.get(address);
    if (owner === id) return "already";
    if (owner) return "taken";
    if ((a.wallets?.length ?? 0) >= MAX_WALLETS) return "full";
    this.attach(id, address);
    this.save({ t: "wallet", id, address });
    return "ok";
  }
  private save(l: Line) {
    appendFileSync(this.file, JSON.stringify(l) + "\n", { mode: 0o600 });
  }
  private within(id: string, max: number, windowMs: number): boolean {
    const t = this.now();
    const recent = (this.hits.get(id) ?? []).filter((x) => t - x < windowMs);
    if (recent.length >= max) return false;
    recent.push(t);
    this.hits.set(id, recent);
    if (this.hits.size > 50_000) this.hits.clear();
    return true;
  }
  private async hash(pw: string): Promise<string> {
    const salt = randomBytes(16);
    return `${salt.toString("hex")}:${(await scrypt(pw, salt, 32, SCRYPT)).toString("hex")}`;
  }
  private async check(pw: string, stored: string): Promise<boolean> {
    const [s, h] = stored.split(":");
    const want = Buffer.from(h, "hex");
    const got = await scrypt(pw, Buffer.from(s, "hex"), 32, SCRYPT);
    return want.length === got.length && timingSafeEqual(want, got);
  }

  // ----- sign-in tokens (stateless, signed; a password change ends them) -----
  private sign(a: Account): string {
    const exp = this.now() + SESSION_DAYS * 86_400_000;
    const body = `${a.id}.${a.ver}.${exp}`;
    return `${body}.${createHmac("sha256", this.secret).update(body).digest("hex")}`;
  }
  /** Who a cookie value belongs to, or undefined. */
  whoami(token: unknown): { id: string; username: string } | undefined {
    if (typeof token !== "string" || token.length > 200) return undefined;
    const p = token.split(".");
    if (p.length !== 4) return undefined;
    const body = p.slice(0, 3).join(".");
    const want = createHmac("sha256", this.secret).update(body).digest();
    let got: Buffer;
    try { got = Buffer.from(p[3], "hex"); } catch { return undefined; }
    if (got.length !== want.length || !timingSafeEqual(got, want)) return undefined;
    const a = this.byId.get(p[0]);
    if (!a || a.ver !== Number(p[1]) || this.now() > Number(p[2])) return undefined;
    return { id: a.id, username: a.username };
  }

  // ----- sign up -----
  async signupStart(usernameRaw: unknown, emailRaw: unknown, password: unknown, ip: string): Promise<SignupStart> {
    const username = typeof usernameRaw === "string" ? usernameRaw.trim() : "";
    const email = typeof emailRaw === "string" ? emailRaw.trim().toLowerCase() : "";
    if (!USERNAME.test(username)) return "bad-username";
    if (!emailOk(email)) return "bad-email";
    if (passwordProblem(password, username, email)) return "weak-password";
    if (!this.within(`s:${ip}`, 10, 3_600_000)) return "limited";
    const ek = this.o.email.emailKey(email);
    if (this.byEk.has(ek)) return "email-taken";
    if (this.byName.has(username.toLowerCase())) return "username-taken";
    const sent = await this.o.email.start(email, ip);
    if (sent === "invalid") return "bad-email";
    if (sent === "limited") return "limited";
    if (sent === "failed") return "failed";
    this.pending.set(ek, { username, hash: await this.hash(password as string), expires: this.now() + PENDING_TTL_MS });
    if (this.pending.size > 20_000) this.pending.clear();
    return "sent";
  }

  /** The emailed code makes the account and signs it in. */
  signupFinish(emailRaw: unknown, code: unknown): Signed | { ok: false; reason: "expired" | "username-taken" | "email-taken" } {
    const email = typeof emailRaw === "string" ? emailRaw.trim().toLowerCase() : "";
    const ek = this.o.email.emailKey(email);
    const p = this.pending.get(ek);
    if (!p || this.now() > p.expires) { this.pending.delete(ek); return { ok: false, reason: "expired" }; }
    const v = this.o.email.verify(email, code);
    if (!v.ok) return { ok: false, reason: v.reason };
    this.pending.delete(ek);
    if (this.byEk.has(ek)) return { ok: false, reason: "email-taken" };
    if (this.byName.has(p.username.toLowerCase())) return { ok: false, reason: "username-taken" };
    const a: Account = { id: randomBytes(12).toString("hex"), ek, username: p.username, hash: p.hash, ver: 1, created: this.now() };
    this.index(a);
    this.save({ t: "new", a });
    return { ok: true, token: this.sign(a), username: a.username };
  }

  // ----- sign in -----
  async login(identifier: unknown, password: unknown, ip: string): Promise<Signed> {
    const id = typeof identifier === "string" ? identifier.trim().toLowerCase() : "";
    if (!id || typeof password !== "string" || password.length > 200) return { ok: false, reason: "wrong" };
    if (!this.within(`l:${ip}`, 40, 3_600_000)) return { ok: false, reason: "limited" };
    const aid = id.includes("@") ? this.byEk.get(this.o.email.emailKey(id)) : this.byName.get(id);
    const a = aid ? this.byId.get(aid) : undefined;
    const lockKey = a ? a.id : `x:${id}`;
    const f = this.fails.get(lockKey);
    if (f && f.n >= MAX_FAILS && this.now() < f.until) return { ok: false, reason: "locked" };
    // Unknown accounts cost the same time as wrong passwords, so the answer does not reveal which exist.
    const ok = a ? await this.check(password, a.hash) : (await this.check(password, `${"00".repeat(16)}:${"00".repeat(32)}`), false);
    if (!ok || !a) {
      const n = (f && this.now() < f.until ? f.n : 0) + 1;
      this.fails.set(lockKey, { n, until: this.now() + LOCK_MS });
      if (this.fails.size > 50_000) this.fails.clear();
      return { ok: false, reason: n >= MAX_FAILS ? "locked" : "wrong" };
    }
    this.fails.delete(lockKey);
    return { ok: true, token: this.sign(a), username: a.username };
  }

  // ----- forgot password -----
  /** Always answers "sent" for a well-formed address, so it does not reveal who has an account. */
  async resetStart(emailRaw: unknown, ip: string): Promise<"sent" | "bad-email" | "limited" | "failed"> {
    const email = typeof emailRaw === "string" ? emailRaw.trim().toLowerCase() : "";
    if (!emailOk(email)) return "bad-email";
    if (!this.within(`r:${ip}`, 10, 3_600_000)) return "limited";
    if (!this.byEk.has(this.o.email.emailKey(email))) return "sent";
    const r = await this.o.email.start(email, ip);
    return r === "sent" ? "sent" : r === "limited" ? "limited" : r === "invalid" ? "bad-email" : "failed";
  }

  async resetFinish(emailRaw: unknown, code: unknown, password: unknown): Promise<Signed | { ok: false; reason: "weak-password" }> {
    const email = typeof emailRaw === "string" ? emailRaw.trim().toLowerCase() : "";
    const a = this.byId.get(this.byEk.get(this.o.email.emailKey(email)) ?? "");
    if (!a) return { ok: false, reason: "wrong" };
    if (passwordProblem(password, a.username, email)) return { ok: false, reason: "weak-password" };
    const v = this.o.email.verify(email, code);
    if (!v.ok) return { ok: false, reason: v.reason };
    a.hash = await this.hash(password as string);
    a.ver += 1; // every sign-in made before this stops working
    this.save({ t: "pw", id: a.id, hash: a.hash, ver: a.ver });
    this.fails.delete(a.id);
    return { ok: true, token: this.sign(a), username: a.username };
  }
}
