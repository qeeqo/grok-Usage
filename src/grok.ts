import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";

const GROK_HOME = join(homedir(), ".grok");
const SESSIONS_DIR = join(GROK_HOME, "sessions");
// Undocumented endpoint the Grok CLI uses for its own usage screen, so it can change without notice.
const BILLING_URL = "https://cli-chat-proxy.grok.com/v1/billing?format=credits";
const LOGIN_ISSUER = "https://auth.x.ai";
const GROK_BINARIES = [
  join(GROK_HOME, "bin/grok"),
  join(homedir(), ".local/bin/grok"),
  "/opt/homebrew/bin/grok",
  "/usr/local/bin/grok",
];
const USD_TICKS_PER_DOLLAR = 1e10;
const RECENT_SESSION_COUNT = 5;
// Raycast stops a widget run after 30 seconds, so give up first and show why.
const REFRESH_TIMEOUT_MS = 25_000;

export class GrokError extends Error {}

export type CreditUsage = {
  period: string;
  usedPercent: number;
  resetsAt: Date;
  products: { name: string; usedPercent: number }[];
  onDemandPercent?: number;
};

export type BuildTotals = { tokens: number; costUsd: number; sessions: number };

export type BuildSession = {
  id: string;
  title: string;
  cwd: string;
  lastActive: Date;
  tokens: number;
  costUsd: number;
};

export type BuildActivity = { today: BuildTotals; week: BuildTotals; recent: BuildSession[] };

type BillingResponse = {
  config?: {
    currentPeriod?: { type?: string; end?: string };
    billingPeriodEnd?: string;
    creditUsagePercent?: number;
    productUsage?: { product: string; usagePercent?: number }[];
    onDemandCap?: { val?: number };
    onDemandUsed?: { val?: number };
  };
};

type UsageCounts = { totalTokens?: number; costUsdTicks?: number };
type SessionUsage = { updatedAt?: string; session?: UsageCounts; turns?: (UsageCounts & { endedAt?: string })[] };

const SIGN_IN_MESSAGE = "Sign in to the Grok CLI first: run `grok login` in a terminal.";

async function readLogin(): Promise<{ token: string; expiresAt: number }> {
  let accounts: Record<string, { key?: string; expires_at?: string; oidc_issuer?: string }>;
  try {
    accounts = JSON.parse(await readFile(join(GROK_HOME, "auth.json"), "utf8"));
  } catch {
    throw new GrokError(SIGN_IN_MESSAGE);
  }
  // auth.json can also hold company SSO logins and API keys, which must not be sent to this endpoint.
  const account = Object.values(accounts).find((entry) => entry.key && entry.oidc_issuer === LOGIN_ISSUER);
  if (!account?.key) throw new GrokError(SIGN_IN_MESSAGE);
  return { token: account.key, expiresAt: Date.parse(account.expires_at ?? "") || Infinity };
}

// Any authenticated CLI call renews the token, and `grok models` is the cheapest one. Letting the CLI
// do it keeps it the only writer of auth.json, so we never invalidate its refresh token.
async function renewLogin(signal: AbortSignal) {
  const grok = GROK_BINARIES.find((path) => existsSync(path));
  if (!grok) throw new GrokError("Your Grok login expired. Run `grok` in a terminal to renew it.");
  try {
    // The signal only ends our wait: killing the CLI mid-renewal can lose its single-use refresh token.
    const cli = spawn(grok, ["models"], { detached: true, stdio: "ignore" });
    const [exitCode] = await once(cli, "exit", { signal });
    if (exitCode !== 0) throw new Error(`grok models exited with ${exitCode}`);
  } catch {
    throw new GrokError("Couldn't renew your Grok login. Check your connection, or run `grok login` in a terminal.");
  }
}

function requestBilling(token: string, signal: AbortSignal) {
  return fetch(BILLING_URL, {
    signal,
    headers: { Authorization: `Bearer ${token}`, "x-xai-token-auth": "xai-grok-cli", Accept: "application/json" },
  });
}

export async function fetchCreditUsage(): Promise<CreditUsage> {
  const signal = AbortSignal.timeout(REFRESH_TIMEOUT_MS);
  try {
    return await requestCreditUsage(signal);
  } catch (error) {
    if (signal.aborted) throw new GrokError("Grok took too long to respond. Refresh to try again.");
    throw error;
  }
}

async function requestCreditUsage(signal: AbortSignal): Promise<CreditUsage> {
  let login = await readLogin();
  const expired = login.expiresAt - Date.now() < 60_000;
  if (expired) {
    await renewLogin(signal);
    login = await readLogin();
  }

  let response = await requestBilling(login.token, signal);
  if (response.status === 401 && !expired) {
    await renewLogin(signal);
    response = await requestBilling((await readLogin()).token, signal);
  }
  if (response.status === 401 || response.status === 403) {
    throw new GrokError("Grok rejected your login. Run `grok login` in a terminal.");
  }
  if (!response.ok) throw new GrokError(`Grok usage request failed (HTTP ${response.status}).`);

  return parseCreditUsage((await response.json()) as BillingResponse);
}

