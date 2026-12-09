/** GitHub requests use only the caller's token, never a host CLI credential. */
const GITHUB_API_PATH = /^\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]*(?:\?[A-Za-z0-9._~!$&'()*+,;=:@%/?-]*)?$/;

export async function githubResponse(
  path: string,
  token?: string | null,
  body?: unknown,
  accept = "application/vnd.github+json",
  signal?: AbortSignal,
  // PUT/PATCH for settings and PR updates; "manual" hands a 3xx back to the
  // caller (job logs redirect to signed storage that must not get the token).
  init: { method?: "PUT" | "PATCH"; redirect?: "manual" } = {},
): Promise<Response> {
  if (path.length > 8_000 || !GITHUB_API_PATH.test(path) || path.startsWith("//")) {
    throw new Error("Invalid GitHub API path");
  }
  const url = new URL(path, "https://api.github.com");
  if (url.protocol !== "https:" || url.hostname !== "api.github.com" || url.username || url.password || url.port) {
    throw new Error("Invalid GitHub API destination");
  }
  const response = await fetch(url.href, {
    method: init.method ?? (body === undefined ? "GET" : "POST"),
    headers: {
      Accept: accept,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "opensrcer",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: "no-store",
    redirect: init.redirect ?? "error",
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
  });
  if (!response.ok && !(init.redirect === "manual" && response.status >= 300 && response.status < 400)) {
    // Do not forward arbitrary upstream bodies or credentials into user errors.
    const message = response.status === 401 ? "GitHub session expired. Please sign in again."
      : response.status === 403 || response.status === 429 ? "GitHub denied this request or its rate limit was reached. Try again later."
      : response.status === 404 ? "GitHub repository was not found or is not accessible."
      : `GitHub request failed (${response.status}).`;
    throw new GitHubApiError(message, response.status);
  }
  return response;
}

/** A GitHub API failure with a fixed, credential-free message and the upstream status. */
export class GitHubApiError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

/** githubText's content is over its size limit: the same every time, unlike an outage. */
export class GitHubContentTooLargeError extends Error {}

/** HTTP status for a route to answer with after `err`: an expired GitHub session is
 *  the caller's to fix (401), a missing repo is 404, other GitHub failures are an
 *  upstream problem (502), and anything else is ours (500). */
export function errorStatus(err: unknown): number {
  if (!(err instanceof GitHubApiError)) return 500;
  return err.status === 401 ? 401 : err.status === 404 ? 404 : 502;
}

export async function githubApi<T>(path: string, token?: string | null, body?: unknown, signal?: AbortSignal): Promise<T> {
  return (await githubResponse(path, token, body, undefined, signal)).json() as Promise<T>;
}

export async function githubText(path: string, token: string | null, accept: string, maxBytes: number, signal?: AbortSignal): Promise<string> {
  const response = await githubResponse(path, token, undefined, accept, signal);
  const reader = response.body?.getReader();
  if (!reader) throw new Error("GitHub returned an empty response.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maxBytes) throw new GitHubContentTooLargeError("This content is too large to load here. Open it on GitHub.");
      chunks.push(chunk.value);
    }
  } finally { await reader.cancel(); }
  return Buffer.concat(chunks).toString("utf8");
}

export async function githubGraphql<T>(query: string, variables: Record<string, unknown>, token: string, signal?: AbortSignal): Promise<T> {
  const result = await githubApi<{ data?: T; errors?: unknown[] }>("/graphql", token, { query, variables }, signal);
  if (result.errors?.length || !result.data) throw new Error("GitHub could not complete this query. Check repository access and try again.");
  return result.data;
}
