const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const puppeteer = require('puppeteer');
const { startVite, stopProcessTree, waitForServer } = require('./helpers/browser-uat.cjs');

(async () => {
  const base = 'http://localhost:5196';
  const server = startVite({ rootDir: path.resolve(__dirname, '..'), port: 5196 });
  let browser;
  try {
    await waitForServer(base);
    const { buildSpxGexUatFixture } = await import('../src/lib/spx-gex-uat-fixture.ts');
    const { emptySpxBoard } = await import('../src/lib/spx-board-response.ts');
    const heatmap = buildSpxGexUatFixture();
    const ready = { ...emptySpxBoard, status: 'READY', selectedDate: heatmap.session.tradingDate,
      selectedSnapshot: heatmap.session, sessions: [heatmap.session], heatmap };
    browser = await puppeteer.launch({ headless: true });
    for (const scenario of [
      { name: 'latest after close', now: '2026-07-13T21:00:00Z', failures: 2, mode: 'latest' },
      { name: 'pinned after close', now: '2026-07-13T21:00:00Z', failures: 1, mode: 'pinned' },
      { name: 'legacy selection after close', now: '2026-07-13T21:00:00Z', failures: 1, mode: 'legacy' },
      { name: 'weekend first read', now: '2026-07-18T21:00:00Z', failures: 1, mode: 'latest' },
      { name: 'new selection cancels recovery', now: '2026-07-13T21:00:00Z', failures: 1, mode: 'latest', navigate: true },
      { name: 'persistent D1 failure', now: '2026-07-13T21:00:00Z', failures: Infinity, mode: 'latest' },
    ]) {
      const page = await browser.newPage();
      const requests = [], errors = [];
      page.on('pageerror', e => errors.push(e.message));
      await page.evaluateOnNewDocument(at => {
        const RealDate = Date; let now = at, id = -1;
        const timers = new Map();
        window.Date = class extends RealDate { constructor(...args) { super(...(args.length ? args : [now])); } static now() { return now; } };
        const set = window.setTimeout.bind(window), clear = window.clearTimeout.bind(window);
        window.setTimeout = (callback, delay = 0, ...args) => {
          if (delay < 1000) return set(callback, delay, ...args);
          const key = id--; timers.set(key, { at: now + delay, callback: () => callback(...args) }); return key;
        };
        window.clearTimeout = key => key < 0 ? timers.delete(key) : clear(key);
        window.advanceClock = ms => { now += ms; for (const [key, timer] of [...timers]) if (timer.at <= now && timers.delete(key)) timer.callback(); };
      }, Date.parse(scenario.now));
      await page.setRequestInterception(true);
      page.on('request', request => {
        if (request.isNavigationRequest()) return void request.respond({ status: 200, contentType: 'text/html', body: '<!doctype html><html><body><div id="root"></div><script type="module">import RefreshRuntime from "/@react-refresh"; RefreshRuntime.injectIntoGlobalHook(window); window.$RefreshReg$=()=>{}; window.$RefreshSig$=()=>type=>type; window.__vite_plugin_react_preamble_installed__=true;</script></body></html>' });
        if (!new URL(request.url()).pathname.startsWith('/api/')) return void request.continue();
        requests.push(new URL(request.url()).pathname + new URL(request.url()).search);
        const failed = requests.length <= scenario.failures;
        void request.respond({ status: failed ? 500 : 200, contentType: 'application/json',
          body: JSON.stringify(failed ? { ...emptySpxBoard, status: 'ERROR', errorCode: 'SPX_GEX_D1_READ_FAILED', error: 'Injected transient D1 read failure' } : ready) });
      });
      await page.goto(base, { waitUntil: 'networkidle0' });
      const selection = scenario.mode === 'latest' ? 'mode=latest' : `${scenario.mode === 'pinned' ? 'mode=pinned&' : ''}date=${ready.selectedDate}&snapshot=${ready.selectedSnapshot.snapshotMinuteEt}`;
      await page.evaluate(async ({ selection, date, minute }) => {
        history.replaceState(null, '', '#/work/spx-gex-heatmap?' + selection);
        const React = (await import('/node_modules/.vite/deps/react.js')).default;
        const { createRoot } = (await import('/node_modules/.vite/deps/react-dom_client.js')).default;
        const { useSpxGexBoard } = await import('/src/hooks/use-spx-gex-board.ts');
        document.getElementById('root').style.display = 'none';
        const host = document.createElement('div'); document.body.append(host);
        function Harness() { const board = useSpxGexBoard(); return React.createElement('section', { 'data-recovery-phase': board.requestState.phase }, board.requestState.errorCode || board.selectedDate,
          React.createElement('button', { 'data-select-snapshot': true, onClick: () => board.loadHeatmap(date, minute, { navigationMode: 'pinned' }) }, 'Select snapshot')); }
        createRoot(host).render(React.createElement(Harness));
      }, { selection, date: ready.selectedDate, minute: ready.selectedSnapshot.snapshotMinuteEt });
      await page.waitForSelector('[data-recovery-phase="ERROR"]');
      if (scenario.navigate) { await page.click('[data-select-snapshot]'); await page.waitForNetworkIdle({ idleTime: 100, timeout: 5000 }); }
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await page.evaluate(() => advanceClock(60_000));
        await page.waitForNetworkIdle({ idleTime: 100, timeout: 5000 });
        if (await page.$('[data-recovery-phase="READY"]')) break;
      }
      const phase = await page.$eval('[data-recovery-phase]', e => e.dataset.recoveryPhase);
      assert.equal(phase, scenario.failures === Infinity ? 'ERROR' : 'READY', scenario.name + ' must recover without a click');
      assert.ok(requests.length <= 4, scenario.name + ' must respect the three-recovery-read budget');
      if (scenario.mode !== 'latest') assert.ok(requests.every(url => url.includes(`date=${ready.selectedDate}`) && url.includes(`snapshot=${ready.selectedSnapshot.snapshotMinuteEt}`)), 'Recovery must preserve the selected snapshot');
      if (scenario.navigate) assert.equal(requests.length, 2, 'The pending old-selection recovery must be cancelled');
      const settledReads = requests.length;
      await page.evaluate(() => { advanceClock(60_000); document.dispatchEvent(new Event('visibilitychange')); });
      await page.waitForNetworkIdle({ idleTime: 100, timeout: 5000 });
      assert.equal(requests.length, settledReads, 'Completion/exhaustion must not poll forever after close');
      assert.deepEqual(errors, []);
      fs.mkdirSync('.tmp/spx-initial-recovery', { recursive: true });
      await page.screenshot({ path: `.tmp/spx-initial-recovery/${scenario.name.replaceAll(' ', '-')}.png` });
      console.log(JSON.stringify({ scenario: scenario.name, requests, phase, errors }));
      await page.close();
    }
  } finally { await browser?.close(); await stopProcessTree(server); }
})().catch(error => { console.error(error); process.exitCode = 1; });