function parseCreditUsage({ config }: BillingResponse): CreditUsage {
  const end = config?.currentPeriod?.end ?? config?.billingPeriodEnd;
  const resetsAt = new Date(end ?? "");
  if (!config || isNaN(resetsAt.getTime())) {
    throw new GrokError("Grok returned usage data in an unexpected format.");
  }

  const periodType = config.currentPeriod?.type?.replace("USAGE_PERIOD_TYPE_", "") ?? "";
  const onDemandCap = config.onDemandCap?.val ?? 0;
  return {
    period: periodType ? periodType[0] + periodType.slice(1).toLowerCase() : "Current",
    // Grok leaves percentages out entirely until something has been used.
    usedPercent: config.creditUsagePercent ?? 0,
    resetsAt,
    products: (config.productUsage ?? []).map((entry) => ({
      name: entry.product.replace(/([a-z])([A-Z])/g, "$1 $2"),
      usedPercent: entry.usagePercent ?? 0,
    })),
    onDemandPercent: onDemandCap > 0 ? ((config.onDemandUsed?.val ?? 0) / onDemandCap) * 100 : undefined,
  };
}

type SessionDir = { dir: string; id: string; cwd: string };
type SessionTurn = { key: string; endedAt: number; tokens: number; costUsd: number };

async function readProjectCwd(dir: string) {
  try {
    const decoded = decodeURIComponent(basename(dir));
    if (decoded.startsWith("/")) return decoded;
  } catch {
    // not an encoded path
  }
  // Paths too long for a folder name get a shortened one, with the real path stored inside.
  return (await readFile(join(dir, ".cwd"), "utf8")).trimEnd();
}

async function listProjectSessions(dir: string): Promise<SessionDir[]> {
  try {
    const sessions = (await readdir(dir, { withFileTypes: true })).filter((entry) => entry.isDirectory());
    if (sessions.length === 0) return [];
    const cwd = await readProjectCwd(dir);
    return sessions.map((session) => ({ dir: join(dir, session.name), id: session.name, cwd }));
  } catch {
    return []; // one unreadable project shouldn't hide the rest
  }
}

async function listSessionDirs(): Promise<SessionDir[]> {
  if (!existsSync(SESSIONS_DIR)) return [];
  const projects = await readdir(SESSIONS_DIR, { withFileTypes: true });
  const nested = await Promise.all(
    projects
      .filter((project) => project.isDirectory())
      .map((project) => listProjectSessions(join(SESSIONS_DIR, project.name))),
  );
  return nested.flat();
}

async function readSessionTitle(dir: string, cwd: string): Promise<string> {
  try {
    const summary = JSON.parse(await readFile(join(dir, "summary.json"), "utf8"));
    // `/rename` writes generated_title, so it wins over the summary.
    const title = summary.generated_title?.trim() || summary.session_summary?.trim();
    if (title) return title;
  } catch {
    // fall through to the folder name
  }
  return basename(cwd);
}

async function readSession({ dir, id, cwd }: SessionDir, since: number) {
  try {
    const usagePath = join(dir, "usage.json");
    const modified = (await stat(usagePath)).mtimeMs;
    if (modified < since) return undefined;

    const usage: SessionUsage = JSON.parse(await readFile(usagePath, "utf8"));
    const turns = (usage.turns ?? []).map((turn): SessionTurn => ({
      key: `${turn.endedAt}:${turn.totalTokens}`,
      endedAt: Date.parse(turn.endedAt ?? ""),
      tokens: turn.totalTokens ?? 0,
      costUsd: (turn.costUsdTicks ?? 0) / USD_TICKS_PER_DOLLAR,
    }));
    const session: Omit<BuildSession, "title"> = {
      id,
      cwd,
      lastActive: new Date(Date.parse(usage.updatedAt ?? "") || modified),
      tokens: usage.session?.totalTokens ?? 0,
      costUsd: (usage.session?.costUsdTicks ?? 0) / USD_TICKS_PER_DOLLAR,
    };
    return { dir, session, turns };
  } catch {
    return undefined; // missing, malformed, or mid-write by the CLI; the next refresh retries it
  }
}

export async function readBuildActivity(): Promise<BuildActivity> {
  const startOfToday = new Date().setHours(0, 0, 0, 0);
  const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const dirs = await listSessionDirs();
  const sessions = (await Promise.all(dirs.map((dir) => readSession(dir, weekAgo)))).filter(
    (session) => session !== undefined,
  );

  const totalsSince = (start: number): BuildTotals => {
    const totals: BuildTotals = { tokens: 0, costUsd: 0, sessions: 0 };
    const counted = new Set<string>(); // forks copy their parent's turns
    for (const { turns } of sessions) {
      const active = turns.filter((turn) => turn.endedAt >= start);
      if (active.length > 0) totals.sessions += 1;
      for (const turn of active) {
        if (counted.has(turn.key)) continue;
        counted.add(turn.key);
        totals.tokens += turn.tokens;
        totals.costUsd += turn.costUsd;
      }
    }
    return totals;
  };

  const recent = sessions
    .sort((a, b) => b.session.lastActive.getTime() - a.session.lastActive.getTime())
    .slice(0, RECENT_SESSION_COUNT);
  return {
    today: totalsSince(startOfToday),
    week: totalsSince(weekAgo),
    recent: await Promise.all(
      recent.map(async ({ dir, session }) => ({ ...session, title: await readSessionTitle(dir, session.cwd) })),
    ),
  };
}
