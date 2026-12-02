import type { NextAuthOptions, Session, User } from "next-auth";
import type { JWT } from "next-auth/jwt";
import CredentialsProvider from "next-auth/providers/credentials";

const API_BASE = `${process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000"}/api/v1`;

/** Carries the status so callers can tell "wrong password" from "API is down". */
class ApiCallError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function serverPost<T>(path: string, body: unknown, accessToken?: string): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(accessToken && { Authorization: `Bearer ${accessToken}` }),
      },
      body: JSON.stringify(body),
    });
  } catch {
    // The API was unreachable — a restart, a dropped connection. This is not
    // a credentials problem and must not be reported as one.
    throw new ApiCallError("Unreachable", 0);
  }

  if (res.status === 204) return null as T;

  // An error page or an empty body is not JSON; treat that as a server fault
  // rather than letting the parse failure masquerade as a rejected login.
  const json = await res.json().catch(() => null);
  if (!res.ok) {
    const raw = json?.message;
    const msg = Array.isArray(raw) ? raw.join(", ") : (raw ?? `HTTP ${res.status}`);
    throw new ApiCallError(msg, res.status);
  }
  if (!json) throw new ApiCallError("Malformed response", res.status);
  return json as T;
}

declare module "next-auth" {
  interface Session {
    user: {
      id: string;
      email: string;
      name: string;
      role: string;
      accessToken: string;
      /** Null for an account with no staff record in this branch. */
      staffId: string | null;
      /** The branch this session is working in. */
      organizationId: string;
      organizationName: string;
      /** How many branches this person could be working in. */
      branchCount: number;
    };
    /** Set when the access token could not be refreshed; sign in again. */
    error?: string;
    /** "changed", or why not, straight after asking to change a password. */
    passwordResult?: string;
  }
  interface User {
    id: string;
    email: string;
    name: string;
    role: string;
    accessToken: string;
    refreshToken: string;
    staffId: string | null;
    organizationId: string;
    organizationName: string;
    branchCount: number;
  }
}

declare module "next-auth/jwt" {
  interface JWT {
    id: string;
    role: string;
    staffId: string | null;
    organizationId: string;
    organizationName: string;
    branchCount: number;
    accessToken: string;
    refreshToken: string;
    accessTokenExpires: number;
    error?: string;
    passwordResult?: string;
  }
}

type Tokens = { user: User; accessToken: string; refreshToken: string };

/** Takes everything that depends on which branch it is from one answer. */
function applySession(token: JWT, { user, accessToken, refreshToken }: Tokens) {
  token.name = user.name;
  token.role = user.role;
  token.staffId = user.staffId;
  token.organizationId = user.organizationId;
  token.organizationName = user.organizationName;
  token.branchCount = user.branchCount;
  token.accessToken = accessToken;
  token.refreshToken = refreshToken;
  token.accessTokenExpires = Date.now() + ACCESS_TOKEN_MS;
}

/**
 * Half a minute short of the API's fifteen minutes.
 *
 * Counted from when this server hears back, which is later than when the API
 * signed it. Without the margin there is a moment at the end of every token
 * when this side still believes in it and the API does not.
 */
const ACCESS_TOKEN_MS = 15 * 60 * 1000 - 30_000;

async function refreshed(token: JWT): Promise<JWT> {
  try {
    const data = await serverPost<Tokens>("/auth/refresh", { refreshToken: token.refreshToken });
    // All of it, not just the tokens: a role changed by an administrator would
    // otherwise stay in the menu until the person signed in again.
    applySession(token, data);
    delete token.error;
    return token;
  } catch (err: unknown) {
    // Only a refusal ends the session. The API restarting for a deploy is not
    // a reason to throw everybody out; the next request tries again.
    const status = err instanceof ApiCallError ? err.status : 0;
    if (status !== 401 && status !== 403) return token;
    return { ...token, error: "RefreshAccessTokenError" };
  }
}

/**
 * Moves the session to another branch.
 *
 * On the server, because the refresh token never reaches the browser and the
 * new tokens have to replace the old ones in the same cookie.
 */
