// Run against `npm run dev`. Uses an already available Playwright and Chromium;
// no downloads. Optional env: PLAYWRIGHT_MODULE, CHROMIUM_PATH, BASE_URL.
import assert from 'node:assert/strict';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--no-sandbox'] });
try {
  const page = await browser.newPage({ viewport: { width: 360, height: 900 }, reducedMotion: 'reduce' });
  for (const theme of ['night', 'forest', 'beach', 'neon', 'snow']) {
    await page.goto(`${process.env.BASE_URL || 'http://localhost:5173'}/test/browser/race.html?theme=${theme}`);
    await page.locator('[data-racer="1"]').waitFor();
    for (const replay of [false, true]) {
      if (replay) {
        await page.getByRole('button', { name: 'Play the month' }).click();
        await page.getByRole('slider').fill('2');
      }
      for (const selector of ['[data-racer="1"]', '[data-racer="2"]', '[data-milestone="0.75"]']) {
        // Select even if a different open card overlaps this marker.
        await page.locator(selector).evaluate(node => node.click());
        await page.locator('[data-sr-card]').waitFor();
        const result = await page.evaluate(() => {
          const button = document.querySelector('[data-sr-replay] button'), b = button.getBoundingClientRect();
          const c = document.querySelector('[data-sr-card]').getBoundingClientRect();
          return { clear: c.right <= b.left || c.left >= b.right || c.bottom <= b.top || c.top >= b.bottom,
            tappable: button.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)) };
        });
        assert.deepEqual(result, { clear: true, tappable: true }, `${theme}, replay=${replay}, ${selector}`);
      }
      await page.getByRole('button', { name: replay ? 'Close month replay' : 'Play the month' }).click();
      if (!replay) await page.getByRole('button', { name: 'Close month replay' }).click();
    }
    const bubbles = await page.evaluate(() => {
      const m = document.querySelector('.sr-map').getBoundingClientRect();
      return [...document.querySelectorAll('.sr-bob')].map(node => {
        const b = node.getBoundingClientRect(), p = node.parentElement.getBoundingClientRect();
        const overlap = Math.max(0, Math.min(b.right, p.right) - Math.max(b.left, p.left)) * Math.max(0, Math.min(b.bottom, p.bottom) - Math.max(b.top, p.top));
        return { fraction: overlap / (b.width * b.height), inside: b.left >= m.left && b.right <= m.right && b.top >= m.top && b.bottom <= m.bottom };
      });
    });
    assert(bubbles.length > 0);
    for (const bubble of bubbles) { assert(bubble.fraction <= .25); assert(bubble.inside); }
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.evaluate(() => window.scrollTo(0, 1300));
    await page.waitForFunction(() => document.querySelector('.sr-map').dataset.paused === 'true');
    assert(await page.locator('.sr-map').evaluate(node => [...node.querySelectorAll('*')].every(child => getComputedStyle(child).animationPlayState === 'paused')));
    await page.emulateMedia({ reducedMotion: 'reduce' });
    console.log(`${theme}: 360px replay hit targets, emote bounds, offscreen pause passed`);
  }
} finally { await browser.close(); }
