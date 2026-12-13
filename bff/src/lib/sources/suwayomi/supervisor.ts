// The extension engine's supervisor: what a low-memory engine image runs in front of Suwayomi (SUWAYOMI_IMAGE,
// docs/extensions.md#memory). It starts the engine without Chromium until a site needs a WebView, and with sleep on
// it stops the engine after some idle minutes and starts it again for the next request. Its API is under
// /__supervisor/ on the engine's own address; every answer it gives carries X-Engine-Supervisor. The standard image
// has none of this: nothing here changes a single request until an answer has said a supervisor is there.
//
// Who may wake a sleeping engine. Everything a person does (search, Discover, an add, Admin) and the scheduled jobs
// that exist to reach the sites (the chapter sweep, the extension check, the watchdog, the nightly repair) wake it:
// that is the engine being used. Background work that only rides along -- finishing downloads, the scout, the backup
// extensions' upkeep -- skips extension sources while it sleeps and goes ahead while it is awake (`engineSleeping`).
// Housekeeping and polling (the page-cache keeper, Health, the admin pages' refreshes) run `peeking`: never a reason
// to start it, and not a reason to keep it up either.
import { AsyncLocalStorage } from 'node:async_hooks';
import { env } from '../../../env';
import { suwayomiBase, suwayomiConfigured } from './client';

/**
 * - `wake`: start a sleeping engine and wait for it (the default: a request with no policy is someone using it);
 * - `ride`: use it while it is awake, which keeps it awake; while it sleeps, fail with EngineAsleepError;
 * - `peek`: as `ride`, and it does not postpone the engine's sleep either.
 */
export type WakePolicy = 'wake' | 'ride' | 'peek';

const policy = new AsyncLocalStorage<WakePolicy>();

export const engineWakePolicy = (): WakePolicy => policy.getStore() ?? 'wake';
/** Run `fn` so its engine calls never start a sleeping engine. */
export const ridingAlong = <T>(fn: () => T): T => policy.run('ride', fn);
/** Run `fn` so its engine calls never start a sleeping engine, nor keep an awake one up. */
export const peeking = <T>(fn: () => T): T => policy.run('peek', fn);

/** A request that may not wake the engine met it asleep (or stopping, starting, failed). */
export class EngineAsleepError extends Error {
  constructor(readonly state: string) {
    // ⚠️ No word lib/sourceHealth.ts classify() reads as a source failing ("timeout", "network", "503", ...): a sleeping
    // engine says nothing about a site, and must never put one in a cooldown.
    super(`suwayomi asleep: the extension engine is ${state} to save memory`);
    this.name = 'EngineAsleepError';
  }
}

export const isEngineAsleep = (e: unknown): e is EngineAsleepError => e instanceof EngineAsleepError;

export type SupervisorState = 'asleep' | 'starting' | 'running' | 'draining' | 'stopping' | 'failed';
export type WebViewMode = 'off' | 'on-demand' | 'always';

export interface SupervisorSettings {
  sleep: boolean;
  idleMinutes: number;
  webview: WebViewMode;
}

/** GET /__supervisor/state, as far as Uchiyomi reads it. */
export interface SupervisorStatus {
  supervisor: string;
  state: SupervisorState;
  mode: 'slim' | 'webview';
  settings: SupervisorSettings;
  defaults: SupervisorSettings;
  overrides: Partial<SupervisorSettings>;
  memory: { serverBytes: number; containerBytes: number; containerAnonBytes: number };
  lastActivity?: string;
  sleepsAt?: string;
  startedAt?: string;
  readyAt?: string;
  wakeReason?: string;
  lastError?: string;
}

interface Known {
  /** null: not asked yet. false: the engine answered without a supervisor (the standard image). */
  present: boolean | null;
  state: SupervisorState | null;
  at: number;
}

let known: Known = { present: null, state: null, at: 0 };
/** When keepEngineWebView last found the engine up with its WebView asked for: 0 for not since it was last seen down. */
let webviewKeptAt = 0;

/** For tests. */
export function forgetSupervisor(): void {
  known = { present: null, state: null, at: 0 };
  waking = null;
  webviewKeptAt = 0;
}

/** Is a supervisor in front of the engine, as last seen. */
export const supervisorPresent = (): boolean => known.present === true;

/**
 * Is the engine asleep (or on its way down, or not up yet) behind a supervisor, as last seen. False for the standard
 * image and while nothing is known: work that rides along goes ahead, as it always has.
 */