async function switched(token: JWT, organizationId: string): Promise<JWT> {
  try {
    const data = await serverPost<Tokens>(
      "/auth/switch-branch",
      { organizationId, refreshToken: token.refreshToken },
      token.accessToken,
    );
    applySession(token, data);
  } catch {
    // Left where they were. The switcher compares the branch it gets back with
    // the one it asked for, and says so if they differ.
  }
  return token;
}

/**
 * Changes somebody's own password.
 *
 * Here for the same reason: the API ends every other session, so it has to be
 * told which one is asking. What arrives is whatever the browser sent, so the
 * two fields are picked out rather than passed on.
 */
async function passwordChanged(token: JWT, input: unknown): Promise<JWT> {
  const { currentPassword, newPassword } = (input ?? {}) as Record<string, unknown>;
  try {
    await serverPost<null>(
      "/auth/change-password",
      { currentPassword, newPassword, refreshToken: token.refreshToken },
      token.accessToken,
    );
    token.passwordResult = "changed";
  } catch (err: unknown) {
    const status = err instanceof ApiCallError ? err.status : 0;
    token.passwordResult =
      status === 400
        ? (err as ApiCallError).message
        : status === 429
          ? "Too many attempts. Wait a few minutes and try again."
          : "Your password could not be changed. Please try again.";
  }
  return token;
}

export const authOptions: NextAuthOptions = {
  providers: [
    CredentialsProvider({
      name: "Credentials",
      credentials: {
        email: { label: "Email", type: "email" },
        password: { label: "Password", type: "password" },
        totpCode: { label: "2FA Code", type: "text" },
      },
      async authorize(credentials) {
        if (!credentials?.email || !credentials.password) return null;
        try {
          const data = await serverPost<Tokens>("/auth/login", {
            email: credentials.email,
            password: credentials.password,
            ...(credentials.totpCode?.length === 6 ? { totpCode: credentials.totpCode } : {}),
          });
          return {
            ...data.user,
            accessToken: data.accessToken,
            refreshToken: data.refreshToken,
          };
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : "";
          if (message === "MFA_REQUIRED") throw new Error("MFA_REQUIRED");

          const status = err instanceof ApiCallError ? err.status : 0;

          // Only a rejected credential is a credentials problem. Returning
          // null for everything else told a nurse whose server had restarted
          // that their password was wrong, and sent them to reset it.
          if (status === 429) throw new Error("TOO_MANY_ATTEMPTS");
          if (status === 401 || status === 403) return null;
          throw new Error("SERVICE_UNAVAILABLE");
        }
      },
    }),
  ],

  callbacks: {
    async jwt({ token, user, trigger, session }) {
      if (user) {
        token.id = user.id;
        applySession(token, { user, accessToken: user.accessToken, refreshToken: user.refreshToken });
      }

      // Before anything else: whatever was asked for needs a token that works.
      if (Date.now() >= token.accessTokenExpires) token = await refreshed(token);
      delete token.passwordResult;
      if (token.error || trigger !== "update") return token;

      if (typeof session?.switchTo === "string") return switched(token, session.switchTo);
      if (session?.changePassword) return passwordChanged(token, session.changePassword);
      return token;
    },

    async session({ session, token }) {
      // A token whose refresh failed still carries an id, a role and a stale
      // access token. Copying those through left the app looking signed in
      // while every API call behind it returned 401 — an empty dashboard with
      // no prompt to sign in again. Surfacing the error lets the client act.
      if (token.error) {
        return { ...session, error: token.error, user: undefined as never };
      }
      session.user.id = token.id;
      session.user.role = token.role;
      session.user.name = token.name ?? session.user.name;
      session.user.accessToken = token.accessToken;
      session.user.staffId = token.staffId ?? null;
      session.user.organizationId = token.organizationId;
      session.user.organizationName = token.organizationName;
      session.user.branchCount = token.branchCount ?? 1;
      session.passwordResult = token.passwordResult;
      return session;
    },
  },

  pages: {
    signIn: "/auth/login",
    error: "/auth/error",
  },

  session: { strategy: "jwt", maxAge: 8 * 60 * 60 }, // 8h

  secret: process.env.NEXTAUTH_SECRET,
};
