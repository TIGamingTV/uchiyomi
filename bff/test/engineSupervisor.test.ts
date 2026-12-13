// A low-memory engine's supervisor (lib/sources/suwayomi/supervisor.ts): who may wake a sleeping engine, and what a
// sleeping engine must never be read as. Driven through the real client against a small fake supervisor over real
// HTTP on loopback; the same fake answers as the standard image (no supervisor) when told to.
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

process.env.JWT_SECRET ||= 'test-secret-at-least-16-chars';
process.env.DATABASE_URL ||= 'postgres://unused/unused';
process.env.CONFIG_DIR ||= '/tmp/uchiyomi-test-config';

interface Seen { method: string; path: string; wake: string | null; touch: string | null }
const fake = {
  supervisor: true,
  state: 'asleep' as 'asleep' | 'running',
  seen: [] as Seen[],
  /** What the next GraphQL answer carries as errors. */
  errors: null as null | Array<{ message: string }>,
};
let server: Server;

function body(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => resolve(b)); });
}

before(async () => {
  server = createServer(async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    fake.seen.push({ method: req.method ?? '', path, wake: req.headers['x-engine-wake'] as string ?? null, touch: req.headers['x-engine-touch'] as string ?? null });
    await body(req);
    const sup: Record<string, string> = fake.supervisor ? { 'x-engine-supervisor': 'test' } : {};
    const json = (code: number, v: unknown, extra: Record<string, string> = {}) => {
      res.writeHead(code, { 'content-type': 'application/json', ...sup, ...extra });
      res.end(JSON.stringify(v));
    };
    if (path.startsWith('/__supervisor/')) {
      if (!fake.supervisor) return json(404, { title: 'Not found' });
      const status = () => ({ supervisor: 'test', state: fake.state, mode: 'slim', settings: { sleep: true, idleMinutes: 15, webview: 'on-demand' },
        defaults: { sleep: true, idleMinutes: 15, webview: 'on-demand' }, overrides: {}, memory: { serverBytes: 0, containerBytes: 0, containerAnonBytes: 0 } });
      if (path === '/__supervisor/wake' || path === '/__supervisor/webview') {
        await new Promise((r) => setTimeout(r, 30)); // a start that takes a moment
        fake.state = 'running';
      }
      return json(200, status());
    }
    if (fake.supervisor && fake.state !== 'running') {
      if (req.headers['x-engine-wake'] === '0') return json(503, { error: 'asleep' }, { 'x-engine-state': fake.state });
      fake.state = 'running'; // the supervisor would hold it while the engine starts
    }
    const state = fake.supervisor ? { 'x-engine-state': 'running' } : {};
    if (fake.errors) return json(200, { data: { fetchSourceManga: null }, errors: fake.errors }, state);
    return json(200, { data: { aboutServer: { name: 'Suwayomi-Server', version: 'v2.4.2366', buildType: 'Stable' } } }, state);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  process.env.SUWAYOMI_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; // ⚠️ before any src module loads
});
after(async () => { await new Promise((r) => server.close(r)); });

const sup = () => import('../src/lib/sources/suwayomi/supervisor');
const client = () => import('../src/lib/sources/suwayomi/client');
const ABOUT = '{ aboutServer { name version buildType } }';

beforeEach(async () => {
  (await sup()).forgetSupervisor();
  fake.supervisor = true;
  fake.state = 'asleep';
  fake.seen = [];
  fake.errors = null;
});

test('a request someone makes wakes a sleeping engine first, once for everyone asking at once', async () => {
  // Reintroduce by dropping the wake in gql(): the query itself waits out the JVM's start on its own 30 s timeout, and a
  // slow start puts its source in a cooldown. Here: no POST /__supervisor/wake before the queries.
  const { readSupervisor } = await sup();
  const { gql } = await client();
  await readSupervisor();
  fake.seen = [];
  await Promise.all([gql(ABOUT), gql(ABOUT), gql(ABOUT)]);
  const paths = fake.seen.map((s) => `${s.method} ${s.path}`);
  assert.equal(paths[0], 'POST /__supervisor/wake', paths.join(', '));
  assert.equal(paths.filter((p) => p === 'POST /__supervisor/wake').length, 1, 'one wake for the three of them');
  assert.equal(paths.filter((p) => p === 'POST /api/graphql').length, 3);
  assert.ok(fake.seen.every((s) => s.wake === null), 'nothing was sent as not allowed to wake');
});

test('background work riding along never wakes it, and a sleeping engine is no fault of any source', async () => {
  // Reintroduce by letting transportError wrap it ("suwayomi unreachable: fetch failed (EngineAsleepError)"): classify
  // reads that as down, and every extension source goes into a cooldown each time the engine sleeps.
  const { readSupervisor, ridingAlong, peeking, EngineAsleepError } = await sup();
  const { gql } = await client();
  const { classify } = await import('../src/lib/sourceHealth');
  const { diagnose } = await import('../src/lib/sourceDiagnosis');
  await readSupervisor();
  fake.seen = [];
  for (const run of [ridingAlong, peeking]) {
    const err = await run(() => gql(ABOUT)).then(() => null, (e: unknown) => e);
    assert.ok(err instanceof EngineAsleepError, String(err));
    assert.equal(classify(err), null, 'not a source-health signal');
    const d = diagnose({ status: 'ok', lastError: (err as Error).message, consecutive: 0, lastOkAt: null, emptyStreak: 0, blockedUntil: null, disabled: false });
    assert.notEqual(d.code, 'upstream_down');
  }
  assert.deepEqual(fake.seen, [], 'nothing was sent while it sleeps');
  assert.equal(fake.state, 'asleep');
});

test('awake, riding along keeps it up and peeking does not; an answer that says asleep is believed', async () => {
  const { readSupervisor, ridingAlong, peeking, engineSleeping, EngineAsleepError } = await sup();
  const { gql } = await client();
  fake.state = 'running';
  await readSupervisor();
  fake.seen = [];
  await ridingAlong(() => gql(ABOUT));
  await peeking(() => gql(ABOUT));
  assert.deepEqual(fake.seen.map((s) => [s.wake, s.touch]), [['0', null], ['0', '0']]);
  // It went to sleep between two looks: the 503 says so, and the next ride-along does not even ask.
  fake.state = 'asleep';
  fake.seen = [];
  const err = await ridingAlong(() => gql(ABOUT)).then(() => null, (e: unknown) => e);
  assert.ok(err instanceof EngineAsleepError);
  assert.equal(engineSleeping(), true);
  await ridingAlong(() => gql(ABOUT)).catch(() => null);
  assert.equal(fake.seen.length, 1, 'the second ride-along was refused without a request');
});

test('the standard image: no control calls, nothing ever reads as asleep', async () => {
  const { readSupervisor, ridingAlong, engineSleeping, supervisorPresent } = await sup();
  const { gql } = await client();
  fake.supervisor = false;
  assert.equal(await readSupervisor(), null);
  fake.seen = [];
  await ridingAlong(() => gql(ABOUT));
  await gql(ABOUT);
  assert.deepEqual(fake.seen.map((s) => s.path), ['/api/graphql', '/api/graphql']);
  assert.equal(supervisorPresent(), false);
  assert.equal(engineSleeping(), false);
});

test('an extension asking for a WebView on a slim engine gets one, and one more try', async () => {
  // MangaFire's captcha solver runs a WebView inside the extension; a low-memory engine without Chromium answers
  // "CEF is disabled". Reintroduce by dropping needsWebViewEngine from the adapter's catch: the search fails for good.
  const { readSupervisor } = await sup();
  const { makeSuwayomiAdapter, needsWebViewEngine } = await import('../src/lib/sources/suwayomi/sources');
  fake.state = 'running';
  await readSupervisor();
  assert.equal(needsWebViewEngine(new Error('suwayomi: Exception while fetching data (/fetchSourceManga) : CEF is disabled')), true);
  assert.equal(needsWebViewEngine(new Error('suwayomi: HTTP 404')), false);
  assert.equal(needsWebViewEngine(new Error('CEF is disabled'), false, null), false, 'never without a supervisor');
  fake.errors = [{ message: 'Exception while fetching data (/fetchSourceManga) : CEF is disabled' }];
  fake.seen = [];
  let calls = 0;
  const { gql } = await client();
  const run = (async (q: string, v?: Record<string, unknown>, t?: number) => {
    calls++;
    if (calls === 2) fake.errors = null;
    return gql(q, v, t);
  }) as typeof gql;
  const adapter = makeSuwayomiAdapter({ id: '1', name: 'MangaFire', lang: 'en', supportsLatest: true } as any, run);
  await adapter.search('solo').catch(() => null);
  assert.ok(fake.seen.some((s) => s.path === '/__supervisor/webview'), fake.seen.map((s) => s.path).join(', '));
  assert.equal(calls, 2);
});

test('a source whose extension needed a WebView keeps it up while used, and never wakes the engine for it', async () => {
  // The supervisor cannot see a WebView run inside an extension, so in on-demand mode it went back to slim after its
  // WebView idle time even while MangaFire was in use, and the next request failed on "CEF is disabled" and restarted
  // it again. Reintroduce by dropping keepEngineWebView from the adapter: no POST /__supervisor/webview below.
  const { readSupervisor, forgetSupervisor, peeking, ridingAlong } = await sup();
  const { makeSuwayomiAdapter, forgetEngineWebViewSources } = await import('../src/lib/sources/suwayomi/sources');
  const { gql } = await client();
  forgetEngineWebViewSources();
  fake.state = 'running';
  await readSupervisor();
  fake.errors = [{ message: 'Exception while fetching data (/fetchSourceManga) : CEF is disabled' }];
  let calls = 0;
  const run = (async (q: string, v?: Record<string, unknown>, t?: number) => {
    calls++;
    if (calls === 2) fake.errors = null;
    return gql(q, v, t);
  }) as typeof gql;
  const adapter = makeSuwayomiAdapter({ id: '2', name: 'MangaFire', lang: 'en', supportsLatest: true } as any, run);
  await adapter.search('solo').catch(() => null); // learns that it needs one
  fake.seen = [];
  await adapter.search('solo');
  await adapter.search('solo');
  const asks = () => fake.seen.filter((s) => s.path === '/__supervisor/webview').length;
  assert.equal(asks(), 1, `asked once, then not again for a while: ${fake.seen.map((s) => s.path).join(', ')}`);

  // A look never asks for it.
  forgetSupervisor();
  await readSupervisor();
  fake.seen = [];
  await peeking(() => adapter.search('solo'));
  assert.equal(asks(), 0);
  // Riding along, a sleeping engine stays asleep.
  fake.state = 'asleep';
  await readSupervisor();
  fake.seen = [];
  await ridingAlong(() => adapter.search('solo')).catch(() => null);
  assert.deepEqual(fake.seen, []);
  assert.equal(fake.state, 'asleep');
});

test('Health never wakes a sleeping engine to look at it', async () => {
  const { readSupervisor } = await sup();
  const { engineProbe } = await import('../src/lib/extensionEngine');
  const { extensionEngine } = await import('../src/lib/engineHealth');
  await readSupervisor();
  fake.seen = [];
  const p = await engineProbe(Date.now() + 10 * 60_000);
  assert.equal(p.sleeping, true);
  assert.equal(p.reachable, true);
  assert.deepEqual(fake.seen, []);
  const row = extensionEngine({ state: 'up', sleeping: true, linked: 3, desktop: false, ourSolver: '', solver: null, cloudflare: [], version: 'v2.4.2366' });
  assert.equal(row?.status, 'ok');
  assert.match(String(row?.summary), /^Asleep to save memory/);
});