export const engineSleeping = (): boolean => known.present === true && known.state !== 'running';

/** The state the supervisor last reported, or null without one. */
export const supervisorState = (): SupervisorState | null => (known.present ? known.state : null);

/** Every engine answer goes through here: the supervisor stamps each with what it is and the engine's state. */
export function noteEngineResponse(r: Response): void {
  const sup = r.headers.get('x-engine-supervisor');
  if (!sup) {
    // An answer from the engine itself without a supervisor in front: the standard image. A proxy's own error page
    // could say the same, so only an answer Suwayomi plausibly gave counts.
    if (r.status < 500) known = { present: false, state: null, at: Date.now() };
    return;
  }
  const state = r.headers.get('x-engine-state') as SupervisorState | null;
  known = { present: true, state: state ?? known.state, at: Date.now() };
  if (state && state !== 'running') webviewKeptAt = 0; // down or restarting: its next start may be slim
}

function controlUrl(path: string): string {
  return `${suwayomiBase()}/__supervisor/${path}`;
}

/** The supervisor checks its writes against the engine's own login, as Basic auth, whatever mode Uchiyomi logs in with. */
function controlHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const h: Record<string, string> = { accept: 'application/json', ...extra };
  if (env.SUWAYOMI_USERNAME) {
    h.authorization = `Basic ${Buffer.from(`${env.SUWAYOMI_USERNAME}:${env.SUWAYOMI_PASSWORD}`).toString('base64')}`;
  }
  return h;
}

