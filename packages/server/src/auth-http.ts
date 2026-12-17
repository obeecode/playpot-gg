// The HTTP side of accounts: /auth/me, /auth/signup, /auth/login and the rest. The sign-in lives in an HttpOnly cookie.
import type { IncomingMessage, ServerResponse } from "node:http";
import { SESSION_DAYS, type Accounts } from "./accounts.ts";

/** The typed message a wallet signs to prove it belongs to an account. */
export const linkTyped = (username: string, wallet: string, issued: number) => ({
  domain: { name: "PlayPot", version: "1" },
  types: { LinkWallet: [{ name: "account", type: "string" }, { name: "wallet", type: "address" }, { name: "issued", type: "uint256" }] },
  primaryType: "LinkWallet",
  message: { account: username, wallet, issued: BigInt(issued) },
});
export type VerifyWallet = (address: string, typed: ReturnType<typeof linkTyped>, signature: string) => Promise<boolean>;

/** The account a request is logged in as (from its cookie), if any. */
export function accountOfRequest(accounts: Accounts | undefined, req: IncomingMessage): { id: string; username: string } | undefined {
  return accounts?.whoami(/(?:^|; )pp_auth=([^;]+)/.exec(String(req.headers.cookie ?? ""))?.[1]);
}

export async function authRoute(accounts: Accounts | undefined, req: IncomingMessage, res: ServerResponse, pathname: string, readBody: () => Promise<string>, ip: string, verify?: VerifyWallet, now: () => number = Date.now): Promise<void> {
  const json = (code: number, body: unknown) => {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const url = { pathname };
  try {
    if (!accounts) return json(404, { error: "sign-in by email is not switched on" });
    const COOKIE = "pp_auth";
    const host = String(req.headers.host ?? "").split(":")[0];
    const secure = String(req.headers["x-forwarded-proto"] ?? "").split(",")[0] === "https";
    // On playpot.gg and app.playpot.gg the cookie covers both sites, so one sign-in works on each.
    const dom = /(^|\.)playpot\.gg$/.test(host) ? "; Domain=.playpot.gg" : "";
    const setCookie = (v: string, maxAge: number) => res.setHeader("set-cookie", `${COOKIE}=${v}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${dom}${secure ? "; Secure" : ""}`);
    const cookieOf = () => /(?:^|; )pp_auth=([^;]+)/.exec(String(req.headers.cookie ?? ""))?.[1];
    if (url.pathname === "/auth/me" && req.method === "GET") {
      const w = accounts.whoami(cookieOf());
      return json(200, w ? { username: w.username, wallets: accounts.walletsOf(w.id) } : { username: null, wallets: [] });
    }
    if (url.pathname === "/auth/logout" && req.method === "POST") {
      setCookie("", 0);
      return json(200, { ok: true });
    }
    if (req.method !== "POST") return json(405, { error: "use POST" });
    const body = JSON.parse(await readBody()) as Record<string, unknown>;
    const signedIn = (r: { ok: true; token: string; username: string }) => { setCookie(r.token, SESSION_DAYS * 86400); return json(200, { username: r.username }); };
    if (url.pathname === "/auth/wallet") {
      const w = accountOfRequest(accounts, req);
      if (!w) return json(401, { error: "Log in first." });
      if (!verify) return json(503, { error: "Wallets cannot be linked right now." });
      const address = typeof body.address === "string" ? body.address : "";
      const issued = Number(body.issued);
      const signature = typeof body.signature === "string" ? body.signature : "";
      if (!/^0x[0-9a-fA-F]{40}$/.test(address) || !Number.isInteger(issued) || !/^0x[0-9a-fA-F]+$/.test(signature) || signature.length > 4000) return json(400, { error: "Bad wallet details." });
      const t = Math.floor(now() / 1000);
      if (issued > t + 60 || t - issued > 600) return json(400, { error: "That signature is too old. Try again." });
      let proven = false;
      try { proven = await verify(address, linkTyped(w.username, address, issued), signature); } catch { proven = false; }
      if (!proven) return json(401, { error: "The wallet signature did not check out." });
      const r = accounts.linkWallet(w.id, address);
      if (r === "taken") return json(409, { error: "That wallet is already linked to another PlayPot account." });
      if (r === "full") return json(409, { error: "This account already has the most wallets it can link." });
      if (r === "invalid") return json(400, { error: "Bad wallet details." });
      return json(200, { username: w.username, wallets: accounts.walletsOf(w.id) });
    }
    if (url.pathname === "/auth/signup") {
      const r = await accounts.signupStart(body.username, body.email, body.password, ip);
      if (r === "sent") return json(200, { ok: true });
      const msg: Record<string, [number, string]> = {
        "bad-username": [400, "Usernames are 3 to 20 letters, numbers or underscores."],
        "bad-email": [400, "Enter a valid email address."],
        "weak-password": [400, "Your password needs at least 8 characters and cannot be something easy to guess."],
        "username-taken": [409, "That username is taken."],
        "email-taken": [409, "That email already has an account. Sign in instead."],
        limited: [429, "Too many tries. Wait a little while and try again."],
        failed: [502, "We could not send the code. Try again in a minute."],
      };
      const [c, e] = msg[r] ?? [400, "Could not sign up."];
      return json(c, { error: e });
    }
    if (url.pathname === "/auth/signup/verify") {
      const r = accounts.signupFinish(body.email, body.code);
      if (r.ok) return signedIn(r);
      const m: Record<string, [number, string]> = { wrong: [401, "That code is wrong or has expired."], locked: [429, "Too many wrong codes. Go back and ask for a new one."], expired: [410, "That sign-up timed out. Go back and start again."], "username-taken": [409, "That username was just taken. Start again with another."], "email-taken": [409, "That email already has an account. Sign in instead."], limited: [429, "Too many tries."] };
      const [c, e] = m[r.reason] ?? [400, "Could not sign up."];
      return json(c, { error: e });
    }
    if (url.pathname === "/auth/login") {
      const r = await accounts.login(body.identifier ?? body.email, body.password, ip);
      if (r.ok) return signedIn(r);
      return r.reason === "wrong" ? json(401, { error: "Wrong email, username or password." }) : json(429, { error: r.reason === "locked" ? "Too many wrong passwords. Wait 15 minutes, or use Forgot password." : "Too many tries. Wait a little while." });
    }
    if (url.pathname === "/auth/reset") {
      const r = await accounts.resetStart(body.email, ip);
      if (r === "sent") return json(200, { ok: true });
      return json(r === "limited" ? 429 : r === "bad-email" ? 400 : 502, { error: r === "limited" ? "Too many tries. Wait a little while." : r === "bad-email" ? "Enter a valid email address." : "We could not send the code. Try again in a minute." });
    }
    if (url.pathname === "/auth/reset/verify") {
      const r = await accounts.resetFinish(body.email, body.code, body.password);
      if (r.ok) return signedIn(r);
      if (r.reason === "weak-password") return json(400, { error: "Your password needs at least 8 characters and cannot be something easy to guess." });
      return json(r.reason === "locked" || r.reason === "limited" ? 429 : 401, { error: "That code is wrong or has expired." });
    }
    return json(404, { error: "not found" });
  } catch {
    if (!res.headersSent) json(400, { error: "bad request" });
  }
}
