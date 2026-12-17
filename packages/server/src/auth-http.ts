// The HTTP side of accounts: /auth/me, /auth/signup, /auth/login and the rest. The sign-in lives in an HttpOnly cookie.
import type { IncomingMessage, ServerResponse } from "node:http";
import { SESSION_DAYS, type Accounts } from "./accounts.ts";

export async function authRoute(accounts: Accounts | undefined, req: IncomingMessage, res: ServerResponse, pathname: string, readBody: () => Promise<string>, ip: string): Promise<void> {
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
      return json(200, w ? { username: w.username } : { username: null });
    }
    if (url.pathname === "/auth/logout" && req.method === "POST") {
      setCookie("", 0);
      return json(200, { ok: true });
    }
    if (req.method !== "POST") return json(405, { error: "use POST" });
    const body = JSON.parse(await readBody()) as Record<string, unknown>;
    const signedIn = (r: { ok: true; token: string; username: string }) => { setCookie(r.token, SESSION_DAYS * 86400); return json(200, { username: r.username }); };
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