async function control(path: string, init: RequestInit & { timeoutMs: number }): Promise<Response> {
  const { timeoutMs, ...rest } = init;
  const r = await fetch(controlUrl(path), { ...rest, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
  noteEngineResponse(r);
  return r;
}

/**
 * Ask the supervisor how the engine is. Null when there is none (the standard image answers 404, or 401 with
 * authentication on) or nothing answered. Never wakes the engine and never postpones its sleep.
 */
export async function readSupervisor(timeoutMs = 3000): Promise<SupervisorStatus | null> {
  if (!suwayomiConfigured()) return null;
  let r: Response;
  try {
    r = await control('state', { method: 'GET', headers: controlHeaders(), timeoutMs });
  } catch {
    return null;
  }
  if (!r.headers.get('x-engine-supervisor') || !r.ok) {
    await r.body?.cancel().catch(() => {});
    return null;
  }
  try {
    const s = (await r.json()) as SupervisorStatus;
    known = { present: true, state: s.state, at: Date.now() };
    if (s.state !== 'running' || s.mode !== 'webview') webviewKeptAt = 0;
    return s;
  } catch {
    return null;
  }
}

/** A wake's answer is the supervisor's state after it: running, or why not. */
async function noteControlAnswer(r: Response): Promise<void> {
  const j = await r.json().catch(() => null) as { state?: SupervisorState } | null;
  if (r.headers.get('x-engine-supervisor') && j?.state) known = { present: true, state: j.state, at: Date.now() };
}

/** How long a cold start may take: a JVM on a slow NAS with many extensions, and a WebView restart on top. */
const WAKE_MS = 300_000;
let waking: Promise<void> | null = null;

/**
 * Start the engine and wait until it answers, so the request about to be sent does not spend its own timeout on a
 * JVM starting. Shared by everyone asking at once. A failure is not thrown: the request itself then says what is
 * wrong (the supervisor answers it 503 when the engine cannot start).
 */
export function ensureEngineAwake(reason: string): Promise<void> {
  waking ??= (async () => {
    try {
      const r = await control('wake', { method: 'POST', headers: controlHeaders({ 'x-engine-reason': reason.slice(0, 200) }), timeoutMs: WAKE_MS });
      await noteControlAnswer(r);
    } catch { /* the request that follows says what happened */ }
  })().finally(() => { waking = null; });
  return waking;
}

/**
 * Before an Open site or a quiet visit: the engine with its WebView. Behind a supervisor in on-demand mode that is a
 * restart with Chromium, which this waits for. Nothing to do without a supervisor, or with the WebView switched off
 * there (the WebView socket then fails as it would on any engine without one).
 */
export async function ensureEngineWebView(reason = 'a site needs the WebView'): Promise<void> {
  if (known.present === null) await readSupervisor();
  if (!supervisorPresent()) return;
  try {
    const r = await control('webview', { method: 'POST', headers: controlHeaders({ 'x-engine-reason': reason.slice(0, 200) }), timeoutMs: WAKE_MS });
    await noteControlAnswer(r);
  } catch { /* the socket that follows says what happened */ }
}

/** Well inside the supervisor's WebView idle time (ENGINE_WEBVIEW_IDLE_MINUTES, 10 by default, 1 at the least). */
const KEEP_WEBVIEW_MS = 45_000;

/**
 * Before a request of a source whose extension runs a WebView inside the engine (MangaFire's captcha solver,
 * sources.ts): the supervisor cannot see that use -- it is not its /api/v1/webview -- so in on-demand mode it would put
 * the engine back to slim after its WebView idle time while the source is still in use, and the next request would
 * fail with "CEF is disabled" and restart it again. Asking for the WebView now and then, while such a source is used,
 * keeps it. At most every KEEP_WEBVIEW_MS; never for a look (`peek`), and never to wake a sleeping engine for work
 * riding along.
 */
export async function keepEngineWebView(reason: string): Promise<void> {
  if (!supervisorPresent()) return;
  const p = engineWakePolicy();
  if (p === 'peek' || (p === 'ride' && known.state !== 'running')) return;
  if (known.state === 'running' && Date.now() - webviewKeptAt < KEEP_WEBVIEW_MS) return;
  await ensureEngineWebView(reason);
  webviewKeptAt = known.state === 'running' ? Date.now() : 0;
}

/**
 * What every engine request does first (client.ts). Returns the headers that tell the supervisor this request's
 * policy, or throws EngineAsleepError for one that may not wake a sleeping engine. With no supervisor seen it adds
 * the headers and nothing else: the standard image ignores them.
 */
export async function beforeEngineRequest(reason: string): Promise<Record<string, string>> {
  const p = engineWakePolicy();
  const headers: Record<string, string> = p === 'wake' ? {} : p === 'ride' ? { 'x-engine-wake': '0' } : { 'x-engine-wake': '0', 'x-engine-touch': '0' };
  if (known.present !== true) return headers;
  if (p !== 'wake') {
    if (known.state !== 'running') throw new EngineAsleepError(known.state ?? 'asleep');
    return headers;
  }
  if (known.state !== 'running') await ensureEngineAwake(reason);
  return { 'x-engine-reason': reason.slice(0, 200) };
}

/** After an engine answer: a supervisor's 503 to a request that was not allowed to wake it is the engine asleep. */
export function afterEngineResponse(r: Response): void {
  noteEngineResponse(r);
  if (r.status === 503 && r.headers.get('x-engine-supervisor') && engineWakePolicy() !== 'wake') {
    throw new EngineAsleepError(r.headers.get('x-engine-state') || 'asleep');
  }
}

/**
 * Change the supervisor's settings (Admin -> Sources, the engine strip). `reset` goes back to the container's own
 * (SUWAYOMI_SLEEP, SUWAYOMI_IDLE_MINUTES, SUWAYOMI_WEBVIEW). Throws with the supervisor's own words on a refusal.
 */
export async function writeSupervisor(change: Partial<SupervisorSettings> & { reset?: boolean }): Promise<SupervisorStatus> {
  const r = await control('config', {
    method: 'POST',
    headers: controlHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify(change),
    timeoutMs: 10_000,
  });
  const body = await r.json().catch(() => null) as (SupervisorStatus & { error?: string; message?: string }) | null;
  if (!r.ok || !body) {
    const err = new Error(body?.message || body?.error || `supervisor ${r.status}`) as Error & { status?: number };
    err.status = r.status;
    throw err;
  }
  known = { present: true, state: body.state, at: Date.now() };
  return body;
}

let watch: ReturnType<typeof setInterval> | null = null;

/**
 * Keep the engine's state fresh for the jobs that ride along: every 30 s, one look that never wakes it. Also how a
 * supervisor put in front of an engine that was already registered gets noticed. Wired once from server.ts.
 */
export function startSupervisorWatch(everyMs = 30_000): void {
  if (watch || !suwayomiConfigured()) return;
  watch = setInterval(() => { void readSupervisor().catch(() => null); }, everyMs);
  watch.unref?.();
}

export function stopSupervisorWatch(): void {
  if (watch) clearInterval(watch);
  watch = null;
}
