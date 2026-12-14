/* Optional Chromium-only renderer smoke; not packaged with Electron.
   Run with Playwright resolvable externally:
     CHROMIUM=/usr/bin/chromium node qa/study-renderer.cjs [/tmp/review.png]
   No real Electron bridge, session, site, filesystem notes, or network. */
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright');

const shell = pathToFileURL(path.join(__dirname, '..', 'src', 'shell.html')).href;

async function main() {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM || undefined,
    args: ['--no-sandbox', '--disable-background-networking', '--disable-dev-shm-usage'],
  });
  try {
    for (const { width, height, reduced } of [
      { width: 1440, height: 900, reduced: false },
      { width: 960, height: 620, reduced: false },
      { width: 1440, height: 900, reduced: true },
    ]) {
      const page = await browser.newPage({ viewport: { width, height }, reducedMotion: reduced ? 'reduce' : 'no-preference' });
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.route(/^https?:\/\//, route => route.abort());
      await page.addInitScript(() => {
        const state = { drawerOpen: false, zoomPercent: 100, title: 'Averna · IELTS Learning Centre', canGoBack: true };
        const events = {};
        window.fixture = {
          navigations: [], saves: [],
          update(patch) { Object.assign(state, patch); events.nav({ ...state }); },
          loading(on) { events.loading(on); },
          offline(on) { events.offline({ offline: on }); },
        };
        window.avernaDesktop = {
          getState: async () => ({ ...state }),
          loadNotes: async () => 'IELTS · пример заметки\nA gradual increase — постепенный рост\nTo account for — составлять долю',
          setDrawer: open => window.fixture.update({ drawerOpen: open }),
          onNavState: fn => { events.nav = fn; },
          onLoading: fn => { events.loading = fn; },
          onOffline: fn => { events.offline = fn; },
          onOpenExamSetup() {}, onOpenExamUnlock() {}, onToast(fn) { events.toast = fn; },
          goto: value => window.fixture.navigations.push(value),
          saveNotes: async value => window.fixture.saves.push(value),
          updatePrefs() {}, setOverlay() {}, back() {}, checkUpdates: async () => ({}),
        };
      });

      await page.goto(shell);
      const toggle = page.locator('#btn-study-drawer');
      const drawer = page.locator('#study-drawer');
      const reading = drawer.locator('[data-goto="/learning/reading"]');
      assert.equal(await drawer.isVisible(), false);
      assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
      await page.keyboard.press('Tab');
      assert.equal(await page.evaluate(() => document.activeElement.id), 'btn-back');
      assert.equal(await page.locator('#btn-back').evaluate(el => getComputedStyle(el).outlineStyle), 'solid');
      await toggle.focus();
      await page.keyboard.press('Enter');
      await drawer.waitFor({ state: 'visible' });
      assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
      const revealed = await drawer.locator('.drawer-header').evaluate(el => {
        const css = getComputedStyle(el);
        return { name: css.animationName, iterations: css.animationIterationCount, duration: css.animationDuration };
      });
      assert.equal(revealed.name, reduced ? 'none' : 'study-enter');
      assert.equal(revealed.iterations, '1');
      const geometry = await drawer.boundingBox();
      assert.deepEqual(geometry, { x: width - 344, y: 42, width: 344, height: height - 42 });
      const press = drawer.locator('#btn-pomo-toggle');
      await press.hover();
      await page.mouse.down();
      if (!reduced) await page.waitForFunction(() => getComputedStyle(document.querySelector('#btn-pomo-toggle')).scale === '0.97');
      else assert.equal(await press.evaluate(el => getComputedStyle(el).scale), 'none');
      await page.mouse.up();
      assert.equal(await press.textContent(), 'Пауза');
      await drawer.locator('#btn-pomo-reset').click();
      await drawer.locator('[data-pomo="50,10"]').click();
      assert.equal(await drawer.locator('#pomo-time').textContent(), '50:00');
      await reading.click();
      assert.deepEqual(await page.evaluate(() => window.fixture.navigations), ['/learning/reading']);

      await drawer.locator('#notes-area').fill('Mock text, never a real note');
      await page.waitForFunction(() => document.querySelector('#notes-status').dataset.state === 'saving');
      await page.waitForFunction(() => document.querySelector('#notes-status').dataset.state === 'saved');
      assert.deepEqual(await page.evaluate(() => window.fixture.saves), ['Mock text, never a real note']);

      await page.evaluate(() => window.fixture.loading(true));
      const duration = await page.locator('#loading-line').evaluate(el => getComputedStyle(el).transitionDuration);
      assert.equal(duration, reduced ? '0s' : '0.14s, 0.22s');
      await page.evaluate(() => window.fixture.loading(false));
      await drawer.locator('#btn-drawer-close').click();
      await drawer.waitFor({ state: 'hidden' });
      await toggle.click();
      await drawer.waitFor({ state: 'visible' });
      await page.evaluate(() => window.fixture.offline(true));
      assert.equal(await drawer.isVisible(), false);
      await page.evaluate(() => window.fixture.offline(false));
      assert.equal(await drawer.isVisible(), true);

      if (width === 1440 && !reduced && process.argv[2]) {
        await page.reload();
        await toggle.click();
        await drawer.waitFor({ state: 'visible' });
        await page.evaluate(() => {
          const placeholder = document.createElement('div');
          placeholder.style.cssText = 'position:fixed;z-index:2;inset:42px 344px 0 0;display:grid;place-items:center;background:radial-gradient(ellipse at 34% 28%,#173429 0%,#0a1712 48%,#08110f 86%);text-align:left;';
          placeholder.innerHTML = '<div style="width:min(640px,80%);padding:44px;border:1px solid #345a48;border-radius:24px;background:#10251b;color:#f1faf4"><div style="font-size:12px;letter-spacing:.2em;font-weight:700;color:#8fe3ba">AVERNA · ПРЕВЬЮ ПРИЛОЖЕНИЯ</div><p style="font-size:48px;line-height:1.06;letter-spacing:-.04em;margin:16px 0">IELTS Learning Centre</p><p style="color:#abc5b7;line-height:1.6">Справа — реальная панель Averna Desktop с тестовыми заметками. Сайт здесь не открыт: это демонстрационная заглушка.</p></div>';
          document.body.append(placeholder);
          document.querySelector('#btn-study-drawer').blur();
        });
        await page.mouse.move(0, height - 1);
        await page.waitForFunction(() => document.getAnimations().every(animation => animation.playState === 'finished'));
        await page.screenshot({ path: process.argv[2] });
      }

      await page.evaluate(() => window.fixture.update({ examMode: true, drawerOpen: true }));
      assert.equal(await drawer.isVisible(), false);
      assert.equal(await toggle.isVisible(), false);
      assert.equal(await page.locator('#exam-pill').isVisible(), true);
      assert.equal(await page.locator('.titlebar').evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(12, 10, 13)');
      assert.deepEqual(errors, []);
      await page.close();
      console.log('Renderer checks:', width, 'x', height, reduced ? 'reduced motion' : 'motion');
    }
  } finally {
    await browser.close();
  }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
