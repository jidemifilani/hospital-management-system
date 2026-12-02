import axios from "axios";
import { getSession } from "next-auth/react";

const apiBase = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000";

export const api = axios.create({
  baseURL: `${apiBase}/api/v1`,
  headers: { "Content-Type": "application/json" },
  withCredentials: false,
});

/**
 * The branch the page on the screen belongs to.
 *
 * Set once, when the page loads, and sent with every request. Two tabs share
 * one session, so switching branch in one moves the other with it; the API
 * compares this with the branch the token is for and refuses, rather than
 * saving a form that was filled in for one hospital into another.
 */
let shownBranch: string | null = null;

export function setShownBranch(organizationId: string) {
  shownBranch = organizationId;
}

/** Fired on window when the API says the branch changed underneath this page. */
export const BRANCH_CHANGED_EVENT = "caresync:branch-changed";

// Attach auth token for client-side requests
api.interceptors.request.use(async (config) => {
  if (shownBranch) config.headers["X-Branch"] = shownBranch;
  if (typeof window !== "undefined") {
    const session = await getSession();
    if (session?.user?.accessToken) {
      config.headers.Authorization = `Bearer ${session.user.accessToken}`;
    }
  }
  return config;
});

/** An API error that keeps the server's response body, not just its message. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly data?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

// Normalise error responses
api.interceptors.response.use(
  (response) => response,
  (error) => {
    const raw = error.response?.data?.message;
    if (error.response?.data?.error === "BranchChanged" && typeof window !== "undefined") {
      window.dispatchEvent(new Event(BRANCH_CHANGED_EVENT));
    }
    // class-validator returns an array of failures; flatten it into one line.
    const message = Array.isArray(raw)
      ? raw.join("; ")
      : (raw ?? error.message ?? "An unexpected error occurred");

    return Promise.reject(new ApiError(message, error.response?.status, error.response?.data));
  },
);
