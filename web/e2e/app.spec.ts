import { type Page, devices } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { expect, test, login, USER, PASSWORD, PORT0 } from './fixtures';

const isPhone = (page: Page) => (page.viewportSize()?.width ?? 0) < 900;

/** Safari's on-screen keyboard (there is none under test): the visible part made `px` shorter, so lib/viewport's own
 *  tracking runs. Gives the room then kept at the bottom (--kb: on an iPhone, iOS's form bar too while a box has focus). */
async function safariKeyboard(page: Page, px: number): Promise<number> {
  return page.evaluate(async (px) => {
    const vv = window.visualViewport!;
    Object.defineProperty(vv, 'height', { configurable: true, get: () => innerHeight - px });
    vv.dispatchEvent(new Event('resize'));
    await new Promise((done) => requestAnimationFrame(() => done(null)));
    return parseFloat(document.documentElement.style.getPropertyValue('--kb'));
  }, px);
}

/** Unfolds a menu item's sub-pages (folded to begin with). */
async function unfold(page: Page, screen: string) {
  const b = page.locator(`#nav-drawer .fold[aria-describedby="menu-${screen}"]`);
  if ((await b.getAttribute('aria-expanded')) === 'false') await b.click();
}

/** Answers the confirmation dialog (a destructive action) with its action button. */
async function confirmIn(page: Page, action: string | RegExp) {
  const d = page.getByRole('alertdialog');
  await expect(d).toBeVisible();
  await d.getByRole('button', { name: action, exact: typeof action === 'string' }).click();
  await expect(d).toHaveCount(0);
}

test.beforeEach(async ({ page }) => {
  await login(page);
});

/** The New download dialog (the Library's download button, a tag's New download). */
const newDl = (page: Page) => page.locator('[role="dialog"][aria-modal="true"]');

test('library loads without horizontal overflow', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  // Tiles fill the width: at least 3 columns on a phone.
  const tiles = page.locator('.tile');
  await expect(tiles.first()).toBeVisible();
  const first = await tiles.nth(0).boundingBox();
  const third = await tiles.nth(2).boundingBox();
  expect(first!.y).toBe(third!.y); // same row
});

test('inputs are at least 16px on touch screens (no zoom on focus)', async ({ page }) => {
  test.skip(!isPhone(page), 'phone only');
  await page.goto('/');
  const size = await page.locator('.field input').evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  expect(size).toBeGreaterThanOrEqual(16);
});

/** Unfolds the stacks in scope (folded, only each site's front card can be used). */
/** The Downloads page's tabs: Queue, Subscriptions, History (one shows at a time). */
async function dlTab(page: import('@playwright/test').Page, name: 'Queue' | 'Subscriptions' | 'History') {
  const tab = page.getByRole('tab', { name: new RegExp('^' + name) });
  await tab.click();
  await expect(tab).toHaveAttribute('aria-selected', 'true');
}

async function unfoldStacks(scope: import('@playwright/test').Locator) {
  for (const b of await scope.getByRole('button', { name: /^Show all/ }).all()) await b.click();
}

/** Picks an action (and a choice on its page) from the ⋯ menu of a subscription or group. */
async function rowMenu(page: import('@playwright/test').Page, row: string, item: string, choice?: string) {
  // A queue card has no ⋯: its actions are buttons in it, shown once it's opened (its header: "Details for ...").
  const head = page.getByRole('button', { name: `Details for ${row}`, exact: true });
  if (await head.count()) {
    if ((await head.getAttribute('aria-expanded')) !== 'true') await head.click();
    await page.locator('.item', { has: head }).getByRole('button', { name: new RegExp('^' + item) }).click();
    return;
  }
  // (Opened again if a refresh of the list closed it before it showed - the row re-rendering under the click.)
  const entry = page.getByRole('menuitem', { name: new RegExp('^' + item) });
  for (let i = 0; i < 3; i++) {
    await page.getByRole('button', { name: `More for ${row}`, exact: true }).click();
    if (await entry.waitFor({ timeout: 2000 }).then(() => true, () => false)) break;
  }
  await entry.click();
  if (choice) await page.getByRole('menuitemradio', { name: choice, exact: true }).click();
}

/** Picks a result order ("Oldest imported") in the search bar's Sort and filters menu. */
/** New download from the top bar's downloads menu. */
async function openNewDownload(page: import('@playwright/test').Page) {
  await page.getByRole('button', { name: /^Downloads/ }).click();
  await page.getByRole('dialog', { name: 'Downloads' }).getByRole('button', { name: 'New download' }).click();
}

async function pickSort(page: import('@playwright/test').Page, label: string) {
  const [dir, field] = label.split(' ');
  await page.getByRole('button', { name: 'Filters', exact: true }).click();
  await page.getByRole('button', { name: /^Sort by/ }).click(); // the Sort by page
  await page.getByRole('dialog', { name: 'Sort' }).getByRole('button', { name: new RegExp('^' + field, 'i') }).click(); // its directions
  await page.getByRole('button', { name: new RegExp('^' + dir + ' first') }).click(); // back to the menu
  await expect(page.getByRole('button', { name: /^Sort by/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: /^Sort by/ })).toHaveCount(0);
}

/** The order the menu shows as picked ("Newest uploaded"). */
async function shownSort(page: import('@playwright/test').Page) {
  await page.getByRole('button', { name: 'Filters', exact: true }).click();
  const pick = page.getByRole('button', { name: /^Sort by/ });
  const field = await pick.getAttribute('data-value');
  const dir = await pick.getAttribute('data-dir');
  await page.keyboard.press('Escape');
  return `${dir} ${field}`;
}

for (const [route, total] of [['/', '26 files'], ['/comics', '2 comics']]) {
  test(`top bar: the count stays in place as the first search finishes on ${route}`, async ({ page }) => {
    // Keep the optional wrench from sliding in during the measurement.
    await page.route('**/api/repairs', (route) => route.fulfill({ json: { repairs: [] } }));
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => (release = resolve));
    await page.route('**/api/search?*', async (route) => {
      await waiting;
      await route.continue();
    });
    const count = page.locator('.topbar .count');
    let before;
    try {
      await page.goto(route);
      await expect(count).toHaveText('Searching…');
      await page.evaluate(() => document.fonts.ready.then(() => true));
      before = await count.boundingBox();
    } finally {
      release();
    }
    await expect(count).toHaveText(total);
    expect(await count.boundingBox()).toEqual(before);
  });
}

test('rankings: the empty card starts at its final position after a slow response', async ({ page }) => {
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => (release = resolve));
  await page.route('**/api/rankings?*', async (route) => {
    await waiting;
    await route.fulfill({ json: { first: 0, days: [], files: [] } });
  });
  try {
    await page.goto('/rankings');
    await expect(page.getByText('Counting…')).toBeVisible();
  } finally {
    release();
  }
  const card = page.locator('.page-inner .card.empty');
  await card.waitFor({ state: 'attached' });
  const positions = await card.evaluate(async (el) => {
    const top = () => el.getBoundingClientRect().top;
    const samples = [top()];
    for (let i = 0; i < 16; i++) {
      await new Promise(requestAnimationFrame);
      samples.push(top());
    }
    return samples;
  });
  expect(Math.max(...positions) - Math.min(...positions)).toBeLessThan(1);
});

test('top bar: menu button, logo and the file count above the search bar', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('navigation')).toHaveCount(0);
  const top = (await page.locator('.topbar').boundingBox())!;
  const btn = (await page.getByRole('button', { name: 'Menu' }).boundingBox())!;
  const logo = (await page.locator('.topbar .logo').boundingBox())!;
  await expect(page.locator('.topbar .count')).toHaveText('26 files');
  const sort = (await page.locator('.topbar .count').boundingBox())!;
  const bar = (await page.locator('.field').boundingBox())!;
  for (const b of [btn, logo, sort]) {
    expect(b.y).toBeGreaterThanOrEqual(top.y);
    expect(b.y + b.height).toBeLessThanOrEqual(top.y + top.height + 0.5);
  }
  expect(btn.x).toBeLessThan(logo.x);
  expect(sort.x).toBeGreaterThan(logo.x + logo.width);
  expect(bar.y).toBeGreaterThanOrEqual(top.y + top.height); // search bar below the top bar
  await expect(page.getByText(/under 1 ms|\d ms\b/)).toHaveCount(0); // no search timing any more
  // Other screens keep the bar but not the library's count.
  await page.getByRole('button', { name: 'Menu' }).click();
  await page.getByRole('navigation').getByRole('button', { name: 'Settings' }).click();
  await expect(page.locator('.topbar .logo')).toBeVisible();
  await expect(page.locator('.topbar .count')).toHaveCount(0);
  await page.locator('.topbar .home').click();
  await expect(page.locator('.topbar .count')).toBeVisible();
});

test('navigation: reduced motion also disables the drawer backdrop fade', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/');
  await page.getByRole('button', { name: 'Menu' }).click();
  await expect(page.locator('#nav-drawer')).toBeVisible();
  expect(await page.locator('.shell > .backdrop').evaluate((el) => el.getAnimations().some((a) => Number(a.effect?.getTiming().duration) > 1))).toBe(false);
});

test('navigation: a drawer behind the menu button on every device', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Menu' }).click();
  await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Tags', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Parents' })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Main' })).toHaveCount(0); // closed after picking
  // Tapping outside closes it too.
  await page.getByRole('button', { name: 'Menu' }).click();
  await page.mouse.click(page.viewportSize()!.width - 10, page.viewportSize()!.height / 2);
  await expect(page.getByRole('navigation', { name: 'Main' })).toHaveCount(0);
});

test('typing a tag and a space makes a chip and searches', async ({ page }) => {
  await page.goto('/');
  const input = page.locator('.field input');
  await input.click();
  await input.pressSequentially('blue_s');
  await expect(page.getByRole('option', { name: /blue_sky/ })).toBeVisible();
  await input.pressSequentially('ky ');
  await expect(page.locator('.chip')).toHaveText(/blue_sky/);
  await expect(page.getByText(/^4 files/)).toBeVisible();
  expect(new URL(page.url()).searchParams.get('q')).toBe('blue_sky');
});

test('chip editor: OR alternative', async ({ page }) => {
  await page.goto('/?q=blue_sky');
  await expect(page.getByText(/^4 files/)).toBeVisible();
  await page.locator('.chip').first().click();
  await page.getByRole('button', { name: 'Add alternative (OR)' }).click();
  const editor = page.getByRole('dialog', { name: 'Edit search chip' });
  const alternative = editor.getByRole('combobox', { name: 'Chip text' }).last();
  await alternative.fill('red');
  // Escape dismisses suggestions first. Pressing it before they arrive closes the editor instead.
  await expect(alternative).toHaveAttribute('aria-expanded', 'true');
  await alternative.press('Escape');
  await expect(alternative).toHaveAttribute('aria-expanded', 'false');
  await alternative.press('Enter');
  await expect(page.getByText(/^6 files/)).toBeVisible();
  await expect(page.locator('.chip').first()).toContainText('OR');
  await page.keyboard.press('Escape');
  await expect(editor).toHaveCount(0);
  // A group: each alternative has its own include/exclude toggle.
  await page.locator('.chip-main').first().click();
  await expect(page.getByRole('dialog', { name: 'Edit search chip' }).getByRole('button', { name: /^Included: exclude it/ })).toHaveCount(2);
});

test('viewer: a video stays on screen, playing, when "I came" or the heart is pressed (its details change)', async ({ page }) => {
  test.skip(isPhone(page), 'the same code: once');
  // (settings are shared: put back at the end)
  const put = (v: object) => page.evaluate((v) => fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(v) }), v);
  await page.goto('/');
  await put({ cameButton: true });
  try {
    await page.goto('/?q=' + encodeURIComponent('system:type=video system:has_audio'));
    await page.locator('.tile').first().click();
    const video = page.locator('.slide[data-slot="1"] video');
    await expect(video).toHaveClass(/shown/);
    const v0 = await video.elementHandle();
    for (const button of ['button.came', 'button.fav']) {
      const t0 = await video.evaluate((v: HTMLVideoElement) => v.currentTime);
      await page.locator('.viewer ' + button).first().click();
      await page.waitForTimeout(800);
      // (it was hidden behind its thumbnail while it played on: "the video pauses but the audio keeps playing")
      await expect(video).toHaveClass(/shown/);
      await expect(video).toHaveCSS('opacity', '1');
      expect(await video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(t0);
      expect(await video.evaluate((v, v0) => v === v0, v0)).toBe(true);
    }
    await page.locator('.viewer button.fav').first().click(); // (not a favorite again)
  } finally {
    await put({ cameButton: false });
  }
});

test('view counts: a file shown 2 s is a view with its time (one passed quickly is not); the details say so; the filters find it; Settings can clear them', async ({ page }) => {
  // (the library is shared by the test projects running at once, and the server adds a view within half an hour of
  // the file's last to that one: compared by the time added, not the count)
  const stats = (id: number) =>
    page.evaluate(async (id) => (await (await fetch('/api/files?ids=' + id)).json()).files[0] as { views?: number; view_ms?: number; viewed_at?: number }, id);
  await page.goto('/?q=' + encodeURIComponent('system:type=image'));
  const tiles = page.locator('.sizer > .tile');
  await expect(tiles.nth(2)).toBeVisible();
  const ids = await tiles.evaluateAll((ts) => ts.slice(0, 3).map((t) => Number((t as HTMLElement).dataset.id)));
  const before = await Promise.all(ids.map(stats));
  await tiles.first().click();
  await page.waitForTimeout(2600);
  await page.keyboard.press('ArrowRight'); // the second: passed quickly
  await page.waitForTimeout(300);
  await page.keyboard.press('ArrowRight');
  await page.waitForTimeout(2600);
  await page.keyboard.press('Escape');
  await expect(page.locator('.viewer')).toHaveCount(0);
  await expect.poll(async () => (await stats(ids[0])).view_ms ?? 0).toBeGreaterThanOrEqual((before[0].view_ms ?? 0) + 2000);
  await expect.poll(async () => (await stats(ids[2])).view_ms ?? 0).toBeGreaterThanOrEqual((before[2].view_ms ?? 0) + 2000);
  expect((await stats(ids[1])).view_ms ?? 0).toBe(before[1].view_ms ?? 0);
  expect((await stats(ids[0])).views).toBeGreaterThanOrEqual(1);
  // The filters: viewed in the last hour has it; never viewed doesn't.
  const found = (q: string) => page.evaluate(async (q) => (await (await fetch('/api/search?limit=1000&q=' + encodeURIComponent(q))).json()).ids as number[], q);
  expect(await found('system:views>0 system:viewed<1h')).toContain(ids[0]);
  expect(await found('system:views=0')).not.toContain(ids[0]);
  // Earlier tests on this worker may already have viewed the file we skipped.
  expect((await found('system:views=0')).includes(ids[1])).toBe(!before[1].views);
  // The details: how often and how long, and when last.
  await tiles.first().click();
  if (!(await page.locator('.viewer aside.panel').isVisible())) await page.getByRole('button', { name: 'Details' }).click();
  const panel = page.locator('.viewer aside.panel');
  await expect(panel.locator('dl > div', { has: page.locator('dt', { hasText: /^Viewed$/ }) })).toContainText(/\d+ times? · \d+ seconds?/);
  await expect(panel.locator('dl > div', { has: page.locator('dt', { hasText: 'Last viewed' }) })).toContainText('Today at');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  // A video: the time it played (paused, it isn't counted on).
  await page.goto('/?q=' + encodeURIComponent('system:type=video'));
  const vid = Number(await tiles.first().getAttribute('data-id'));
  const vBefore = (await stats(vid)).view_ms ?? 0;
  await tiles.first().click();
  const video = page.locator('.slide[data-slot="1"] video');
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(3.5);
  await video.evaluate((v: HTMLVideoElement) => v.pause());
  await page.waitForTimeout(1500);
  await page.keyboard.press('Escape');
  await expect(page.locator('.viewer')).toHaveCount(0);
  await expect.poll(async () => (await stats(vid)).view_ms ?? 0).toBeGreaterThanOrEqual(vBefore + 3000);
  expect((await stats(vid)).view_ms ?? 0).toBeLessThan(vBefore + 5500);
  // The filter menu has the Views group; a chip reads in words.
  await page.goto('/?q=' + encodeURIComponent('system:views=0 system:viewed>30d'));
  await expect(page.locator('.chip', { hasText: 'never viewed' })).toBeVisible();
  await expect(page.locator('.chip', { hasText: 'not viewed in the last 30 days' })).toBeVisible();
  // Settings: Count views, and Clear all views (asks first; answered here - the library is shared).
  await page.route('**/api/views/clear', (r) => r.fulfill({ json: { removed: 7 } }));
  await page.goto('/settings/viewing');
  await expect(page.getByRole('checkbox', { name: /Count views/ })).toBeChecked();
  await page.getByRole('button', { name: 'Clear all views' }).click();
  await confirmIn(page, 'Clear all views');
  await expect(page.getByText('Cleared 7 views')).toBeVisible();
});
test('settings: clearing the deleted forever list asks first', async ({ page }) => {
  let cleared = 0;
  await page.route('**/api/trash/forget', (r) => {
    cleared++;
    return r.fulfill({ json: { forgotten: 3 } });
  });
  await page.goto('/settings/library');
  // (in line with its label: no indent)
  const label = (await page.getByText('Deleted forever', { exact: true }).boundingBox())!;
  const button = (await page.getByRole('button', { name: 'Clear the list' }).boundingBox())!;
  expect(Math.abs(button.x - label.x)).toBeLessThan(1);
  await page.getByRole('button', { name: 'Clear the list' }).click();
  await expect(page.getByText('Clear the deleted forever list?')).toBeVisible();
  expect(cleared).toBe(0);
  await confirmIn(page, 'Clear the list');
  await expect(page.getByText('3 files can be downloaded again')).toBeVisible();
  expect(cleared).toBe(1);
});
test('viewer: open, swipe to the next file, swipe down to close', async ({ page }) => {
  await page.goto('/');
  await page.locator('.tile').nth(0).click();
  await expect(page.getByText('1 / 26')).toBeVisible();

  // Swipe left with a drag (pointer events, like a finger).
  const stage = page.locator('.stage');
  const box = (await stage.boundingBox())!;
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + box.width * 0.8, y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.5, y, { steps: 5 });
  await page.mouse.move(box.x + box.width * 0.2, y, { steps: 5 });
  await page.mouse.up();
  await expect(page.getByText('2 / 26')).toBeVisible();

  // Swipe down closes.
  const x = box.x + box.width / 2;
  await page.mouse.move(x, box.y + 100);
  await page.mouse.down();
  await page.mouse.move(x, box.y + 250, { steps: 5 });
  await page.mouse.move(x, box.y + 400, { steps: 5 });
  await page.mouse.up();
  await expect(page.locator('.viewer')).toHaveCount(0);
});

test('viewer: the file being viewed has no tile behind it (dragging down shows an empty place to shrink into), and gets it back once closed', async ({ page }) => {
  await page.goto('/');
  const tile = page.locator('.tile').nth(2);
  const id = await tile.getAttribute('data-id');
  await tile.click();
  await expect(page.getByText('3 / 26')).toBeVisible();
  const behind = page.locator(`.tile[data-id="${id}"]`);
  await expect(behind).toHaveCSS('visibility', 'hidden');
  // Dragged down a little (the viewer fades, the grid shows): still no tile there.
  const box = (await page.locator('.stage').boundingBox())!;
  const x = box.x + box.width / 2;
  await page.mouse.move(x, box.y + 100);
  await page.mouse.down();
  await page.mouse.move(x, box.y + 160, { steps: 5 });
  await expect(behind).toHaveCSS('visibility', 'hidden');
  await page.mouse.up();
  // Closed: the picture lands on its place, which shows its tile again - its badges fading in (landed).
  await behind.evaluate((t) => {
    (window as any).landed = false;
    new MutationObserver(() => t.classList.contains('landed') && ((window as any).landed = true)).observe(t, { attributes: true });
  });
  await page.keyboard.press('Escape');
  await expect(page.locator('.viewer')).toHaveCount(0);
  await expect(behind).toHaveCSS('visibility', 'visible');
  await expect.poll(() => page.evaluate(() => (window as any).landed)).toBe(true);
});

test('videos play inline, with their sound (unless Start videos muted is on), with our own controls', async ({ page }) => {
  await page.goto('/?q=system:type%3Dvideo');
  await expect(page.getByText(/^2 files/)).toBeVisible();
  await page.locator('.tile').nth(0).click();
  const video = page.locator('.viewer video');
  await expect(video).toHaveCount(1);
  const attrs = await video.evaluate((v: HTMLVideoElement) => ({
    playsinline: v.hasAttribute('playsinline'),
    controls: v.controls,
    muted: v.muted,
  }));
  expect(attrs).toEqual({ playsinline: true, controls: false, muted: false }); // (the default since 2026-10-26)
  await expect(page.getByRole('slider', { name: 'Position' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Mute', exact: true })).toBeVisible();
  // Once the video shows a frame, its thumbnail underneath is hidden (no edge peeking out).
  const under = page.locator('.viewer .slide[data-slot="1"] img.under');
  await expect(under).toBeHidden();
  // ...and it lay exactly in the video's picture, not a few pixels bigger (it showed around it while that faded in).
  const fit = await page.locator('.viewer .slide[data-slot="1"]').evaluate((s) => {
    const v = s.querySelector('video')!;
    const r = v.getBoundingClientRect();
    const k = Math.min(r.width / v.videoWidth, r.height / v.videoHeight);
    const u = s.querySelector('img.under')!.getBoundingClientRect();
    return [u.width - v.videoWidth * k, u.height - v.videoHeight * k, u.left + u.width / 2 - (r.left + r.width / 2), u.top + u.height / 2 - (r.top + r.height / 2)];
  });
  for (const d of fit) expect(Math.abs(d)).toBeLessThan(1);
});

test('tall and wide images fit the viewer', async ({ page }) => {
  for (const q of ['system:height>2000', 'system:width>3000']) {
    await page.goto('/?q=' + encodeURIComponent(q));
    await page.locator('.tile').first().click();
    const img = page.locator('.viewer .slide[data-slot="1"] img:not(.under)');
    await expect(img).toBeVisible();
    const b = (await img.boundingBox())!;
    const vp = page.viewportSize()!;
    expect(b.width).toBeLessThanOrEqual(vp.width + 1);
    expect(b.height).toBeLessThanOrEqual(vp.height + 1);
    await page.keyboard.press('Escape');
  }
});

test('reload reopens the open file', async ({ page }) => {
  await page.goto('/');
  await page.locator('.tile').nth(3).click();
  await expect(page.getByText('4 / 26')).toBeVisible();
  await page.reload();
  await expect(page.getByText('4 / 26')).toBeVisible();
});

test('tagging from the viewer: the pencil edits (add, remove), the check saves', async ({ page }) => {
  await page.goto('/');
  await page.locator('.tile').nth(10).click();
  await page.getByRole('button', { name: 'Details', exact: true }).click(); // hidden by default
  const panel = page.locator('.viewer aside.panel');
  await expect(panel.getByRole('button', { name: /^Remove / })).toHaveCount(0); // no × until editing
  await expect(panel.getByRole('combobox', { name: 'Add tags' })).toHaveCount(0);
  const tagsOf = () =>
    page.evaluate(async () => {
      const i = Number(new URL(location.href).searchParams.get('f'));
      return ((await (await fetch('/api/files/' + i + '/tags')).json()).tags as { tag: string }[]).map((t) => t.tag);
    });
  // Add: shown at once (not saved yet), saved with the check.
  await panel.getByRole('button', { name: 'Edit tags' }).click();
  const add = panel.getByRole('combobox', { name: 'Add tags' });
  await add.pressSequentially('e2e_tag');
  await add.press('Enter');
  await expect(panel.getByRole('button', { name: 'e2e_tag', exact: true })).toBeVisible();
  await expect(panel.getByText('1 to add')).toBeVisible();
  expect(await tagsOf()).not.toContain('e2e_tag');
  await panel.getByRole('button', { name: 'Save tags' }).click();
  await expect(page.getByText(/^Saved the tags of file #\d+ \(added 1\)$/)).toBeVisible();
  await expect.poll(tagsOf).toContain('e2e_tag');
  await expect(panel.getByRole('button', { name: 'Edit tags' })).toBeVisible();
  // Remove: × marks it, × again keeps it, × once more and save removes it.
  await panel.getByRole('button', { name: 'Edit tags' }).click();
  await panel.getByRole('button', { name: 'Remove e2e_tag' }).click();
  await panel.getByRole('button', { name: 'Keep e2e_tag' }).click();
  await panel.getByRole('button', { name: 'Remove e2e_tag' }).click();
  await expect(panel.getByText('1 to remove')).toBeVisible();
  await panel.getByRole('button', { name: 'Save tags' }).click();
  await expect.poll(tagsOf).not.toContain('e2e_tag');
  await expect(panel.getByRole('button', { name: 'e2e_tag', exact: true })).toHaveCount(0);
});

test('video gestures: double-tap seeks, hold plays at 2x, tap hides controls', async ({ page }) => {
  test.skip(test.info().project.name !== 'iphone', 'touch gestures (a mouse: a click zooms or plays/pauses, keys seek)');
  await page.goto('/?q=system:type%3Dvideo%20system:has_audio');
  await page.locator('.tile').first().click();
  const video = page.locator('.viewer video');
  await expect(video).toHaveCount(1);
  const time = () => video.evaluate((v: HTMLVideoElement) => v.currentTime);

  await expect.poll(time).toBeGreaterThan(0.2); // playing (muted autoplay)

  const box = (await page.locator('.stage').boundingBox())!;
  const y = box.y + box.height / 2;

  // Double tap on the right third: +10 s.
  const before = await time();
  await page.mouse.dblclick(box.x + box.width * 0.85, y);
  await expect(page.locator('.flash.right')).toBeVisible(); // shown briefly
  await expect.poll(time).toBeGreaterThan(before + 8);

  // Press and hold: 2x while held, back to normal on release.
  await page.mouse.move(box.x + box.width / 2, y);
  await page.mouse.down();
  await page.waitForTimeout(700);
  expect(await video.evaluate((v: HTMLVideoElement) => v.playbackRate)).toBe(2);
  await expect(page.locator('.flash.hold')).toBeVisible();
  await page.mouse.up();
  expect(await video.evaluate((v: HTMLVideoElement) => v.playbackRate)).toBe(1);

  // A single tap hides the controls (after the double-tap window).
  await page.waitForTimeout(400);
  await page.mouse.click(box.x + box.width / 2, y);
  await expect(page.locator('.viewer .top')).toHaveClass(/hide/);
});

/** The current image's zoom scale (1 = not zoomed). */
async function imageScale(page: Page) {
  return page.locator('.viewer .slide[data-slot="1"] img:not(.under)').evaluate((img) => {
    const t = getComputedStyle(img).transform;
    return t === 'none' ? 1 : new DOMMatrix(t).a;
  });
}

test('details are hidden by default; swipe up opens them', async ({ page }) => {
  await page.goto('/?q=system:type%3Dimage');
  await page.locator('.tile').first().click();
  await expect(page.locator('.viewer aside.panel')).toHaveCount(0);
  const box = (await page.locator('.stage').boundingBox())!;
  const x = box.x + box.width / 2;
  await page.mouse.move(x, box.y + box.height * 0.7);
  await page.mouse.down();
  await page.mouse.move(x, box.y + box.height * 0.5, { steps: 4 });
  await page.mouse.move(x, box.y + box.height * 0.3, { steps: 4 });
  await page.mouse.up();
  await expect(page.locator('.viewer aside.panel')).toBeVisible();
});

test('images: zoom to 100 % (phones: a double tap; a mouse: a click) and back to fit; the size shows at the top (phones: while it changes)', async ({ page }) => {
  await page.goto('/?q=system:type%3Dimage');
  await page.locator('.tile').first().click();
  const box = (await page.locator('.stage').boundingBox())!;
  const pct = page.locator('.viewer .pct');
  const mouseUI = test.info().project.name !== 'iphone';
  // Wide screens: always there. Phones (the controls split top and bottom): only a moment while it changes.
  let fitted = '';
  if (mouseUI) {
    await expect(pct).toHaveText(/^\d+ %$/); // fitted: some %
    fitted = (await pct.textContent())!;
  } else {
    await page.waitForTimeout(500);
    await expect(pct).toHaveCount(0); // (not on opening)
    await page.keyboard.press('ArrowRight'); // another file: its own fit is no zoom - nothing shows
    await page.waitForTimeout(300);
    await expect(pct).toHaveCount(0);
    await page.keyboard.press('ArrowLeft');
    await page.waitForTimeout(500);
  }
  const zoom = () =>
    mouseUI ? page.mouse.click(box.x + box.width / 2, box.y + box.height / 2) : page.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 2);
  await zoom();
  await expect(pct).toHaveText('100 %');
  await expect.poll(() => imageScale(page)).toBeGreaterThan(1);
  await page.waitForTimeout(400);
  await zoom();
  await expect.poll(() => imageScale(page)).toBe(1);
  if (mouseUI) await expect(pct).toHaveText(fitted);
  else {
    await expect(pct).toHaveText(/^\d+ %$/); // (the fitted size, a moment)
    await expect(pct).toHaveCount(0, { timeout: 4000 }); // then gone
  }
  if (mouseUI) await expect(page.locator('.viewer .top')).not.toHaveClass(/hide/); // a mouse never hides the controls
});

test('a mouse: moving to the next file is instant (no slide); a click on a video plays/pauses it', async ({ page }) => {
  test.skip(test.info().project.name === 'iphone', 'a mouse');
  await page.goto('/');
  await page.locator('.tile').nth(1).click();
  await expect(page.getByText(/^2 \/ /)).toBeVisible();
  await page.keyboard.press('ArrowLeft');
  expect(await page.locator('.viewer .track .slide.animate').count()).toBe(0);
  await expect(page.getByText(/^1 \/ /)).toBeVisible(); // at once
  // Still instant after a click zoomed in and back out.
  await page.goto('/?q=system:type%3Dimage');
  await page.locator('.tile').first().click();
  await expect(page.getByText(/^1 \/ /)).toBeVisible();
  await expect(page.locator('.viewer .pct')).toBeVisible();
  const stage = (await page.locator('.stage').boundingBox())!;
  await page.mouse.click(stage.x + stage.width / 2, stage.y + stage.height / 2);
  await expect.poll(() => imageScale(page)).toBeGreaterThan(1);
  await page.mouse.click(stage.x + stage.width / 2, stage.y + stage.height / 2);
  await expect.poll(() => imageScale(page)).toBe(1);
  await page.keyboard.press('ArrowRight');
  expect(await page.locator('.viewer .track .slide.animate').count()).toBe(0);
  await expect(page.getByText(/^2 \/ /)).toBeVisible();
  // A drag with the mouse held down still slides on when let go.
  await page.mouse.move(stage.x + stage.width * 0.8, stage.y + stage.height / 2);
  await page.mouse.down();
  await page.mouse.move(stage.x + stage.width * 0.2, stage.y + stage.height / 2, { steps: 8 });
  await page.mouse.up();
  expect(await page.locator('.viewer .track .slide.animate').count()).toBeGreaterThan(0);
  await expect(page.getByText(/^3 \/ /)).toBeVisible();
  await page.goto('/?q=system:type%3Dvideo%20system:has_audio');
  await page.locator('.tile').first().click();
  const video = page.locator('.viewer video');
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(false);
  const box = (await page.locator('.stage').boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(true);
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(false);
  await expect(page.locator('.viewer .pct')).toHaveCount(0); // videos don't zoom
});

test('images: pinch zooms (two touch pointers)', async ({ page }) => {
  await page.goto('/?q=system:type%3Dimage');
  await page.locator('.tile').first().click();
  await expect(page.locator('.viewer .slide[data-slot="1"] img:not(.under)')).toBeVisible();
  await page.locator('.stage').evaluate((stage) => {
    const r = stage.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const fire = (type: string, id: number, x: number) =>
      stage.dispatchEvent(
        new PointerEvent(type, { pointerId: id, pointerType: 'touch', clientX: x, clientY: cy, button: 0, bubbles: true }),
      );
    fire('pointerdown', 11, cx - 40);
    fire('pointerdown', 12, cx + 40);
    for (let d = 40; d <= 120; d += 20) {
      fire('pointermove', 11, cx - d);
      fire('pointermove', 12, cx + d);
    }
    fire('pointerup', 11, cx - 120);
    fire('pointerup', 12, cx + 120);
  });
  expect(await imageScale(page)).toBeGreaterThan(2.5); // 240 / 80 = 3x
});

test('Back closes the viewer and stays in the library', async ({ page }) => {
  await page.goto('/');
  await page.locator('.tile').nth(2).click();
  await expect(page.locator('.viewer')).toHaveCount(1);
  await page.goBack();
  await expect(page.locator('.viewer')).toHaveCount(0);
  await expect(page.getByText(/^26 files/)).toBeVisible();
  expect(new URL(page.url()).pathname).toBe('/');
});

test('desktop: wheel moves, ctrl+wheel zooms, middle-click closes (not while zoomed: it pans)', async ({ page }) => {
  test.skip(isPhone(page), 'desktop only');
  await page.goto('/?q=system:type%3Dimage');
  await page.locator('.tile').first().click();
  const box = (await page.locator('.stage').boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, 120);
  await expect(page.getByText(/^2 \/ /)).toBeVisible();
  // As fast as the wheel turns: five quick clicks, five files (no waiting between).
  await page.locator('.stage').evaluate((el) => {
    for (let k = 0; k < 5; k++) el.dispatchEvent(new WheelEvent('wheel', { deltaY: 100, bubbles: true, cancelable: true }));
  });
  await expect(page.getByText(/^7 \/ /)).toBeVisible();
  // A trackpad's small steps add up: 10 x 15 px is one file, not ten.
  await page.locator('.stage').evaluate((el) => {
    for (let k = 0; k < 10; k++) el.dispatchEvent(new WheelEvent('wheel', { deltaY: -15, bubbles: true, cancelable: true }));
  });
  await expect(page.getByText(/^6 \/ /)).toBeVisible();
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -200);
  await page.keyboard.up('Control');
  await expect.poll(() => imageScale(page)).toBeGreaterThan(1.5);
  // Zoomed, the middle button is for panning: it doesn't close.
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2, { button: 'middle' });
  await expect(page.locator('.viewer')).toBeVisible();
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2); // back to the fit
  await expect.poll(() => imageScale(page)).toBe(1);
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2, { button: 'middle' });
  await expect(page.locator('.viewer')).toHaveCount(0);
});

test('desktop: a trackpad - two fingers sideways follow, then go on (one file per swipe, its glide too) or spring back; zoomed, two fingers move the picture', async ({ page }) => {
  test.skip(isPhone(page), 'desktop only');
  await page.goto('/?q=system:type%3Dimage');
  await page.locator('.tile').first().click();
  await expect(page.getByText(/^1 \/ /)).toBeVisible();
  const box = (await page.locator('.stage').boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  /** A swipe: small sideways steps a frame apart (positive: fingers to the left, the next file). */
  const swipe = (steps: number[]) =>
    page.locator('.stage').evaluate(async (el, steps) => {
      for (const d of steps) {
        el.dispatchEvent(new WheelEvent('wheel', { deltaX: d, bubbles: true, cancelable: true }));
        await new Promise((r) => requestAnimationFrame(r));
      }
    }, steps);
  const slide = page.locator('.viewer .slide[data-slot="1"]');
  // Short of far enough: it followed, then springs back - still the first.
  await swipe([10, 10, 10]);
  await page.waitForTimeout(400);
  await expect(page.getByText(/^1 \/ /)).toBeVisible();
  // Far enough, with a long glide after: one file on, not two.
  await swipe([20, 30, 40, 40, 30, 25, 20, 15, 12, 10, 8, 6, 5, 4, 3, 2, 2, 1, 1]);
  await expect(page.getByText(/^2 \/ /)).toBeVisible();
  await page.waitForTimeout(400);
  await expect(page.getByText(/^2 \/ /)).toBeVisible();
  // Back the other way.
  await swipe([-30, -40, -50, -40, -20]);
  await expect(page.getByText(/^1 \/ /)).toBeVisible();
  // Before the first file: it gives a little and comes back.
  await swipe([-30, -40, -50, -40, -20]);
  await page.waitForTimeout(400);
  await expect(page.getByText(/^1 \/ /)).toBeVisible();
  await expect.poll(async () => Math.round((await slide.boundingBox())!.x - box.x)).toBe(0); // (back in place)
  // Zoomed (a pinch: Ctrl + wheel), two fingers move the picture instead of zooming or going on.
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -200);
  await page.keyboard.up('Control');
  await expect.poll(() => imageScale(page)).toBeGreaterThan(1.5);
  await page.waitForTimeout(500);
  const scale = await imageScale(page);
  const at = () => page.locator('.viewer .slide[data-slot="1"] img:not(.under)').evaluate((el) => el.getBoundingClientRect().left);
  const before = await at();
  await page.locator('.stage').evaluate((el) => {
    for (let k = 0; k < 6; k++) el.dispatchEvent(new WheelEvent('wheel', { deltaX: -10, deltaY: 0, bubbles: true, cancelable: true }));
  });
  await expect.poll(at).toBeGreaterThan(before + 20); // fingers to the right: the picture moves right
  expect(await imageScale(page)).toBeCloseTo(scale, 2);
  await expect(page.getByText(/^1 \/ /)).toBeVisible();
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2); // back to the fit
  await expect.poll(() => imageScale(page)).toBe(1);
  await page.waitForTimeout(500);
  /** Two fingers up or down (negative: down): a Windows touchpad's fractional steps. */
  const vertical = (steps: number[]) =>
    page.locator('.stage').evaluate(async (el, steps) => {
      for (const d of steps) {
        el.dispatchEvent(new WheelEvent('wheel', { deltaY: d, bubbles: true, cancelable: true }));
        await new Promise((r) => requestAnimationFrame(r));
      }
    }, steps);
  // Up: the details open.
  await vertical([12.5, 20.5, 25.5, 20.5, 10.5, 5.5]);
  await expect(page.locator('.viewer aside.panel')).toBeVisible();
  await page.keyboard.press('i'); // (closed again)
  await expect(page.locator('.viewer aside.panel')).toHaveCount(0);
  await page.waitForTimeout(400);
  // A little down: it gives, then comes back; far enough down, the viewer closes.
  await vertical([-10.5, -10.5, -10.5]);
  await page.waitForTimeout(400);
  await expect(page.locator('.viewer')).toBeVisible();
  await vertical([-20.5, -30.5, -40.5, -40.5, -30.5]);
  await expect(page.locator('.viewer')).toHaveCount(0);
});

test("phones: after closing the viewer with a swipe down, one tap on the top bar works (the browser drops that tap's click: the app clicks it)", async ({ browser, baseURL }, info) => {
  test.skip(info.project.name !== 'desktop-chromium', "real touches: Chromium (CDP) on a phone's screen");
  const ctx = await browser.newContext({ ...devices['Pixel 7'], baseURL, locale: 'en-US' });
  const page = await ctx.newPage();
  await login(page);
  await page.goto('/?q=system:type%3Dimage');
  await page.locator('.tile').first().waitFor();
  await page.waitForTimeout(600);
  const cdp = await ctx.newCDPSession(page);
  const touch = (type: string, x = 0, y = 0) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
  const tap = async (box: { x: number; y: number; width: number; height: number }) => {
    await touch('touchStart', box.x + box.width / 2, box.y + box.height / 2);
    await touch('touchEnd');
  };
  await tap((await page.locator('.tile').first().boundingBox())!);
  await expect(page.locator('.viewer')).toBeVisible();
  await page.waitForTimeout(700);
  // A quick swipe down: closed (the swipe ends at speed - the browser thinks a fling goes on)
  await touch('touchStart', 200, 300);
  for (let k = 1; k <= 8; k++) {
    await touch('touchMove', 200, 300 + k * 35);
    await page.waitForTimeout(16);
  }
  await touch('touchEnd');
  await expect(page.locator('.viewer')).toHaveCount(0);
  await page.waitForTimeout(500);
  // One tap on the menu button: the menu opens (it took two)
  await tap((await page.getByRole('button', { name: 'Menu' }).boundingBox())!);
  await expect(page.locator('#nav-drawer')).toBeVisible();
  await ctx.close();
});

test("phones: a tap on the viewer's controls right after a swipe presses it (the browser drops the click of a tap that stops a fling)", async ({ browser, baseURL }, info) => {
  test.skip(info.project.name !== 'desktop-chromium', "real touches: Chromium (CDP) on a phone's screen");
  const ctx = await browser.newContext({ ...devices['Pixel 7'], baseURL, locale: 'en-US' });
  const page = await ctx.newPage();
  await login(page);
  await page.goto('/?q=system:type%3Dimage');
  await page.locator('.tile').first().tap();
  await expect(page.getByText(/^1 \/ /)).toBeVisible();
  await page.waitForTimeout(800);
  const cdp = await ctx.newCDPSession(page);
  const touch = (type: string, x = 0, y = 0) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
  // A swipe to the next picture, quick (it ends at speed)...
  await touch('touchStart', 330, 400);
  for (let k = 1; k <= 8; k++) {
    await touch('touchMove', 330 - k * 30, 400);
    await page.waitForTimeout(16);
  }
  await touch('touchEnd');
  await expect(page.getByText(/^2 \/ /)).toBeVisible();
  await page.waitForTimeout(500);
  // ...then one tap on the heart: pressed (it took a second tap)
  const fav = page.locator('.viewer .actions button.fav');
  const b = (await fav.boundingBox())!;
  await touch('touchStart', b.x + b.width / 2, b.y + b.height / 2);
  await touch('touchEnd');
  await expect(fav).toHaveAttribute('aria-pressed', 'true');
  // ...and only once (the browser's own click, when it comes, doesn't press it again)
  await page.waitForTimeout(500);
  await expect(fav).toHaveAttribute('aria-pressed', 'true');
  await touch('touchStart', b.x + b.width / 2, b.y + b.height / 2);
  await touch('touchEnd');
  await expect(fav).toHaveAttribute('aria-pressed', 'false');
  await ctx.close();
});

test('desktop: a trackpad - a swipe right after another (its glide still arriving) still goes on; the next swipe works without moving the pointer', async ({ page }) => {
  test.skip(isPhone(page), 'desktop only');
  const start = Date.now();
  await page.clock.install({ time: start });
  await page.goto('/?q=system:type%3Dimage');
  await page.locator('.tile').first().click();
  await expect(page.getByText(/^1 \/ /)).toBeVisible();
  await expect(page.locator('.viewer:not(.hidden)')).toBeVisible();
  const box = (await page.locator('.stage').boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  // Real wheel events (sent where the pointer is, as the browser does), the pointer not moving between swipes:
  // a swipe, its glide dying away, and the next swipe straight after.
  const swipe = [20, 35, 45, 40, 30, 20, 12, 8, 5, 3, 2, 1];
  // Keep the native wheel events, but space them by 30 ms of page time.
  // WebKit automation can take longer than the 150 ms gesture break between two steps.
  await page.clock.pauseAt(start + 60_000);
  for (const position of [2, 3, 4]) {
    for (const d of swipe) {
      await page.mouse.wheel(d, 0);
      await page.clock.runFor(30);
    }
    await expect(page.getByText(new RegExp('^' + position + ' / '))).toBeVisible();
  }
});

/** Simulated touch on the grid (Playwright's touchscreen can only tap). */
async function touchGrid(page: Page, steps: { type: 'down' | 'move' | 'up'; tile: number; wait?: number }[]) {
  for (const s of steps) {
    const box = (await page.locator(`.tile[data-i="${s.tile}"]:visible`).boundingBox())!;
    await page.locator('.scroller:visible').evaluate(
      (el, { type, x, y }) => {
        const target = document.elementFromPoint(x, y) ?? el;
        target.dispatchEvent(
          new PointerEvent('pointer' + type, { pointerId: 7, pointerType: 'touch', clientX: x, clientY: y, button: 0, bubbles: true }),
        );
      },
      { type: s.type, x: box.x + box.width / 2, y: box.y + box.height / 2 },
    );
    if (s.wait) await page.waitForTimeout(s.wait);
  }
}

test('grid: long-press menu, then selection mode and bulk tagging', async ({ page }) => {
  await page.goto('/?q=system:type%3Dimage');
  await expect(page.locator('.tile[data-i="0"]')).toBeVisible();

  // Long-press (touch) or right-click (mouse) opens the file menu.
  if (isPhone(page)) await touchGrid(page, [{ type: 'down', tile: 0, wait: 600 }, { type: 'up', tile: 0 }]);
  else await page.locator('.tile[data-i="0"]').click({ button: 'right' });
  await expect(page.getByRole('menu')).toBeVisible();
  await page.getByRole('menuitem', { name: 'Select' }).click();
  await expect(page.getByText('1 selected')).toBeVisible();

  // In selection mode a tap selects instead of opening.
  await page.locator('.tile[data-i="1"]').click();
  await expect(page.getByText('2 selected')).toBeVisible();
  await expect(page.locator('.viewer')).toHaveCount(0);

  // Bulk add a tag to both.
  await page.getByRole('toolbar').getByRole('button', { name: 'Tags', exact: true }).click();
  const box = page.getByRole('combobox', { name: 'Add tags to the selected files' });
  const bulkTag = 'bulk_e2e_' + Date.now().toString(36); // (new each run: the files keep it - a second run on the same server found it there)
  await box.fill(bulkTag);
  await box.press('Enter');
  await expect(page.getByText('1 to add')).toBeVisible();
  await page.getByRole('dialog', { name: 'Tags of the selected files' }).getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText(/Saved for 2 files: added 1 tag/)).toBeVisible();

  await page.goto('/?q=' + bulkTag);
  await expect(page.getByText(/^2 files/)).toBeVisible();
});

test('grid: drag across thumbnails selects them', async ({ page }) => {
  await page.goto('/?q=system:type%3Dimage');
  await expect(page.locator('.tile[data-i="4"]')).toBeVisible();
  if (isPhone(page)) {
    // Long-press, then slide over tiles 0..4.
    await touchGrid(page, [
      { type: 'down', tile: 0, wait: 600 },
      { type: 'move', tile: 1 },
      { type: 'move', tile: 4 },
      { type: 'up', tile: 4 },
    ]);
  } else {
    const a = (await page.locator('.tile[data-i="0"]').boundingBox())!;
    const b = (await page.locator('.tile[data-i="4"]').boundingBox())!;
    await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
    await page.mouse.down();
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 8 });
    await page.mouse.up();
  }
  await expect(page.getByText('5 selected')).toBeVisible();
  await expect(page.locator('.viewer')).toHaveCount(0);
});

test('grid: ctrl/shift-click select, bulk delete with undo', async ({ page }) => {
  test.skip(isPhone(page), 'desktop only');
  await page.goto('/?q=system:type%3Dimage');
  await page.locator('.tile[data-i="0"]').click({ modifiers: ['Control'] });
  await page.locator('.tile[data-i="3"]').click({ modifiers: ['Shift'] });
  await expect(page.getByText('4 selected')).toBeVisible();
  await page.locator('.tile[data-i="5"]').click({ modifiers: ['Control'] });
  await expect(page.getByText('5 selected')).toBeVisible();

  await page.getByRole('button', { name: 'Delete selected' }).click();
  const dialog = page.getByRole('alertdialog', { name: 'Delete 5 files?' });
  await expect(dialog.locator('.thumbs img')).toHaveCount(3); // what goes, in pictures
  await confirmIn(page, 'Delete 5');
  await expect(page.getByText(/^19 files/)).toBeVisible();
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByText(/^24 files/)).toBeVisible();
});

test('viewer: the next image keeps its element (no reload flash) and fast moves are not throttled', async ({ page }) => {
  await page.goto('/?q=system:type%3Dimage');
  await page.locator('.tile').first().click();
  await expect(page.getByText(/^1 \/ /)).toBeVisible();

  // Mark the preloaded next image, move, and check the current image is that same element.
  await page.locator('.viewer .slide[data-slot="2"] img:not(.under)').evaluate((img) => ((img as any).__marker = 'next'));
  await page.keyboard.press('ArrowRight');
  await expect(page.getByText(/^2 \/ /)).toBeVisible();
  await expect
    .poll(() => page.locator('.viewer .slide[data-slot="1"] img:not(.under)').evaluate((img) => (img as any).__marker ?? null))
    .toBe('next');

  // Four quick moves in a row all count (a move in progress is finished, not ignored).
  for (let k = 0; k < 4; k++) await page.keyboard.press('ArrowRight');
  await expect(page.getByText(/^6 \/ /)).toBeVisible();
});


test('the app fills the whole window', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible();
  const fill = await page.evaluate(() => {
    const r = document.getElementById('app')!.getBoundingClientRect();
    return { top: r.top, bottom: r.bottom, h: innerHeight, w: r.width, iw: innerWidth };
  });
  expect(fill.top).toBe(0);
  expect(fill.bottom).toBe(fill.h);
  expect(fill.w).toBe(fill.iw);
});

test('sort menu: kept apart from the search, default sort setting', async ({ page }) => {
  const firstId = () =>
    page.evaluate(async () => {
      const p = new URL(location.href).searchParams;
      const q = (p.get('q') ?? '') + (p.get('sort') ? ' sort:' + p.get('sort') : '');
      const r = await (await fetch('/api/search?limit=1&q=' + encodeURIComponent(q))).json();
      return r.ids[0] as number;
    });
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible();
  const newest = await firstId();

  await pickSort(page, 'Oldest imported');
  await expect(page.getByRole('button', { name: 'Filters', exact: true }).locator('.dot')).toBeVisible(); // not the default order
  await expect.poll(() => new URL(page.url()).searchParams.get('sort')).toBe('imported_asc');
  expect(new URL(page.url()).searchParams.get('q') ?? '').toBe('');
  await expect(page.locator('.chip')).toHaveCount(0); // no sort chip
  await expect.poll(firstId).toBe(1);

  // A sort typed into the search goes to the menu, not into the chips.
  const input = page.getByPlaceholder(/Tag search/);
  await input.fill('sort:imported');
  await input.press('Enter');
  await expect.poll(() => new URL(page.url()).searchParams.get('sort')).toBe('imported');
  await expect(page.locator('.chip')).toHaveCount(0);
  expect(await shownSort(page)).toBe('Newest imported');
  expect(await firstId()).toBe(newest); // (no upload times in the test library: the same order as the default)

  // Default sort from Settings (shared, on the server) applies when nothing else is picked.
  const setSetting = (values: Record<string, unknown>) =>
    page.evaluate((v) => fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(v) }), values);
  await setSetting({ defaultSort: 'imported_asc' });
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible();
  expect(await shownSort(page)).toBe('Oldest imported');
  await expect(page.getByRole('button', { name: 'Filters', exact: true }).locator('.dot')).toHaveCount(0); // it's the default
  expect(new URL(page.url()).searchParams.get('sort')).toBeNull(); // the default isn't written to the URL
  await setSetting({ defaultSort: 'uploaded' });
});

test('settings are shared through the server; top spacing stays on the device', async ({ page }) => {
  test.skip(test.info().project.name !== 'iphone', 'one run is enough: settings are on the server (top spacing: phones only)');
  await page.goto('/settings/viewing');
  const muted = page.getByRole('checkbox', { name: /Start videos muted/ });
  await expect(muted).not.toBeChecked(); // (off by default)
  const saved = page.waitForRequest((r) => r.url().endsWith('/api/settings') && r.method() === 'POST' && 'startMuted' in (r.postDataJSON() ?? {}));
  await muted.check();
  expect((await saved).postDataJSON()).toMatchObject({ startMuted: true }); // what changed (sent with any other change still waiting)
  await page.getByRole('slider', { name: 'Top spacing' }).fill('40');
  await page.waitForTimeout(900);
  const server = await page.evaluate(async () => (await fetch('/api/settings')).json());
  expect(server.startMuted).toBe(true);
  expect(server.topSpacing).toBeUndefined();

  // "Another device": nothing in this browser's storage - the shared values come from the server.
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(muted).toBeChecked();
  await expect(page.getByRole('slider', { name: 'Top spacing' })).toHaveValue('0'); // per device: the default

  await muted.uncheck();
  await page.waitForTimeout(900);
  expect((await page.evaluate(async () => (await fetch('/api/settings')).json())).startMuted).toBe(false);
});

test('blacklist: add tags, see matching files, show them, delete and undo', async ({ page }) => {
  // The blacklist and the delete are answered here: the worker's server keeps no blacklist or deleted files from it
  // for the tests after it (they count on 26 files and an empty blacklist).
  // "Show them" is the real search (it only reads).
  let list: string[] = [];
  let deleted = false;
  const deletes: unknown[] = [];
  const restores: unknown[] = [];
  await page.route('**/api/blacklist', async (r) => {
    if (r.request().method() === 'POST') list = (r.request().postDataJSON() as { tags: string[] }).tags;
    await r.fulfill({ json: { tags: list } });
  });
  await page.route('**/api/blacklist/matches', (r) => {
    const red = list.includes('red') && !deleted;
    r.fulfill({ json: red ? { total: 2, size: 1000, tags: [{ tag: 'red', files: 2 }] } : { total: 0, size: 0, tags: [] } });
  });
  await page.route('**/api/blacklist/delete', (r) => {
    deletes.push(r.request().postDataJSON());
    deleted = true;
    r.fulfill({ json: { deleted: 2, ids: [101, 102] } });
  });
  await page.route('**/api/undelete', (r) => {
    restores.push(r.request().postDataJSON());
    deleted = false;
    r.fulfill({ json: { restored: 2 } });
  });
  await page.goto('/tags/rules');
  const panel = page.locator('.blacklist');
  const input = panel.getByRole('combobox', { name: 'Add to the blacklist' });
  // A pasted list adds several tags.
  await input.fill('red, nothing_like_this');
  await input.press('Enter');
  await expect(panel.locator('.pill')).toHaveCount(2);
  await expect(panel.getByText(/^2\s+files in the library have blacklisted tags/)).toBeVisible();
  await expect(panel.getByText(/red 2/)).toBeVisible();

  await panel.getByRole('button', { name: 'Show them' }).click();
  await expect(page.locator('header.topbar').getByText(/^2 files/)).toBeVisible(); // (the Tags page fades under the library a moment)
  await expect(page.locator('.chip').first()).toContainText('OR');
  await expect(page.locator('.chip').nth(1)).toContainText('not kept'); // (those kept despite the blacklist left out)
  // On a page of their own (the library's search stays as it was); Back: the Tags page again.
  await expect(page).toHaveURL(/\/view\?q=/);
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(page).toHaveURL(/\/tags\/rules$/);
  await expect(panel.getByRole('button', { name: 'Show them' })).toBeVisible();

  await page.goto('/tags/rules');
  await panel.getByRole('button', { name: 'Delete them…' }).click();
  await expect(page.getByRole('alertdialog', { name: 'Delete 2 files with blacklisted tags?' })).toBeVisible();
  await confirmIn(page, 'Delete 2');
  await expect(page.getByText('Moved 2 files to the trash')).toBeVisible();
  await expect(panel.getByText('No files in the library have these tags.')).toBeVisible();
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByText('Restored 2 files')).toBeVisible();
  await expect(panel.getByText(/^2\s+files in the library/)).toBeVisible();
  expect(deletes).toHaveLength(1);
  expect(restores).toEqual([{ ids: [101, 102] }]); // (Undo brings back exactly what was deleted)

  // Clean up: remove both entries.
  await panel.getByRole('button', { name: 'Remove red from the blacklist' }).click();
  await panel.getByRole('button', { name: 'Remove nothing_like_this from the blacklist' }).click();
  await expect(panel.locator('.pill')).toHaveCount(0);
});

// A file with a blacklisted tag can be kept anyway (Keep).
test('blacklist: a file with a blacklisted tag kept anyway - from the details; system:kept finds it; the card counts it apart and shows it; not kept again', async ({ page }) => {
  // (the blacklist and its counts answered here - the worker's server keeps none; the keep itself is real and taken
  // off at the end)
  await page.route('**/api/blacklist', (r) => r.fulfill({ json: { tags: ['blue_sky'] } }));
  const kept = new Set<number>();
  await page.route('**/api/blacklist/keep', async (r) => {
    const { ids, on } = r.request().postDataJSON() as { ids: number[]; on: boolean };
    for (const id of ids) on ? kept.add(id) : kept.delete(id);
    await r.continue();
  });
  await page.route('**/api/blacklist/matches', (r) =>
    r.fulfill({ json: { total: 3 - kept.size, size: 1000, tags: [{ tag: 'blue_sky', files: 3 - kept.size }], kept: kept.size } }),
  );
  const openPanel = async (q: string) => {
    await page.goto('/?q=' + encodeURIComponent(q));
    await page.locator('.tile[data-i="0"]').click();
    await page.getByRole('button', { name: 'Details', exact: true }).click();
    return page.getByRole('region', { name: 'Tags' });
  };
  try {
    let tags = await openPanel('blue_sky');
    await expect(tags.getByText("Has a blacklisted tag: the blacklist's Delete them would delete it.")).toBeVisible();
    await tags.getByRole('button', { name: 'Keep it' }).click();
    await expect(page.getByText(/^Kept file #\d+ despite the blacklist/)).toBeVisible();
    await expect(tags.getByText('Kept despite the blacklist: Delete them leaves it.')).toBeVisible();
    expect(kept.size).toBe(1);

    // Found by system:kept (also after a reload: it's the server's), the chip in words.
    await page.goto('/?q=' + encodeURIComponent('system:kept'));
    await expect(page.getByText(/^1 file\b/)).toBeVisible();
    await expect(page.locator('.chip')).toContainText('kept despite the blacklist');

    // The blacklist's card: the rest to delete, the kept one on a line of its own with a link to it.
    await page.goto('/tags/rules');
    const panel = page.locator('.blacklist');
    await expect(panel.getByText(/^2\s+files in the library have blacklisted tags/)).toBeVisible();
    await expect(panel.getByText('1 file kept anyway')).toBeVisible();
    await panel.getByRole('button', { name: 'Show', exact: true }).click();
    await expect(page).toHaveURL(/system%3Akept/);
    await expect(page.locator('header.topbar').getByText(/^1 file\b/)).toBeVisible();

    // Not kept any more: the details say so, Undo is offered.
    tags = await openPanel('system:kept');
    await tags.getByRole('button', { name: "Don't keep" }).click();
    await expect(page.getByText(/^Stopped keeping file #\d+ despite the blacklist/)).toBeVisible(); // (it leaves this page)
    expect(kept.size).toBe(0);
  } finally {
    if (kept.size) await page.request.post('/api/blacklist/keep', { data: { ids: [...kept], on: false } });
  }
});

// The notice changing from red to green: the buttons vanished and its color snapped at once.
test('blacklist: the notice goes from red to green smoothly - its height and color follow, the buttons fade with the text', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-chromium', 'counts frames: headless WebKit drops the first ones here');
  let deleted = false;
  await page.route('**/api/blacklist', (r) => r.fulfill({ json: { tags: ['red'] } }));
  await page.route('**/api/blacklist/matches', (r) =>
    r.fulfill({ json: deleted ? { total: 0, size: 0, tags: [] } : { total: 2, size: 1000, tags: [{ tag: 'red', files: 2 }] } }),
  );
  await page.route('**/api/blacklist/delete', (r) => {
    deleted = true;
    r.fulfill({ json: { deleted: 2, ids: [101, 102] } });
  });
  await page.goto('/tags/rules');
  const box = page.locator('.blacklist .matches');
  await page.getByRole('button', { name: 'Delete them…' }).click();
  await page.waitForTimeout(400);
  const start = await box.evaluate((el) => {
    const w = window as any;
    w.__frames = [];
    const m = el as HTMLElement;
    const watch = () => {
      const a = m.querySelector('.actions') as HTMLElement | null;
      w.__frames.push({ h: m.getBoundingClientRect().height, bg: getComputedStyle(m).backgroundColor, actions: a ? Number(getComputedStyle(a.closest('.found')!).opacity) : -1 });
      requestAnimationFrame(watch);
    };
    watch();
    return m.getBoundingClientRect().height;
  });
  await confirmIn(page, 'Delete 2');
  await expect(page.getByText('No files in the library have these tags.')).toBeVisible();
  await page.waitForTimeout(500);
  const frames = await page.evaluate(() => (window as any).__frames as { h: number; bg: string; actions: number }[]);
  const end = frames[frames.length - 1].h;
  expect(end).toBeLessThan(start - 20);
  const between = frames.filter((f) => f.h < start - 0.5 && f.h > end + 0.5);
  expect(between.length).toBeGreaterThan(2); // (the height moves through steps)
  expect(new Set(frames.map((f) => f.bg)).size).toBeGreaterThan(3); // (the color goes through steps)
  expect(frames.some((f) => f.actions > 0.05 && f.actions < 0.95)).toBe(true); // (the buttons fade, never just gone)
});

test('consistent controls: the download form lines up, sort is an icon button', async ({ page }) => {
  await page.goto('/downloads');
  const controls = page.locator('form.add input, form.add .dropdown > button, form.add .picker, form.add .go');
  await expect(controls).toHaveCount(5);
  const boxes = await controls.evaluateAll((els) => els.map((e) => e.getBoundingClientRect()).map((r) => ({ h: Math.round(r.height), l: r.left, r: r.right, t: r.top, b: r.bottom })));
  expect(new Set(boxes.map((b) => b.h)).size).toBe(1); // site, search, posts, repeat and Download: one height
  // Nothing overlaps (a long site name used to run into the search box).
  for (let i = 0; i < boxes.length; i++)
    for (let j = i + 1; j < boxes.length; j++) {
      const [a, b] = [boxes[i], boxes[j]];
      const overlap = a.l < b.r - 1 && b.l < a.r - 1 && a.t < b.b - 1 && b.t < a.b - 1;
      expect(overlap, `controls ${i} and ${j} overlap`).toBe(false);
    }
});

test('selection mode fits the screen (no sideways scrolling)', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible();
  await page.locator('.tile').nth(0).click({ modifiers: ['Control'] });
  await expect(page.getByText('1 selected')).toBeVisible();
  const overflow = await page.evaluate(() => {
    const lib = document.querySelector('.library')!;
    return Math.max(document.documentElement.scrollWidth - innerWidth, lib.scrollWidth - lib.clientWidth);
  });
  expect(overflow).toBeLessThanOrEqual(0);
  await expect(page.getByRole('button', { name: 'Clear selection' })).toBeInViewport();
  await page.getByRole('button', { name: 'Clear selection' }).click();
});

test('custom dropdown: keyboard, outside click, site picker', async ({ page }) => {
  test.skip(isPhone(page), 'keyboard: desktop');
  // The New download form's Repeat: changing it saves nothing (no shared state for other tests).
  await page.goto('/downloads');
  const repeat = page.getByRole('button', { name: 'Repeat' });
  await repeat.focus();
  await page.keyboard.press('Enter');
  const list = page.getByRole('listbox', { name: 'Repeat' });
  await expect(list).toBeVisible();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter'); // Every 6 hours
  await expect(repeat).toHaveAttribute('data-value', '21600');
  await expect(repeat).toBeFocused();
  await repeat.click();
  await page.mouse.click(5, 400); // outside closes without changing
  await expect(list).toHaveCount(0);
  await expect(repeat).toHaveAttribute('data-value', '21600');
  await repeat.click();
  await page.keyboard.press('Escape');
  await expect(list).toHaveCount(0);

  const site = page.getByRole('button', { name: 'Site', exact: true });
  await expect(site).toHaveText('safebooru.org'); // sites are shown by their address
  await site.click();
  await expect(page.getByRole('menuitemradio', { name: 'safebooru.org' })).toHaveAttribute('aria-checked', 'true');
});

test('viewer: swiping to a video is clean (poster, created as the move starts, thumbnail kept)', async ({ page }) => {
  test.skip(test.info().project.name !== 'iphone', 'touch (with a mouse, moves are instant)');
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible();
  await page.locator('.tile').nth(1).click(); // an image; the newest file (before it) is a video
  await expect(page.getByText(/^2 \/ /)).toBeVisible();
  const slot0 = page.locator('.viewer .slide[data-slot="0"]');
  await expect(slot0.locator('video')).toHaveCount(0); // a neighbor shows only its thumbnail
  await slot0.locator('img').evaluate((img) => ((img as any).__marker = 'prev'));
  // Like hydrus-web: the video exists (with its poster) as soon as the move starts, while sliding in.
  const early = await page.evaluate(
    () =>
      new Promise<string | null>((resolve) => {
        dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft' }));
        requestAnimationFrame(() => {
          const v = document.querySelector<HTMLVideoElement>('.viewer .slide[data-slot="0"] video');
          if (v) (v as any).__marker = 'early';
          resolve(v ? v.getAttribute('poster') : null);
        });
      }),
  );
  expect(early).toMatch(/\/thumbs\//);
  await expect(page.getByText(/^1 \/ /)).toBeVisible();
  // Same thumbnail element underneath, and the same video carries on.
  await expect
    .poll(() => page.locator('.viewer .slide[data-slot="1"] img').evaluate((img) => (img as any).__marker ?? null))
    .toBe('prev');
  await expect(page.locator('.viewer .slide[data-slot="1"] video')).toHaveCount(1);
  expect(await page.locator('.viewer .slide[data-slot="1"] video').evaluate((v) => (v as any).__marker)).toBe('early');
  await expect(page.getByRole('slider', { name: 'Position' })).toBeVisible(); // our controls attached
  // With a frame on screen the video fades in over the thumbnail, then the thumbnail goes.
  const video = page.locator('.viewer .slide[data-slot="1"] video');
  await expect(video).toHaveClass(/shown/);
  await expect.poll(() => video.evaluate((v) => getComputedStyle(v).opacity)).toBe('1');
  await expect(page.locator('.viewer .slide[data-slot="1"] img')).toHaveCSS('visibility', 'hidden');
});

test('downloads: large folded queues keep the full count and expand in order', async ({ page }) => {
  const searches = Array.from({ length: 50 }, (_, index) => ({
    id: index + 1, query: `queued_${index + 1}`, site: 'test-down', state: 'queued',
    max_posts: 0, site_total: 10, handled: 0, downloaded: 0, already: 0, deleted: 0,
    skipped: 0, blacklisted: 0, position: index, failed: 0, created_at: Date.now(),
  }));
  await page.route('**/api/downloads', (route) => route.fulfill({
    json: { sites: ['test-down'], searches, subscriptions: [], groups: [], refresh: [] },
  }));
  await page.goto('/downloads');
  const site = page.locator('.queue-site');
  const rows = site.locator('[data-dl]');
  await expect(site.locator('.site-fold .count')).toHaveText('50');
  await expect(rows).toHaveCount(3);
  await site.locator('.unfold').click();
  await expect(rows).toHaveCount(50);
  expect(await rows.evaluateAll((els) => els.map((el) => Number(el.getAttribute('data-dl'))))).toEqual(searches.map((s) => s.id));
  await site.locator('.site-fold').click();
  await expect(rows).toHaveCount(3);
});

test('downloads: pause, resume, reorder, remove, retry (offline test sites)', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-webkit', 'one run is enough: the server-side queue is shared');
  test.setTimeout(90_000); // (~45 s alone - the slow test site's downloads take their time)
  // This scenario needs one running search and two waiting. The app defaults to three running.
  const previous = await page.evaluate(async () => (await (await fetch('/api/settings')).json()).siteDownloads ?? 3);
  const setLimit = (siteDownloads: number) => page.evaluate(async (n) =>
    (await fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ siteDownloads: n }) })).status,
    siteDownloads);
  const ids: number[] = [];
  try {
    expect(await setLimit(1)).toBe(200);
    await exerciseQueue(page, ids);
  } finally {
    await setLimit(previous);
    for (const id of ids) await removeDownload(page, id);
  }
});

async function exerciseQueue(page: Page, ids: number[]) {
  await page.goto('/downloads');
  const add = (site: string, query: string) =>
    page.evaluate(
      async ([site, query]) =>
        (
          await fetch('/api/downloads', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ site, query, max_posts: 0 }),
          })
        ).json(),
      [site, query],
    );
  const a = await add('test-slow', 'slow_a');
  const b = await add('test-slow', 'slow_b');
  const c = await add('test-slow', 'slow_c');
  const d = await add('test-down', 'down_a');
  ids.push(a.id, b.id, c.id, d.id);
  const queue = page.locator('section.card', { has: page.getByRole('heading', { name: 'Queue' }) });
  const finished = page.locator('section.card', { has: page.getByRole('heading', { name: 'Finished' }) });
  const item = (q: string) => page.locator('.stack .item', { hasText: q });

  await expect(item('slow_a').locator('.state')).toHaveText('Downloading');
  // Folded: the one downloading in front, the one waiting behind it; unfolded, both.
  await expect(item('slow_b')).toHaveAttribute('aria-hidden', 'true');
  await unfoldStacks(queue);
  await expect(item('slow_b')).not.toHaveAttribute('aria-hidden', 'true');
  await expect(item('slow_b').locator('.state')).toHaveText('Waiting');
  await dlTab(page, 'History');
  await expect(finished.locator('.stack .item', { hasText: 'down_a' }).locator('.state')).toHaveText('Failed');
  await expect(finished.getByRole('button', { name: 'Clear finished' })).toHaveCount(0); // nothing done yet
  await dlTab(page, 'Queue');
  await unfoldStacks(queue);

  // Pause and resume.
  await rowMenu(page, 'the download slow_b', 'Pause');
  await expect(item('slow_b').locator('.state')).toHaveText('Paused');
  await rowMenu(page, 'the download slow_b', 'Resume');
  await expect(item('slow_b').locator('.state')).toHaveText('Waiting');

  // Drag slow_c above slow_b.
  const order = () =>
    queue.locator('.stack .item .query').allTextContents().then((t) => t.filter((x) => x.startsWith('slow_')));
  expect(await order()).toEqual(['slow_a', 'slow_b', 'slow_c']);
  const grip = (await page.getByRole('button', { name: /^Reorder slow_c/ }).boundingBox())!;
  const top = (await item('slow_b').boundingBox())!;
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
  await page.mouse.down();
  await page.mouse.move(grip.x + grip.width / 2, top.y + 4, { steps: 8 });
  await page.mouse.up();
  await expect.poll(order).toEqual(['slow_a', 'slow_c', 'slow_b']);
  const saved = await page.evaluate(async () => (await (await fetch('/api/downloads')).json()).searches);
  expect(saved.filter((s: any) => s.site === 'test-slow').map((s: any) => s.query)).toEqual(['slow_a', 'slow_c', 'slow_b']);
  // Arrow keys on the handle move it too.
  await page.getByRole('button', { name: /^Reorder slow_c/ }).press('ArrowDown');
  await expect.poll(order).toEqual(['slow_a', 'slow_b', 'slow_c']);
  // Two moves in a row while the page's answers are slow (as while downloads run): the first move's refresh, answered
  // after the second move, is out of date - the row never goes back to where it was.
  await page.route('**/api/downloads', async (r) => {
    if (r.request().method() !== 'GET') return r.continue();
    const res = await r.fetch(); // (the order then, arriving late)
    await new Promise((done) => setTimeout(done, 600));
    await r.fulfill({ response: res });
  });
  const orders = page.evaluate(
    () =>
      new Promise<string[]>((done) => {
        const seen: string[] = [];
        const end = performance.now() + 2500;
        const look = () => {
          const now = [...document.querySelectorAll('.stack .item .query')].map((e) => e.textContent).filter((x) => x?.startsWith('slow_')).join(' ');
          if (seen[seen.length - 1] !== now) seen.push(now);
          if (performance.now() < end) requestAnimationFrame(look);
          else done(seen);
        };
        look();
      }),
  );
  await page.getByRole('button', { name: /^Reorder slow_c/ }).press('ArrowUp');
  await page.waitForTimeout(200);
  await page.getByRole('button', { name: /^Reorder slow_c/ }).press('ArrowDown');
  expect(await orders).toEqual(['slow_a slow_b slow_c', 'slow_a slow_c slow_b', 'slow_a slow_b slow_c']);
  await page.unroute('**/api/downloads');
  // The one downloading moves too: below slow_b, it steps aside after its file in flight and slow_b takes over.
  await page.getByRole('button', { name: /^Reorder slow_a/ }).press('ArrowDown');
  await expect.poll(order).toEqual(['slow_b', 'slow_a', 'slow_c']);
  await expect(item('slow_b').locator('.state')).toHaveText('Downloading', { timeout: 30_000 });
  await expect(item('slow_a').locator('.state')).toHaveText('Waiting');

  // Retry a failed one (it fails again: the site is down), remove the rest.
  await dlTab(page, 'History');
  await rowMenu(page, 'the download down_a', 'Retry');
  await expect(finished.locator('.stack .item', { hasText: 'down_a' }).locator('.state')).toHaveText('Failed');
  await rowMenu(page, 'the download down_a', 'Remove');
  await expect(item('down_a')).toHaveCount(0);
  await dlTab(page, 'Queue');
  // Removing one from the queue asks first (it stops for good): Cancel keeps it.
  await rowMenu(page, 'the download slow_a', 'Remove');
  const ask = page.getByRole('alertdialog', { name: 'Remove the download "slow_a"?' });
  await expect(ask).toBeVisible();
  await ask.getByRole('button', { name: 'Cancel' }).click();
  await expect(ask).toHaveCount(0);
  await expect(item('slow_a')).toHaveCount(1);
  for (const q of ['slow_a', 'slow_b', 'slow_c']) {
    await rowMenu(page, `the download ${q}`, 'Remove');
    await page.getByRole('alertdialog', { name: `Remove the download "${q}"?` }).getByRole('button', { name: 'Remove', exact: true }).click();
    // (said at once - a slow browser takes longer than the notice shows to see the row go)
    await expect(page.getByText(`Removed "${q}" (its files stay in the library)`)).toBeVisible();
    await expect(item(q)).toHaveCount(0);
  }
  await expect(queue.getByText('Nothing waiting.', { exact: false })).toBeVisible();
  expect([a.id, b.id, c.id, d.id].every(Boolean)).toBe(true);
  ids.length = 0;
}

test('downloads: a site that keeps failing to answer pauses by itself - its download waits (not failed), Try now', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-webkit', 'one run is enough: the server-side queue is shared');
  await page.goto('/downloads');
  const call = (path: string, body?: unknown) =>
    page.evaluate(
      async ([path, body]) => (await fetch(path as string, body === undefined ? undefined : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json(),
      [path, body] as const,
    );
  await call('/api/settings', { pauseAfter: 2 });
  const d = await call('/api/downloads', { site: 'test-down', query: 'paused_a', max_posts: 0 });
  try {
    const line = page.locator('.paused-line');
    await expect(line).toBeVisible({ timeout: 15_000 });
    await expect(line).toContainText("test-down.invalid isn't answering"); // (at the top of the page, naming the site)
    await expect(page.locator('.paused-chip').first()).toHaveText('Paused');
    const item = page.locator('.stack .item', { hasText: 'paused_a' });
    await expect(item.locator('.state')).toHaveText('Waiting'); // (not Failed, nor Downloading)
    await line.getByRole('button', { name: 'Try now' }).click();
    await expect(page.getByText('Trying test-down.invalid again').first()).toBeVisible();
    // Never pausing (Settings > Sites): the pause ends at once.
    await call('/api/settings', { pauseAfter: 0 });
    await page.reload();
    await expect(page.locator('.paused-line')).toHaveCount(0);
  } finally {
    await call('/api/settings', { pauseAfter: 0 });
    await call(`/api/downloads/${d.id}/remove`, {});
  }
});

test('subscriptions: subscribe, failed check, pause, interval, unsubscribe (offline test site)', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-webkit', 'one run is enough: the server-side list is shared');
  await page.goto('/downloads');
  const subsCard = page.locator('section.card', { has: page.getByRole('heading', { name: 'Subscriptions' }) });
  const finished = page.locator('section.card', { has: page.getByRole('heading', { name: 'Finished' }) });
  await dlTab(page, 'Subscriptions');
  await expect(subsCard.getByText('No subscriptions yet.')).toBeVisible();

  // Subscribe from the form: repeat every day.
  await page.getByRole('button', { name: 'Site', exact: true }).click();
  await page.getByRole('menuitemradio', { name: 'test-down.invalid' }).click();
  await page.getByRole('combobox', { name: 'Search on the site' }).fill('sub_a');
  await page.getByRole('button', { name: 'Repeat' }).click();
  await page.getByRole('option', { name: 'Every day' }).click();
  await page.getByRole('button', { name: 'Subscribe', exact: true }).click();
  await expect(page.getByText(/Subscribed to "sub_a"/)).toBeVisible();
  const sub = subsCard.locator('li', { hasText: 'sub_a' });
  // The first check fails (the site is down): the subscription says so, the check waits in Finished.
  await expect(sub.locator('.state')).toHaveText('Failed');
  await expect(sub).toContainText('Every day');
  await expect(sub).toContainText('Retry in 1 h');
  await expect(sub.locator('.error')).toBeVisible();
  await dlTab(page, 'History');
  await expect(finished.locator('.stack .item', { hasText: 'sub_a' }).locator('.kind')).toHaveCount(0); // no "Check" chip
  // (finished ones are cards like the queue's: opened, their actions are buttons)
  const check = finished.locator('.stack .item', { hasText: 'sub_a' });
  await page.getByRole('button', { name: 'Details for the check of sub_a', exact: true }).click();
  await expect(check.locator('.qact').first()).toBeVisible();
  await expect(check.getByRole('button', { name: /^Subscribe/ })).toHaveCount(0); // a check is a subscription already
  await dlTab(page, 'Subscriptions');

  // Check now retries it; pause; a weekly interval.
  await rowMenu(page, 'sub_a', 'Check now');
  await expect(sub.locator('.state')).toHaveText('Failed');
  await rowMenu(page, 'sub_a', 'Pause');
  await expect(sub).not.toContainText('Retry in');
  await rowMenu(page, 'sub_a', 'Schedule', 'Every week');
  await expect(sub).toContainText('Every week');
  await rowMenu(page, 'sub_a', 'Resume');
  await page.getByRole('button', { name: 'More for sub_a' }).click();
  await expect(page.getByRole('menuitem', { name: /^Pause/ })).toBeVisible();
  await page.keyboard.press('Escape');

  // A search turned into a subscription with the bell.
  await page.evaluate(() =>
    fetch('/api/downloads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ site: 'test-down', query: 'sub_b', max_posts: 0 }),
    }),
  );
  // It has run (and failed: the site is down), so it stays as it is - a search that hasn't started would be replaced.
  await dlTab(page, 'History');
  await expect(finished.locator('.stack .item', { hasText: 'sub_b' }).locator('.state')).toHaveText('Failed');
  await unfoldStacks(finished);
  await rowMenu(page, 'the download sub_b', 'Subscribe');
  await expect(page.getByText(/Subscribed to "sub_b"/).first()).toBeVisible();
  await unfoldStacks(finished);
  // (its card - opened, its actions are buttons: no Subscribe any more)
  const b = finished.locator('.stack .item', { hasText: 'sub_b' });
  const bHead = page.getByRole('button', { name: 'Details for the download sub_b', exact: true });
  if ((await bHead.getAttribute('aria-expanded')) !== 'true') await bHead.click();
  await expect(b.locator('.qact').first()).toBeVisible();
  await expect(b.getByRole('button', { name: /^Subscribe/ })).toHaveCount(0);
  await dlTab(page, 'Subscriptions');
  await expect(subsCard.locator('li', { hasText: 'sub_b' })).toContainText('Every 12 hours');

  // Unsubscribe: gone, with its failed check; files stay.
  for (const q of ['sub_a', 'sub_b']) {
    await rowMenu(page, q, 'Unsubscribe');
    await confirmIn(page, 'Unsubscribe');
    await expect(subsCard.locator('li', { hasText: q })).toHaveCount(0);
  }
  await expect(subsCard.getByText('No subscriptions yet.')).toBeVisible();
  await dlTab(page, 'History');
  await expect(finished.locator('.stack .item', { hasText: 'sub_a' })).toHaveCount(0);
  await rowMenu(page, 'the download sub_b', 'Remove'); // the plain search stays until removed
});

test('tag menu: Parent tags - put the tag in a new parent, take it out and back with a tap (the menu stays open), the item shows its parent; the same in a search chip\'s menu',async ({ page }) => {
  const parent = `e2e_parent_${test.info().project.name.replace(/\W/g, '_')}`;
  const parentsOf = () =>
    page.evaluate(async () => (await (await fetch('/api/relations')).json()).parents as { from: string; to: string }[]);
  await page.goto('/?q=blue_sky');
  await page.locator('.sizer > .tile').first().click();
  await page.getByRole('button', { name: 'Details' }).click();
  const panel = page.locator('.viewer aside.panel');
  const menu = page.getByRole('menu', { name: /^blue_sky/ });
  await panel.getByRole('button', { name: 'blue_sky', exact: true }).click();
  await menu.getByRole('menuitem', { name: /^Parent tags/ }).click();
  await menu.getByRole('textbox', { name: 'New parent tag' }).fill(parent);
  await menu.getByRole('button', { name: 'Put it in this new parent tag' }).click();
  const item = menu.getByRole('menuitemcheckbox', { name: parent });
  await expect(item).toHaveAttribute('aria-checked', 'true');
  await expect(menu.getByRole('textbox', { name: 'New parent tag' })).toHaveValue('');
  expect(await parentsOf()).toContainEqual({ from: 'blue_sky', to: parent });
  // A tap takes it out, another puts it back; the menu stays.
  await item.click();
  await expect(item).toHaveAttribute('aria-checked', 'false');
  expect(await parentsOf()).not.toContainEqual({ from: 'blue_sky', to: parent });
  await item.click();
  await expect(item).toHaveAttribute('aria-checked', 'true');
  // Back: the item names its parent.
  await menu.getByRole('button', { name: 'Back' }).click();
  await expect(menu.getByRole('menuitem', { name: /^Parent tags/ })).toContainText(parent);
  await page.keyboard.press('Escape');
  // The search bar too: a chip's menu has the same page.
  await page.goto('/?q=blue_sky');
  await page.locator('.chip-main').first().click();
  const editor = page.getByRole('dialog', { name: 'Edit search chip' });
  await expect(editor.getByRole('button', { name: /^Parent tags/ })).toContainText(parent);
  await editor.getByRole('button', { name: /^Parent tags/ }).click();
  const there = editor.getByRole('menuitemcheckbox', { name: parent });
  await expect(there).toHaveAttribute('aria-checked', 'true');
  await there.click();
  await expect(there).toHaveAttribute('aria-checked', 'false');
  expect(await parentsOf()).not.toContainEqual({ from: 'blue_sky', to: parent });
  await editor.getByRole('button', { name: 'Back' }).click();
  await expect(editor.getByRole('button', { name: /^Parent tags/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(editor).toHaveCount(0);
  await expect(page).toHaveURL(/q=blue_sky/); // (the chip as it was)
  await page.evaluate(
    (p) => fetch('/api/relations', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'parent', action: 'remove', from: 'blue_sky', to: p }) }),
    parent,
  );
});
test('tag namespaces: details grouped by namespace, each with its own color', async ({ page }) => {
  await page.goto('/');
  await page.locator('.tile').nth(12).click();
  await page.getByRole('button', { name: 'Details' }).click();
  await page.getByRole('button', { name: 'Edit tags' }).click();
  const add = page.getByRole('combobox', { name: 'Add tags' });
  await add.click();
  await add.pressSequentially('meta:ns_meta e2e_general creator:ns_artist series:ns_series character:ns_char');
  await add.press('Enter');
  await page.getByRole('button', { name: 'Save tags' }).click();
  const panel = page.locator('.viewer aside.panel');
  await expect(panel.getByRole('button', { name: 'ns_artist', exact: true })).toBeVisible();
  // Booru order: creator, series, character, general, meta.
  const heads = (await panel.locator('h4').allTextContents()).map((t) => t.replace(/\s*\d+$/, '').trim());
  expect(heads).toEqual(['Creator', 'Series', 'Character', 'General', 'Meta']);
  const color = (name: string) =>
    panel.getByRole('button', { name, exact: true }).evaluate((el) => getComputedStyle(el).color);
  const colors = await Promise.all(['ns_artist', 'ns_series', 'ns_char', 'e2e_general', 'ns_meta'].map(color));
  expect(new Set(colors).size).toBe(5);
  expect(colors[0]).toBe('rgb(243, 139, 168)'); // creator: red
  // The tag's menu: copy it with or without its namespace.
  if (test.info().project.name === 'desktop-chromium') await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  const menu = page.getByRole('menu', { name: /^ns_artist/ });
  await panel.getByRole('button', { name: 'ns_artist', exact: true }).click();
  await expect(menu).toContainText('Creator');
  await menu.getByRole('menuitem', { name: /^Copy creator:ns_artist/ }).click();
  await expect(page.getByText('Copied creator:ns_artist')).toBeVisible();
  if (test.info().project.name === 'desktop-chromium') expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('creator:ns_artist');
  await panel.getByRole('button', { name: 'ns_artist', exact: true }).click();
  await menu.getByRole('menuitem', { name: /^Copy without namespace/ }).click();
  await expect(page.getByText('Copied ns_artist', { exact: true })).toBeVisible();
  if (test.info().project.name === 'desktop-chromium') expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('ns_artist');
  // A tag without a namespace has one copy item.
  await panel.getByRole('button', { name: 'e2e_general', exact: true }).click();
  await expect(page.getByRole('menu', { name: /^e2e_general/ }).getByRole('menuitem', { name: /^Copy/ })).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect(panel).toBeVisible(); // Escape closed only the menu
  // New download: the New download dialog, the plain tag on the site.
  await panel.getByRole('button', { name: 'ns_artist', exact: true }).click();
  await menu.getByRole('menuitem', { name: 'New download' }).click();
  await newDl(page).getByRole('button', { name: 'safebooru.org' }).click();
  await expect(newDl(page).getByRole('combobox', { name: 'Search on the site' })).toHaveValue('ns_artist');
  await page.keyboard.press('Escape');
  await expect(newDl(page)).toHaveCount(0);
  if (!(await panel.isVisible())) await page.getByRole('button', { name: 'Details', exact: true }).click();
  // New search: the tag with its namespace.
  await panel.getByRole('button', { name: 'ns_artist', exact: true }).click();
  await menu.getByRole('menuitem', { name: 'New search' }).click();
  await expect(page).toHaveURL(/q=creator%3Ans_artist/);
  await expect(page.locator('.chip .atom').first()).toHaveCSS('color', 'rgb(243, 139, 168)');
});

test('tags a subscription follows: a bell in the details, the search bar and the suggestions; the menu says where and opens it', async ({ page }) => {
  // Two subscriptions: one is the tag alone (a filled bell), one has the other tag among more (an outline).
  await page.goto('/');
  const subs: number[] = await page.evaluate(() =>
    Promise.all(
      ['bellmark_own', 'bellmark_part other_word'].map((q) =>
        fetch('/api/subscriptions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ site: 'test-down', query: q, interval: 604800, initial_max: 0 }) })
          .then((r) => r.json())
          .then((s) => s.id),
      ),
    ),
  );
  try {
    await page.locator('.tile').nth(14).click();
    await page.getByRole('button', { name: 'Details' }).click();
    await page.getByRole('button', { name: 'Edit tags' }).click();
    const add = page.getByRole('combobox', { name: 'Add tags' });
    await add.click();
    await add.pressSequentially('creator:bellmark_own bellmark_part bellmark_none');
    await add.press('Enter');
    await page.getByRole('button', { name: 'Save tags' }).click();
    const panel = page.locator('.viewer aside.panel');
    const tag = (name: string) => panel.getByRole('button', { name, exact: true });
    await expect(tag('bellmark_own').locator('.sub-mark.own')).toBeVisible(); // (a subscription on the bare name counts for creator:)
    await expect(tag('bellmark_part').locator('.sub-mark:not(.own)')).toBeVisible();
    await expect(tag('bellmark_none').locator('.sub-mark')).toHaveCount(0);
    // (the bell in the middle of its disc, and the disc on the tag's line - measured once the panel's motion is over)
    await expect
      .poll(() =>
        tag('bellmark_own').evaluate((b) => {
          const r = b.getBoundingClientRect(), m = b.querySelector('.sub-mark')!.getBoundingClientRect(), i = b.querySelector('.sub-mark svg')!.getBoundingClientRect();
          const mid = (x: DOMRect) => [x.x + x.width / 2, x.y + x.height / 2];
          const [mx, my] = mid(m), [ix, iy] = mid(i), [, ry] = mid(r);
          return Math.abs(my - ry) <= 1.5 && Math.abs(ix - mx) <= 0.5 && Math.abs(iy - my) <= 0.5 && Math.abs(m.width - m.height) < 0.5;
        }),
      )
      .toBe(true);
    // The menu: Subscribed, the site; no Subscribe… (it is one already).
    await tag('bellmark_own').click();
    const menu = page.getByRole('menu', { name: /^bellmark_own/ });
    await expect(menu.locator('.subbed')).toContainText('Subscribed');
    await expect(menu.locator('.subbed')).toContainText('test-down.invalid');
    await expect(menu.getByRole('menuitem', { name: 'Subscribe…' })).toHaveCount(0);
    await page.keyboard.press('Escape');
    // Part of one: "In a subscription"; a new one is New download's (no Subscribe… beside it).
    await tag('bellmark_part').click();
    const partMenu = page.getByRole('menu', { name: /^bellmark_part/ });
    await expect(partMenu.locator('.subbed')).toContainText('In a subscription');
    await expect(partMenu.getByRole('menuitem', { name: 'New download' })).toBeVisible();
    await expect(partMenu.getByRole('menuitem', { name: 'Subscribe…' })).toHaveCount(0);
    await page.keyboard.press('Escape');
    // Open: the subscription on the Downloads page.
    await tag('bellmark_own').click();
    await menu.getByRole('menuitem', { name: 'Open the subscription' }).click();
    await expect(page).toHaveURL(/downloads/);
    await expect(page.locator(`li[data-sub="${subs[0]}"]`)).toBeVisible();
    // The search bar's chip and the suggestions.
    await page.goto('/?q=creator%3Abellmark_own');
    await expect(page.locator('.chip .atom .sub-mark.own')).toBeVisible();
    // Centered (2026-10-30: the chip's bell sat low, its icon off-center): the disc's middle on the chip's, the bell in
    // the middle of the disc. (measured once the chip's motion is over)
    const centered = (mark: import('@playwright/test').Locator, row: import('@playwright/test').Locator) =>
      expect
        .poll(async () => {
          const [m, r, i] = [await mark.boundingBox(), await row.boundingBox(), await mark.locator('svg').boundingBox()];
          return (
            Math.abs(m!.y + m!.height / 2 - (r!.y + r!.height / 2)) <= 1 &&
            Math.abs(i!.x + i!.width / 2 - (m!.x + m!.width / 2)) <= 0.5 &&
            Math.abs(i!.y + i!.height / 2 - (m!.y + m!.height / 2)) <= 0.5 &&
            Math.abs(m!.width - m!.height) < 0.5
          );
        })
        .toBe(true);
    await centered(page.locator('.chip .sub-mark'), page.locator('.chip', { has: page.locator('.sub-mark') }));    const box = page.getByRole('combobox', { name: 'Search' }).first();
    await box.click();
    await box.pressSequentially('bellmark_p');
    const option = page.getByRole('option', { name: /^bellmark_part/ });
    await expect(option.locator('.sub-mark:not(.own)')).toBeVisible();
    await centered(option.locator('.sub-mark'), option);
  } finally {
    await page.evaluate((ids) => Promise.all(ids.map((id) => fetch(`/api/subscriptions/${id}/remove`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }))), subs);
  }
});

test('tag refresh: selection action and the Downloads card (files from disk: nothing to refresh)', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible();
  await page.locator('.tile').nth(0).click({ modifiers: ['Control'] });
  if (!(await page.getByText('1 selected').isVisible())) {
    // Phones: long-press menu instead of Ctrl-click.
    await page.locator('.tile').nth(0).dispatchEvent('contextmenu');
    await page.getByRole('menuitem', { name: 'Select' }).click();
  }
  await expect(page.getByText('1 selected')).toBeVisible();
  await page.getByRole('button', { name: 'Refresh tags of selected' }).click();
  await expect(page.getByText('None of these files came from a site')).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  await page.getByRole('button', { name: 'Clear selection' }).click();

  // A file from disk has no Refresh tags button.
  await page.locator('.tile').nth(3).click();
  await page.getByRole('button', { name: 'Details' }).click();
  await expect(page.locator('.viewer aside.panel')).toBeVisible();
  await expect(page.getByRole('button', { name: /Refresh tags/ })).toHaveCount(0);

  await page.goto('/downloads');
  // Nothing downloaded from a site yet: no Tag refresh part at all (an empty part isn't shown).
  await expect(page.getByRole('tab', { name: /^Queue/ })).toBeVisible();
  await expect(page.locator('section.card', { has: page.getByRole('heading', { name: 'Tag refresh' }) })).toHaveCount(0);
});

test('details: a tapped tag can be added to or excluded from the current search', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible();
  // Two files with pick_a, the first of them also with pick_b.
  await page.evaluate(async () => {
    const ids: number[] = (await (await fetch('/api/search?q=&limit=2')).json()).ids;
    const tag = (ids: number[], add: string[]) =>
      fetch('/api/tags', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids, add, remove: [] }) });
    await tag(ids, ['pick_a']);
    await tag([ids[0]], ['pick_b']);
  });
  const panel = page.locator('.viewer aside.panel');
  const openFirst = async () => {
    await page.locator('.tile').first().click();
    if (!(await panel.isVisible())) await page.getByRole('button', { name: 'Details' }).click();
  };
  const tap = (t: string) => panel.getByRole('button', { name: t, exact: true }).click();

  // Search pick_b, add pick_a.
  await page.goto('/?q=pick_b');
  await expect(page.getByText(/^1 file/)).toBeVisible();
  await openFirst();
  await tap('pick_a');
  const menu = page.getByRole('menu');
  await expect(page.getByRole('menu', { name: /^pick_a/ })).toBeVisible();
  await page.mouse.click(5, 5); // a tap outside closes it
  await expect(menu).toHaveCount(0);
  await tap('pick_a');
  await menu.getByRole('menuitem', { name: 'Add to search' }).click();
  await expect(page).toHaveURL(/q=pick_b(\+|%20)pick_a/);
  await expect(page.getByText(/^1 file/)).toBeVisible();

  // pick_b is in the search: exclude it instead -> the other file.
  await openFirst();
  await tap('pick_a');
  await expect(menu.getByRole('menuitem', { name: 'Remove from search' })).toBeVisible();
  await page.keyboard.press('Escape');
  await tap('pick_b');
  await menu.getByRole('menuitem', { name: 'Exclude from search' }).click();
  await expect(page).toHaveURL(/q=pick_a(\+|%20)-pick_b/);
  await expect(page.getByText(/^1 file/)).toBeVisible();

  // Take pick_a out again: everything without pick_b.
  await openFirst();
  await tap('pick_a');
  await menu.getByRole('menuitem', { name: 'Remove from search' }).click();
  await expect(page).toHaveURL(/q=-pick_b/);
  await expect(page.getByText(/^25 files/)).toBeVisible();
});

test('viewer: swiping down hides the neighboring files while the image shrinks', async ({ page }) => {
  await page.goto('/?q=system:type%3Dimage');
  await page.locator('.tile').nth(1).click();
  await expect(page.locator('.viewer .slide[data-slot="0"]')).toHaveCount(1);
  const box = (await page.locator('.stage').boundingBox())!;
  const x = box.x + box.width / 2;
  await page.mouse.move(x, box.y + box.height * 0.3);
  await page.mouse.down();
  await page.mouse.move(x, box.y + box.height * 0.3 + 60, { steps: 6 });
  const vis = (slot: number) =>
    page.locator(`.viewer .slide[data-slot="${slot}"]`).evaluate((el) => getComputedStyle(el).visibility);
  expect(await vis(0)).toBe('hidden');
  expect(await vis(2)).toBe('hidden');
  expect(await vis(1)).toBe('visible');
  // Let go before the close threshold: it springs back, then the neighbors return.
  await page.mouse.up();
  await expect(page.locator('.viewer')).toBeVisible();
  await expect.poll(() => vis(0)).toBe('visible');
});

test('search chips: the × on a chip removes it from the search', async ({ page }) => {
  await page.goto('/?q=system:type%3Dimage%20-system:has_audio');
  const chips = page.locator('.bar .chip');
  await expect(chips).toHaveCount(2);
  // Tapping a filter chip opens its filter form (filled in).
  await chips.first().locator('.chip-main').click();
  await expect(page.getByRole('dialog', { name: 'Type filter' })).toBeVisible();
  // Phones: the form is a sheet over the page - closed first (a tap on the dimmed page).
  if (isPhone(page)) await page.mouse.click(page.viewportSize()!.width / 2, 10);
  await page.getByRole('button', { name: 'Remove system:type=image from the search' }).click();
  await expect(chips).toHaveCount(1);
  await expect(page.getByRole('dialog', { name: 'Type filter' })).toHaveCount(0); // its form closed
  await expect(page).toHaveURL(/q=-system(%3A|:)has_audio/);
  await page.getByRole('button', { name: 'Remove -system:has_audio from the search' }).click();
  await expect(chips).toHaveCount(0);
  await expect(page.getByText(/^26 files/)).toBeVisible();
});

test('recent searches: the empty box offers them, one runs with its order; ones matching the first word typed sit over the tags; a search stayed on is kept; x forgets one, Clear all', async ({ page }) => {
  test.skip(test.info().project.name === 'iphone', 'a tap on a row is the same code (touchEnd) as a suggestion\'s');
  // (the server's list is shared with the tests running meanwhile - each records its own: the page's calls are answered here)
  let list = [
    { query: 'system:type=image', sort: '', used_at: 2 },
    { query: 'recent_only_tag -system:has_audio', sort: 'imported_asc', used_at: 1 },
  ];
  const added: { query: string; sort: string }[] = [];
  const removed: string[] = [];
  await page.route('**/api/recent**', async (r) => {
    const url = new URL(r.request().url());
    const body = r.request().method() === 'POST' ? r.request().postDataJSON() : null;
    if (url.pathname.endsWith('/remove')) {
      removed.push(body.query);
      list = list.filter((x) => x.query !== body.query);
    } else if (url.pathname.endsWith('/clear')) list = [];
    else if (body) added.push(body);
    await r.fulfill({ json: { recent: list } });
  });
  // (off on the test server - every test's searches would be options in the others' lists: on for this page only)
  let on = true;
  await page.route('**/api/settings', async (r) => {
    if (r.request().method() !== 'GET') return r.continue();
    const res = await r.fetch();
    await r.fulfill({ response: res, json: { ...(await res.json()), recentSearches: on } });
  });
  await page.goto('/');
  await expect(page.getByText(/^\d+ files/)).toBeVisible();
  const box = page.locator('.bar').getByRole('combobox', { name: 'Search' });
  const rows = page.getByRole('option', { name: /^Recent search: / });

  // The empty box: all of them under a heading, newest first.
  await box.click();
  await expect(page.getByRole('listbox').getByText('Recent searches')).toBeVisible();
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toHaveAccessibleName('Recent search: system:type=image');
  await expect(rows.nth(1)).toContainText('Oldest imported'); // (an order other than the default says so)
  await expect(rows.first().locator('.r-icon')).toBeVisible();
  // Escape hides them; the box keeps the focus.
  await page.keyboard.press('Escape');
  await expect(rows).toHaveCount(0);
  await expect(box).toBeFocused();

  // One picked: the search and its order, the box let go.
  await box.evaluate((e) => (e as HTMLElement).blur());
  await box.click();
  await rows.nth(1).click();
  await expect(page.locator('.bar .chip')).toHaveText([/recent_only_tag/, /no audio/]);
  await expect(page.locator('.bar .filt .dot')).toBeVisible(); // (the order isn't the default)
  await expect(box).not.toBeFocused();
  // Stayed on: kept as a recent search, with its order.
  await expect.poll(() => added.at(-1), { timeout: 8000 }).toEqual({ query: 'recent_only_tag -system:has_audio', sort: 'imported_asc' });
  // With chips in the search: no recent searches (more tags are being added to it).
  await box.click();
  await expect(rows).toHaveCount(0);

  // The first word typed: the recent searches with a word starting so (any of their words) over the tag suggestions -
  // no heading, no Clear.
  await page.getByRole('button', { name: 'Clear search' }).click();
  await box.fill('syst');
  await expect(rows).toHaveCount(2); // (-system:has_audio too)
  await box.fill('system:ty');
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toHaveAccessibleName('Recent search: system:type=image');
  await expect(page.getByRole('listbox').getByText('Recent searches')).toHaveCount(0);
  // The arrow keys reach it first; Enter runs it.
  await page.keyboard.press('ArrowDown');
  await expect(rows.first()).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Enter');
  await expect(page.locator('.bar .chip')).toHaveText([/image/]);

  // x forgets one; Clear empties the list (and the box shows nothing more).
  await page.getByRole('button', { name: 'Clear search' }).click();
  await box.click();
  await expect(rows).toHaveCount(2);
  await rows.nth(1).locator('.forget').click();
  await expect(rows).toHaveCount(1);
  expect(removed).toEqual(['recent_only_tag -system:has_audio']);
  await expect(box).toBeFocused();
  await page.getByRole('listbox').getByRole('button', { name: 'Clear' }).click();
  await expect(rows).toHaveCount(0);
  await expect(page.getByRole('listbox')).toHaveCount(0);

  // A saved search isn't kept (it is a tap away already) - another search is.
  await page.route('**/api/saved?*', async (r) => {
    if (r.request().method() !== 'GET') return r.continue();
    await r.fulfill({ json: { saved: [{ id: 990, name: 'Sky', query: 'blue_sky', sort: '', count: 1 }] } });
  });
  await page.goto('/?q=blue_sky');
  await expect(page.locator('.bar .chip')).toHaveText([/blue_sky/]);
  await page.waitForTimeout(3000); // (longer than a search must be stayed on to be kept)
  expect(added.map((a) => a.query)).not.toContain('blue_sky');
  await page.goto('/?q=red');
  await expect.poll(() => added.at(-1)?.query, { timeout: 8000 }).toBe('red');

  // Turned off (Settings > Library): none shown, none kept.
  list = [{ query: 'blue_sky', sort: '', used_at: 3 }];
  on = false;
  await page.goto('/?q=red');
  await expect(page.locator('.bar .chip')).toHaveText([/red/]);
  const before = added.length;
  await page.getByRole('button', { name: 'Clear search' }).click();
  await expect(box).not.toBeFocused(); // (cleared: not asking to type)
  await box.click();
  await expect(rows).toHaveCount(0);
  await page.waitForTimeout(3000); // (longer than a search must be stayed on to be kept)
  expect(added.length).toBe(before);
});

test('saved searches: save, run with its order, update after a change, rename, reorder, delete with undo', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-webkit', 'one run is enough: the list is on the server (phone layout: screenshots)');
  // (the list is shared with the tests running meanwhile: only this test's own searches are looked at)
  const ours = /^(Images|Pictures|videos)$/;
  const panel = page.getByRole('dialog', { name: 'Saved searches' });
  const mine = panel.locator('ul.tiles > li').filter({ has: page.locator('.name, input.rename') }).filter({ hasText: /Images|Pictures|videos/ });
  const names = () => panel.locator('input.rename').evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value)).then((v) => v.filter((n) => ours.test(n)));
  // None yet (the server's list made empty here: other tests may have theirs).
  await page.route('**/api/saved*', (r) => (r.request().method() === 'GET' ? r.fulfill({ json: { saved: [] } }) : r.continue()));
  await page.route('**/api/news*', (r) => r.fulfill({ json: { saved: [], groups: [] } }));
  await page.goto('/');
  await expect(page.getByText(/^\d+ files/)).toBeVisible();
  const star = page.getByRole('button', { name: /^Saved searches/ });
  await star.click();
  await expect(panel.getByText('No saved searches yet')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(star).toBeFocused();
  await page.unrouteAll({ behavior: 'ignoreErrors' });

  // Save "system:type=image" as Images.
  await page.goto('/?q=system:type%3Dimage');
  await expect(page.getByText(/files/).first()).toBeVisible();
  const images = await page.evaluate(async () => (await (await fetch('/api/search?q=system:type%3Dimage&limit=0')).json()).total);
  await star.click();
  // (Save at the top opens the name box; Save there saves)
  const saveTop = panel.locator('.bar-row').getByRole('button', { name: 'Save' });
  const saveForm = panel.locator('form.save').getByRole('button', { name: 'Save' });
  await saveTop.click();
  await panel.getByRole('textbox', { name: 'Name for the current search' }).fill('Images');
  await saveForm.click();
  await expect(panel.getByText('This search is saved as')).toBeVisible();
  await expect(saveTop).toBeDisabled(); // (saved already)
  await expect(star).toHaveAttribute('aria-label', /saved as Images/);
  await expect(panel.locator('li', { hasText: 'Images' }).locator('.facts')).toHaveText(`${images} files`);
  // Its tile shows its first files.
  await expect(panel.locator('li', { hasText: 'Images' }).locator('.mosaic img').first()).toBeVisible();

  // Videos, newest imported first (not the default) (the order is saved too).
  await page.keyboard.press('Escape');
  await page.goto('/?q=system:type%3Dvideo&sort=imported');
  await star.click();
  await saveTop.click();
  await saveForm.click(); // no name typed: named after the search
  await expect(panel.locator('li', { hasText: 'videos' })).toContainText('Newest imported');

  // Run Images from an empty search: its search, the default order.
  await page.goto('/');
  await star.click();
  await panel.getByRole('button', { name: /^Images/ }).click();
  await expect(panel).toHaveCount(0);
  await expect(page).toHaveURL(/q=system(:|%3A)type(%3D|=)image/);
  await expect(page).not.toHaveURL(/sort=/);
  await expect(page.locator('.topbar .count')).toHaveText(new RegExp(`^${images} files`));
  await expect(star).toHaveAttribute('aria-label', /saved as Images/);
  // Run the video one: the sort comes with it.
  await star.click();
  await panel.getByRole('button', { name: /^videos/ }).click();
  await expect(page).toHaveURL(/sort=imported/);

  // Kept on the server: still there after a reload.
  await page.reload();
  await star.click();
  await expect(mine).toHaveCount(2);

  // Run Images, then change the search: the menu offers to update it in one tap (or save it as a new one).
  await panel.getByRole('button', { name: /^Images/ }).click();
  await expect(page).toHaveURL(/q=system(:|%3A)type(%3D|=)image/);
  const box = page.locator('.bar').getByRole('combobox', { name: 'Search' });
  await box.fill('blue_sky');
  await box.press('Enter');
  await expect(page).toHaveURL(/blue_sky/);
  await star.click();
  await expect(panel.locator('.changed')).toContainText('Changed from Images');
  await expect(panel.getByRole('button', { name: 'Save as new' })).toBeVisible();
  await panel.locator('.changed').getByRole('button', { name: 'Update' }).click();
  await expect(panel.getByText('This search is saved as')).toContainText('Images');
  await expect(star).toHaveAttribute('aria-label', /saved as Images/);
  await expect(mine).toHaveCount(2);
  await expect(mine.filter({ hasText: 'Images' }).locator('.run')).toHaveAttribute('title', /blue.sky/);

  // Press and hold a tile, then drag it onto another: it moves there.
  const order = () => mine.locator('.name').allInnerTexts();
  await expect.poll(order).toEqual(['Images', 'videos']);
  const from = (await mine.filter({ hasText: 'Images' }).boundingBox())!;
  const to = (await mine.filter({ hasText: 'videos' }).boundingBox())!;
  await page.mouse.move(from.x + from.width / 2, from.y + 30);
  await page.mouse.down();
  await page.waitForTimeout(550); // (held: it lifts)
  await expect(mine.filter({ hasText: 'Images' })).toHaveClass(/lifted/);
  await page.mouse.move(to.x + to.width / 2, to.y + 30, { steps: 8 });
  await page.mouse.up();
  await expect.poll(order).toEqual(['videos', 'Images']);
  await expect(panel).toBeVisible(); // (the press that moved it wasn't a tap: nothing ran)

  // Edit: rename, move, delete + undo (no Update there: that's for after a change).
  await panel.getByRole('button', { name: 'Edit' }).click();
  const rename = panel.getByRole('textbox', { name: 'Name of Images' });
  await rename.fill('Pictures');
  await rename.press('Enter');
  await expect(panel.getByRole('textbox', { name: 'Name of Pictures' })).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Update' })).toHaveCount(0);
  await panel.getByRole('button', { name: /^Reorder Pictures/ }).press('ArrowLeft');
  await expect.poll(names).toEqual(['Pictures', 'videos']);
  await panel.getByRole('button', { name: /^Reorder Pictures/ }).press('ArrowRight');
  await expect.poll(names).toEqual(['videos', 'Pictures']);
  await panel.getByRole('button', { name: 'Delete Pictures' }).click();
  await expect.poll(names).toEqual(['videos']);
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect.poll(names).toEqual(['videos', 'Pictures']);
  // Clean up.
  for (const n of ['Pictures', 'videos']) await panel.getByRole('button', { name: `Delete ${n}` }).click();
  await expect.poll(names).toEqual([]);
});

test('saved searches: tiles - a long name stays on one line and slides, its first and last letters never under the fade; a sheet on phones, a panel at the right on wider screens; groups in a tab of their own', async ({ page }) => {
  const tags = Array.from({ length: 6 }, (_, i) => `some_long_tag_name_${i}`);
  await page.route('**/api/saved*', (r) =>
    r.request().method() === 'GET'
      ? r.fulfill({
          json: {
            saved: [
              { id: 902, name: 'Short one', query: 'blue_sky', sort: '', count: 4 },
              { id: 903, name: tags.join(' '), query: 'red', sort: '', count: 5 },
            ],
          },
        })
      : r.continue(),
  );
  await page.route('**/api/news*', (r) => r.fulfill({ json: { saved: [], groups: [{ tag: 'some_group', children: 4, new: 2, seen_at: 0 }] } }));
  await page.route('**/api/saved/looks*', (r) =>
    r.fulfill({ json: { saved: {}, groups: [{ tag: 'some_group', count: 12, kids: ['blue_sky', 'red', 'sunset'], pics: [] }] } }),
  );
  await page.goto('/');
  await page.getByRole('button', { name: /^Saved searches/ }).click();
  const panel = page.getByRole('dialog', { name: 'Saved searches' });
  await expect(panel).toBeVisible();
  await panel.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished))); // (it has come in)
  // Where it is: along the bottom on a phone (a sheet), floating at the right under the search bar elsewhere.
  const box = (await panel.boundingBox())!;
  const view = page.viewportSize()!;
  if (view.width < 640) {
    await expect(panel).toHaveClass(/sheet/);
    expect(Math.abs(box.y + box.height - view.height)).toBeLessThan(2);
  } else {
    await expect(panel).toHaveClass(/side/);
    expect(Math.abs(box.x + box.width - (view.width - 12))).toBeLessThan(2);
    const bar = (await page.locator('.bar').first().boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(bar.y + bar.height);
  }
  // The long name: one line, sliding, its start clear of the fade at rest (soft edge only at the right).
  const name = panel.locator('li', { hasText: 'some_long_tag_name_5' }).locator('.name');
  await expect(name).toHaveClass(/long/);
  const short = panel.locator('li', { hasText: 'Short one' }).locator('.name');
  await expect(short).not.toHaveClass(/long/);
  const one = await name.evaluate((el) => ({ h: el.getBoundingClientRect().height, line: parseFloat(getComputedStyle(el).lineHeight), anim: getComputedStyle(el).animationName }));
  expect(one.h).toBeLessThan(one.line * 1.5);
  expect(one.anim).toContain('marquee-edges');
  const edges = await name.evaluate((el) => {
    const a = el.getAnimations().find((x) => (x as CSSAnimation).animationName === 'marquee-edges')!;
    a.pause();
    const { delay = 0, duration } = a.effect!.getTiming() as { delay: number; duration: number };
    a.currentTime = delay + duration * 0.05; // (at rest, its start)
    const s = getComputedStyle(el);
    const at = [s.getPropertyValue('--edge-l').trim(), s.getPropertyValue('--edge-r').trim()];
    a.currentTime = delay + duration * 0.78; // (at rest, its end)
    const s2 = getComputedStyle(el);
    return [...at, s2.getPropertyValue('--edge-l').trim(), s2.getPropertyValue('--edge-r').trim()];
  });
  expect(edges).toEqual(['0px', '14px', '14px', '0px']);
  // The groups: a tab, each a tile with its tags and its files; New group goes to the Tags page.
  await panel.getByRole('tab', { name: 'Parents' }).click();
  const group = panel.getByRole('button', { name: /some.group/ });
  await expect(group).toContainText('4 tags · 12 files');
  await expect(group).toContainText('blue_sky, red, sunset, +1');
  await expect(group.locator('.new-pill')).toHaveText('2 new');
  await expect(panel.getByRole('button', { name: 'Edit' })).toHaveCount(0); // (groups are edited on the Tags page)
  await panel.getByRole('button', { name: 'New parent' }).click();
  await expect(page).toHaveURL(/\/tags/);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});
test('saved searches: a tap closes the menu smoothly first (a sheet slides away), then runs; a lifted tile tilts as a whole, its border too', async ({ page }) => {
  await page.route('**/api/saved*', (r) =>
    r.request().method() === 'GET'
      ? r.fulfill({ json: { saved: [{ id: 902, name: 'Short one', query: 'blue_sky', sort: '', count: 4 }, { id: 903, name: 'Other one', query: 'red', sort: '', count: 5 }] } })
      : r.continue(),
  );
  await page.route('**/api/news*', (r) => r.fulfill({ json: { saved: [], groups: [] } }));
  await page.goto('/');
  await page.getByRole('button', { name: /^Saved searches/ }).click();
  const panel = page.getByRole('dialog', { name: 'Saved searches' });
  await panel.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
  // Lifted: the tile itself turns (not only what's in it).
  const tile = panel.locator('li', { hasText: 'Short one' });
  const b = (await tile.boundingBox())!;
  await page.mouse.move(b.x + b.width / 2, b.y + 30);
  await page.mouse.down();
  await expect(tile).toHaveClass(/lifted/);
  await expect.poll(() => tile.evaluate((el) => getComputedStyle(el).rotate)).toBe('-1.5deg');
  await page.mouse.up();
  await expect(tile).not.toHaveClass(/lifted/);
  // Edit, then Done: each tile shows once - never its edit layer and itself at the same time.
  await panel.getByRole('button', { name: 'Edit' }).click();
  await expect(panel.locator('input.rename')).toHaveCount(2);
  const twice = page.evaluate(
    () =>
      new Promise<number>((done) => {
        let most = 0;
        const t0 = performance.now();
        const f = () => {
          most = Math.max(most, document.querySelectorAll('ul.tiles > li:has(input.rename):has(.run)').length);
          if (performance.now() - t0 < 600) requestAnimationFrame(f);
          else done(most);
        };
        requestAnimationFrame(f);
      }),
  );
  await panel.getByRole('button', { name: 'Done' }).click();
  expect(await twice).toBe(0);
  // No groups yet: the tab is there all the same, saying what a group is.
  await panel.getByRole('tab', { name: 'Parents' }).click();
  await expect(panel.getByText('No parent tags yet')).toBeVisible();
  await expect(panel.getByRole('button', { name: 'New parent' })).toBeVisible();
  await panel.getByRole('tab', { name: 'Saved' }).click();
  // A tap: the menu goes (still there, moving away) before the search runs.
  await panel.getByRole('button', { name: /^Short one/ }).click();
  const going = await page.evaluate(() => {
    const el = document.querySelector('[role="dialog"][aria-label="Saved searches"]');
    return { there: !!el, moving: !!el && el.getAnimations().length > 0, url: location.search };
  });
  expect(going.there && going.moving).toBe(true);
  await expect(panel).toHaveCount(0);
  await expect(page).toHaveURL(/blue_sky/);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});
test('saved searches: the tiles\' pictures fade in as they come (even ones the browser has), no library icon before them; opened again, they come in with the menu', async ({ page }) => {
  await page.route('**/api/saved*', (r) =>
    r.request().method() === 'GET' ? r.fulfill({ json: { saved: [{ id: 902, name: 'Short one', query: 'blue_sky', sort: '', count: 4 }] } }) : r.continue(),
  );
  await page.goto('/');
  await expect(page.locator('.sizer > .tile img.in').nth(2)).toBeAttached();
  // Its pictures: three the grid shows (the browser has them), a moment after the menu opens.
  const pics = await page.locator('.sizer > .tile').evaluateAll((ts) =>
    ts.slice(0, 3).map((t) => ({ id: Number((t as HTMLElement).dataset.id), thumb: t.querySelector('img')!.getAttribute('src') })),
  );
  await page.route('**/api/saved/looks*', async (r) => {
    await new Promise((d) => setTimeout(d, 500));
    await r.fulfill({ json: { saved: { 902: { count: 4, pics } }, groups: [] } });
  });
  // (each picture's fade, and whether the library icon showed before the pictures)
  const watch = () =>
    page.evaluate(
      () =>
        new Promise<{ faded: number; icon: boolean; pics: number }>((done) => {
          const faded = new Set<Element>();
          let icon = false;
          const t0 = performance.now();
          const f = () => {
            for (const i of document.querySelectorAll('.mosaic img')) if (i.getAnimations().some((a) => a.playState === 'running')) faded.add(i);
            if (!document.querySelector('.mosaic img') && document.querySelector('.mosaic.none svg')) icon = true;
            if (performance.now() - t0 < 1500) requestAnimationFrame(f);
            else done({ faded: faded.size, icon, pics: document.querySelectorAll('.mosaic img').length });
          };
          requestAnimationFrame(f);
        }),
    );
  const star = page.getByRole('button', { name: /^Saved searches/ });
  const panel = page.getByRole('dialog', { name: 'Saved searches' });
  let seen = watch();
  await star.click();
  const first = await seen;
  expect(first.pics).toBeGreaterThan(0);
  expect(first.faded).toBe(first.pics);
  expect(first.icon).toBe(false);
  await panel.getByRole('button', { name: 'Close' }).click();
  await expect(panel).toHaveCount(0);
  // Again: the last pictures are there at once (the menu's own animation brings them), then asked again.
  seen = watch();
  await star.click();
  const again = await seen;
  expect(again.pics).toBe(first.pics);
  expect(again.faded).toBe(0);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});
test('fast scroller: drag the handle to jump, with a date bubble; a press beside the handle is not the scroller\'s', async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 430 }); // a short window: 26 files fill several screens
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible();
  const thumb = page.getByRole('scrollbar', { name: 'Fast scroll' });
  await expect(thumb).toBeAttached();
  const grid = page.locator('#grid-scroller');
  const scrollbarWidth = await grid.evaluate((el) => el.offsetWidth - el.clientWidth);
  expect(scrollbarWidth).toBe(0); // no second (native) scrollbar

  const box = (await thumb.boundingBox())!;
  const gridBox = (await grid.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, gridBox.y + gridBox.height / 2, { steps: 5 });
  // While dragging: the bubble says when these files are from.
  await expect(page.locator('.fast .bubble')).toHaveText(/\d/);
  await page.mouse.move(box.x + box.width / 2, gridBox.y + gridBox.height + 40, { steps: 5 });
  await page.mouse.up();
  await expect(page.locator('.fast .bubble')).toHaveCount(0);
  const atEnd = await grid.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
  expect(atEnd).toBeLessThan(2);
  await expect(page.locator('.tile[data-i="25"]')).toBeVisible();
  await expect(page.locator('.tile[data-i="25"] img')).toHaveClass(/in/); // loaded where it stopped

  // Only the handle takes presses: beside it (where the track is) is the grid's.
  await page.waitForTimeout(300);
  const nowBox = (await grid.boundingBox())!;
  const under = await page.evaluate(([x, y]) => !!document.elementFromPoint(x, y)?.closest('.fast'), [box.x + box.width / 2, nowBox.y + 10]);
  expect(under).toBe(false);
});

test('viewer opens out of its thumbnail and closes back into it', async ({ page }) => {
  await page.goto('/?q=system:type%3Dimage');
  await expect(page.locator('.tile img.in').first()).toBeVisible();
  const tile = (await page.locator('.tile').nth(2).boundingBox())!;
  await page.locator('.tile').nth(2).click();
  // The copy starts on the tile, the real viewer waits hidden.
  const frame = page.locator('.hero-layer .hero-frame');
  await expect(frame).toHaveCount(1);
  await expect(page.locator('.viewer')).toHaveClass(/hidden/);
  await expect(page.locator('.hero-layer')).toHaveCount(0); // done
  await expect(page.locator('.viewer')).not.toHaveClass(/hidden/);

  // Closing shrinks it back onto the tile.
  await page.getByRole('button', { name: 'Close' }).click();
  await expect(page.locator('.viewer')).toHaveCount(0);
  await expect(frame).toHaveCount(1);
  const end = await frame.evaluate(
    (el) =>
      new Promise<DOMRect>((resolve) => {
        const a = el.getAnimations()[0];
        a.finish();
        resolve(el.getBoundingClientRect());
      }),
  );
  expect(Math.abs(end.x - tile.x)).toBeLessThan(2);
  expect(Math.abs(end.width - tile.width)).toBeLessThan(2);
  await expect(page.locator('.hero-layer')).toHaveCount(0);
});

// Two files "arrive" at the top: the server's answer, reordered (the last two
// files moved to the front, as a newest-first search gets new downloads). at: where they land instead - another order
// puts new files anywhere (oldest first, uploaded, size, random).
async function arriveTwo(page: import('@playwright/test').Page, at = 0) {
  let arrived = false;
  await page.route('**/api/search?*', async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    if (arrived) {
      const ids: number[] = body.ids;
      const rest = ids.slice(0, -2);
      body.ids = [...rest.slice(0, at), ...ids.slice(-2), ...rest.slice(at)];
      // (where asked-for files are now, as the server would say: the made-up order's)
      if (body.found) for (const id of Object.keys(body.found)) body.found[id] = body.ids.indexOf(Number(id));
    }
    await route.fulfill({ response: res, json: body });
  });
  // wait: for the new list (taken in at once: the grid quiet); false - they wait for a quiet moment, nothing to wait for.
  return async (wait = true) => {
    arrived = true;
    await page.route('**/api/new?*', (route) => route.fulfill({ json: { new: 2 } }));
    const searched = wait ? page.waitForResponse((r) => r.url().includes('/api/search?')) : null;
    const asked = page.waitForResponse((r) => r.url().includes('/api/new?'));
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await asked;
    await searched;
    await page.unroute('**/api/new?*');
  };
}

// Arriving files go in only when nothing can land on the wrong file (2026-10-28: taps still opened the wrong file now
// and then while downloads ran): at the top of the grid, nothing open or selected, the grid still for a second.
test('arriving files wait while scrolled down - nothing on screen changes, a tap opens its file - and come in at the top', async ({ page }) => {
  await page.setViewportSize({ width: 400, height: 700 }); // a long list: 3 columns, it scrolls
  const arrive = await arriveTwo(page);
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible();
  const grid = page.locator('#grid-scroller');
  await grid.evaluate((el) => (el.scrollTop = 300));
  await page.waitForTimeout(300);
  // A tile in view and where it is.
  const tile = page.locator('.tile[data-i="9"]');
  const id = await tile.getAttribute('data-id');
  const before = (await tile.boundingBox())!;
  const lastTwo = await page.evaluate(async () => (await (await fetch('/api/search?q=&limit=26')).json()).ids.slice(-2));
  await arrive(false);
  await page.waitForTimeout(1500); // (longer than the quiet second)
  const same = page.locator(`.tile[data-id="${id}"]`);
  await expect(same).toHaveAttribute('data-i', '9'); // the list as it was...
  expect(Math.round((await same.boundingBox())!.y)).toBe(Math.round(before.y)); // ...nothing moved
  await expect(page.locator('.new-pill')).toHaveCount(0);
  // Pressing it opens that file.
  await same.click();
  await expect(page.getByText('10 / 26')).toBeVisible();
  await expect.poll(() => new URL(page.url()).searchParams.get('f')).toBe(id);
  await page.keyboard.press('Escape');
  await expect(page.locator('.viewer')).toHaveCount(0);
  await page.waitForTimeout(1500);
  await expect(same).toHaveAttribute('data-i', '9'); // (closed, but still scrolled down: they still wait)
  // Back at the top: they come in, first - and no empty cells (the top row's gap closes). (The mouse off the grid: resting
  // on a tile, its hover card opens - and arrivals wait for that too.)
  await page.mouse.move(2, 2);
  await grid.evaluate((el) => (el.scrollTop = 0));
  await expect(page.locator('.tile[data-i="0"]')).toHaveAttribute('data-id', String(lastTwo[0]), { timeout: 5000 });
  await expect(same).toHaveAttribute('data-i', '11');
  const gridLeft = (await grid.boundingBox())!.x;
  await expect.poll(async () => Math.round((await page.locator('.tile[data-i="0"]').boundingBox())!.x - gridLeft)).toBeLessThan(14);
  // (one row: compared once the tiles have slid into place)
  await expect
    .poll(async () => Math.round((await page.locator('.tile[data-i="0"]').boundingBox())!.y) - Math.round((await page.locator('.tile[data-i="2"]').boundingBox())!.y))
    .toBe(0);
});

test('scrolled to the very top, arriving files come into view: it stays at the top, the new files first', async ({ page }) => {
  await page.setViewportSize({ width: 400, height: 700 });
  const arrive = await arriveTwo(page);
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible();
  const grid = page.locator('#grid-scroller');
  const lastTwo = await page.evaluate(async () => (await (await fetch('/api/search?q=&limit=26')).json()).ids.slice(-2));
  await arrive();
  await expect(page.locator('.tile[data-i="0"]')).toHaveAttribute('data-id', String(lastTwo[0])); // the new ones first...
  await expect(page.locator('.tile[data-i="1"]')).toHaveAttribute('data-id', String(lastTwo[1]));
  expect(await grid.evaluate((el) => el.scrollTop)).toBeLessThan(2); // ...and still at the top, where they show
  await expect(page.locator('.tile[data-i="0"]')).toBeInViewport();
});

test('files arriving while a file is open wait until the viewer closes: it never changes file or place', async ({ page }) => {
  const arrive = await arriveTwo(page);
  await page.goto('/');
  const id = await page.locator('.tile').nth(3).getAttribute('data-id');
  await page.locator('.tile').nth(3).click();
  await expect(page.getByText('4 / 26')).toBeVisible();
  const src = await page.locator('.viewer .slide[data-slot="1"] img:not(.under)').getAttribute('style');
  await arrive(false);
  await page.waitForTimeout(1500);
  await expect(page.getByText('4 / 26')).toBeVisible(); // the same file, the same place
  expect(await page.locator('.viewer .slide[data-slot="1"] img:not(.under)').getAttribute('style')).toBe(src);
  expect(new URL(page.url()).searchParams.get('f')).toBe(id);
  // Closed: a second later they come in (at the top).
  await page.keyboard.press('Escape');
  await expect(page.locator(`.tile[data-id="${id}"]`)).toHaveAttribute('data-i', '5', { timeout: 5000 });
});

// Another order (oldest first, uploaded, size, random): new files land anywhere - the open file and what's on screen
// stay all the same (the open file changed by itself in other sorting situations too).
test('in another order, files arriving ahead of the open one: the viewer stays on its file', async ({ page }) => {
  const arrive = await arriveTwo(page, 2); // (two new files at places 3 and 4: the first file stays first)
  await page.goto('/');
  await page.locator('.tile').nth(5).click();
  await expect(page.getByText('6 / 26')).toBeVisible();
  const src = await page.locator('.viewer .slide[data-slot="1"] img:not(.under)').getAttribute('style');
  await arrive(false);
  await page.waitForTimeout(1500);
  await expect(page.getByText('6 / 26')).toBeVisible(); // the same file, the same place (they wait)
  expect(await page.locator('.viewer .slide[data-slot="1"] img:not(.under)').getAttribute('style')).toBe(src);
});

test('in another order, files arriving above what\'s on screen wait: nothing on screen moves, a tap opens that file', async ({ page }) => {
  await page.setViewportSize({ width: 400, height: 700 }); // 3 columns, it scrolls
  const arrive = await arriveTwo(page, 2); // (above the tiles on screen, below the first file)
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible();
  const grid = page.locator('#grid-scroller');
  await grid.evaluate((el) => (el.scrollTop = 300));
  await page.waitForTimeout(300);
  const tile = page.locator('.tile[data-i="9"]');
  await expect(tile).toBeInViewport();
  const id = await tile.getAttribute('data-id');
  const before = (await tile.boundingBox())!;
  await arrive(false);
  await page.waitForTimeout(1500);
  const same = page.locator(`.tile[data-id="${id}"]`);
  await expect(same).toHaveAttribute('data-i', '9');
  expect(Math.round((await same.boundingBox())!.y)).toBe(Math.round(before.y));
  expect(Math.round((await same.boundingBox())!.x)).toBe(Math.round(before.x));
  await same.click();
  await expect(page.getByText('10 / 26')).toBeVisible();
  await expect.poll(() => new URL(page.url()).searchParams.get('f')).toBe(id);
});

test('taps the moment files arrive always open the tile that was tapped', async ({ page }) => {
  await page.setViewportSize({ width: 400, height: 700 });
  const arrive = await arriveTwo(page);
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible();
  for (const k of [4, 1, 7]) {
    const tile = page.locator(`.tile[data-i="${k}"]`);
    const id = await tile.getAttribute('data-id');
    const b = (await tile.boundingBox())!;
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2); // aiming...
    await arrive(false); // ...files arrive...
    await page.mouse.down(); // ...the tap
    await page.mouse.up();
    await expect(page.locator('.viewer')).toBeVisible();
    await expect.poll(() => new URL(page.url()).searchParams.get('f')).toBe(id);
    await page.keyboard.press('Escape');
    await expect(page.locator('.viewer')).toHaveCount(0);
    await page.waitForTimeout(1500); // (they come in now, the grid still)
  }
});

test('the details stay open and where they were scrolled when files arrive', async ({ page }) => {
  const arrive = await arriveTwo(page);
  await page.goto('/');
  await page.locator('.tile').nth(3).click();
  await page.getByRole('button', { name: 'Details', exact: true }).click();
  const panel = page.getByRole('complementary', { name: 'Details' });
  await expect(panel).toBeVisible();
  await panel.evaluate((el) => ((el as any).__marker = 'same'));
  const body = panel.locator('.panel-body');
  await body.evaluate((el) => {
    el.style.paddingBottom = '2000px'; // room to scroll, whatever the file has
    el.scrollTop = 120;
  });
  let reloads = 0;
  page.on('request', (r) => {
    if (/\/api\/files\/\d+\/tags$/.test(new URL(r.url()).pathname)) reloads++;
  });
  await arrive(false);
  await page.waitForTimeout(1500);
  await expect(page.getByText('4 / 26')).toBeVisible(); // (they wait while it's open)
  expect(reloads).toBe(0); // the details never switched to another file for a moment
  expect(await panel.evaluate((el) => (el as any).__marker)).toBe('same'); // not closed and reopened
  expect(await body.evaluate((el) => el.scrollTop)).toBe(120);
});

test('settings: a site login is entered in a dialog from its ⋯ menu, tested, saved and removed - never shown back', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-webkit', 'one run is enough: credentials are on the server');
  await page.goto('/settings/sites');
  const site = page.locator('article.site', { has: page.getByRole('heading', { name: 'test-auth.invalid' }) });
  await expect(site.locator('.status')).toHaveText('Needs an account');
  // The card only says a login is needed; the boxes are in a dialog (its ⋯ item, or that line).
  await expect(site.getByRole('textbox')).toHaveCount(0);
  await expect(site.getByRole('button', { name: /^Login needed/ })).toBeVisible();
  await rowMenu(page, 'test-auth.invalid', 'Log in');
  const dialog = page.getByRole('dialog', { name: 'Log in to test-auth.invalid' });
  await expect(dialog.getByText('Copy them from your account options.')).toBeVisible();
  const key = dialog.getByLabel('test-auth.invalid API key');
  const user = dialog.getByLabel('test-auth.invalid User ID');
  await expect(key).toHaveAttribute('type', 'password');
  await expect(dialog.getByRole('button', { name: 'Save' })).toBeDisabled();
  await expect(dialog.getByRole('button', { name: 'Test' })).toBeDisabled();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toHaveCount(0);

  await site.getByRole('button', { name: /^Login needed/ }).click();
  await key.fill('e2e-test-key');
  await user.fill('1234');
  await dialog.getByRole('button', { name: 'Show what I typed' }).first().click();
  await expect(key).toHaveAttribute('type', 'text');
  // Test: what's typed, before saving (the test site is down) - nothing saved by it.
  const tested = page.waitForRequest((r) => r.url().includes('/api/sites/test-auth/test'));
  await dialog.getByRole('button', { name: 'Test' }).click();
  expect((await tested).postDataJSON()).toEqual({ values: { api_key: 'e2e-test-key', user_id: '1234' } });
  await expect(dialog.getByRole('status')).toContainText("didn't accept");
  await expect(site.locator('.status')).toHaveText('Needs an account');
  await user.fill('12345');
  await expect(dialog.getByRole('status')).toHaveCount(0); // (a result for other values goes)

  const listed = page.waitForResponse((r) => r.url().includes('/api/sites/test-auth/credentials'));
  await dialog.getByRole('button', { name: 'Save' }).click();
  const body = await (await listed).text();
  expect(body).not.toContain('e2e-test-key'); // never sent back
  // Saved: the dialog closes, the card says so, and it was tested straight away.
  await expect(dialog).toHaveCount(0);
  await expect(site.locator('.account:not([inert])')).toContainText('Login saved');
  await expect(site.locator('.status')).toHaveText('Not connected');
  await expect(site.getByRole('status')).toContainText("didn't accept");

  // After a reload: still saved, still not shown; Change login shows empty boxes marked saved.
  await page.reload();
  await expect(site.locator('.status')).toHaveText('Ready');
  await expect(site.locator('.account:not([inert])')).toContainText('Login saved');
  expect(await page.content()).not.toContain('e2e-test-key');
  await rowMenu(page, 'test-auth.invalid', 'Change login');
  await expect(dialog.locator('.saved')).toHaveCount(2);
  await expect(key).toHaveValue('');
  await expect(key).toHaveAttribute('placeholder', /Saved/);
  await expect(dialog.getByRole('button', { name: 'Test' })).toBeEnabled(); // (the saved login)
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);

  await rowMenu(page, 'test-auth.invalid', 'Remove login');
  await confirmIn(page, 'Remove');
  await expect(site.locator('.status')).toHaveText('Needs an account');
  await expect(site.getByRole('button', { name: /^Login needed/ })).toBeVisible();
});

test('tag browser: counts, filter, namespace, rename your own tag, alias a tag', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-webkit', 'one run is enough: renames change the shared library');
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible();
  await page.evaluate(async () => {
    const ids: number[] = (await (await fetch('/api/search?q=&limit=3')).json()).ids;
    await fetch('/api/tags', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids, add: ['browse_typo'], remove: [] }) });
  });
  await page.goto('/tags/all');
  const card = page.getByRole('region', { name: 'All tags' });
  const row = (t: string) => card.locator('li', { has: page.getByRole('button', { name: new RegExp(`^${t}( |$)`) }) });
  await expect(row('blue_sky').locator('.count')).toHaveText('4');

  // Filter and namespace.
  await card.getByRole('textbox', { name: 'Filter tags' }).fill('browse');
  await expect(card.locator('li')).toHaveCount(1);
  await expect(card.getByText(/^1 tag$/)).toBeVisible();
  await card.getByRole('radio', { name: 'Creator' }).click();
  await expect(card.getByText('No tags match.')).toBeVisible();
  await card.getByRole('radio', { name: 'All' }).click();

  // Rename (a tag only the user added).
  await rowMenu(page, 'browse_typo', 'Rename');
  await card.getByRole('combobox', { name: 'New name' }).fill('browse_fixed');
  await card.getByRole('button', { name: 'Rename', exact: true }).last().click();
  await expect(page.getByText(/Renamed browse_typo to browse_fixed on 3 files/)).toBeVisible();
  await expect(row('browse_fixed').locator('.count')).toHaveText('3');
  await expect(row('browse_typo')).toHaveCount(0);

  // Alias: browse_fixed stands for blue_sky (shows in Siblings), then undone.
  await rowMenu(page, 'browse_fixed', 'Alias');
  await card.getByRole('combobox', { name: 'Ideal tag' }).fill('blue_sky');
  await card.getByRole('button', { name: 'Alias', exact: true }).last().click();
  await expect(row('browse_fixed')).toContainText('→ blue_sky');
  // It shows under Tag rules > Siblings (the other sub-page); remove it there.
  await page.goto('/tags/rules');
  await expect(page.locator('section.card', { has: page.getByRole('heading', { name: 'Siblings' }) })).toContainText('browse_fixed');
  await page.getByRole('button', { name: 'Remove sibling browse_fixed' }).click();
  await page.goto('/tags/all');
  await expect(card.getByRole('textbox', { name: 'Filter tags' })).toBeVisible();
  await card.getByRole('textbox', { name: 'Filter tags' }).fill('browse');

  // Tapping a tag searches for it (once the filtered list has loaded).
  await expect(card.getByText('1 tag', { exact: true })).toBeVisible();
  await row('browse_fixed').getByRole('button').first().click();
  await expect(page).toHaveURL(/\/view\?q=browse_fixed/); // (the results page: the library's search stays)
  await expect(page.getByText(/^3 files/)).toBeVisible();
  // (the tag off again: the next test on this server - or this one run again - starts without it)
  await page.evaluate(async () => {
    const ids: number[] = (await (await fetch('/api/search?q=browse_fixed&limit=10')).json()).ids;
    await fetch('/api/tags', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids, add: [], remove: ['browse_fixed'] }) });
  });
});

test('tags: sections like Settings - Tags opens on Tag rules, All tags beside it (wide) or from the list (phones)', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Menu' }).click();
  const nav = page.getByRole('navigation', { name: 'Main' });
  await expect(nav.getByRole('button', { name: 'All tags' })).toHaveCount(0); // folded to begin with
  await unfold(page, 'tags');
  await expect(nav.getByRole('button', { name: 'All tags' })).toBeVisible();
  await nav.getByRole('button', { name: 'Tags', exact: true }).click();
  await expect(page).toHaveURL(/\/tags\/rules$/);
  await expect(page.getByRole('heading', { name: 'Parents' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'All tags' })).toHaveCount(0); // not in this section
  await page.reload(); // stays on the section
  await expect(page.getByRole('heading', { name: 'Blacklist' })).toBeVisible();

  if (isPhone(page)) await page.getByRole('button', { name: 'Tags', exact: true }).click(); // back to the list
  await page.getByRole('navigation', { name: 'Tags sections' }).getByRole('button', { name: /^All tags/ }).click();
  await expect(page).toHaveURL(/\/tags\/all$/);
  await expect(page.getByRole('region', { name: 'All tags' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Parents' })).toHaveCount(0);

  // The menu marks the section you're on.
  await page.getByRole('button', { name: 'Menu' }).click();
  await expect(nav.getByRole('button', { name: 'All tags' })).toHaveAttribute('aria-current', 'page');
});

test('details: "Found by" shows the search or subscription, Open jumps to the subscription', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-webkit', 'one run is enough: the subscription is on the server');
  await page.goto('/');
  const sub = await page.evaluate(() =>
    fetch('/api/subscriptions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ site: 'test-down', query: 'found_by_sub', interval: 86400, initial_max: 0 }),
    }).then((r) => r.json()),
  );
  // Files from disk have no sources: pretend this one was downloaded by the subscription and also met by a search.
  await page.route('**/api/files/*/tags', async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    body.sources = [
      { site: 'test-down', query: 'found_by_sub', subscription_id: sub.id, downloaded: true, first_at: Date.now() },
      { site: 'test-down', query: 'some_search', downloaded: false, first_at: Date.now() },
    ];
    await route.fulfill({ response: res, json: body });
  });
  await page.locator('.tile').nth(3).click();
  await page.getByRole('button', { name: 'Details' }).click();
  const found = page.getByRole('region', { name: "Where it's from" });
  // Only what downloaded it (not the search that met it later).
  await expect(found.locator('li')).toHaveCount(1);
  await expect(found.locator('li').first()).toContainText('Subscription on test-down.invalid');

  await found.getByRole('button', { name: 'Open the subscription found_by_sub' }).click();
  await expect(page).toHaveURL(/\/downloads$/);
  const row = page.locator(`li[data-sub="${sub.id}"]`);
  await expect(row).toHaveClass(/flash/);
  await expect(row).toBeInViewport();
  await rowMenu(page, 'found_by_sub', 'Unsubscribe');
  await confirmIn(page, 'Unsubscribe');
});

test('changing the sort order loads the new first screen at once (no scroll needed)', async ({ page }) => {
  // The 3 newest files: switching to oldest first gives 3 other files - the same count,
  // the same rows on screen - none of them loaded yet.
  await page.goto('/?q=system:limit%3D3');
  await expect(page.getByText(/^3 files/)).toBeVisible();
  await expect(page.locator('.tile[data-i="0"] img.in')).toBeVisible();
  await pickSort(page, 'Oldest imported');
  await expect.poll(() => new URL(page.url()).searchParams.get('sort')).toBe('imported_asc');
  // The oldest files weren't loaded before; they must appear without scrolling.
  for (const i of [0, 1, 2]) await expect(page.locator(`.tile[data-i="${i}"] img.in`)).toBeVisible({ timeout: 3000 });
  await pickSort(page, 'Newest imported');
});

test('video scrub bar: the picture follows the finger (preview frame in the player), small frame on hover', async ({ page }) => {
  await page.goto('/?q=system:type%3Dvideo');
  await expect(page.getByText(/^2 files/)).toBeVisible();
  // The server makes preview frames in the background when it starts.
  const id = await page.evaluate(async () => (await (await fetch('/api/search?q=system:type%3Dvideo&limit=1')).json()).ids[0]);
  await expect
    .poll(() => page.evaluate(async (id) => (await fetch(`/api/files/${id}/sprite`)).status, id), { timeout: 20000 })
    .toBe(200);
  const sprite = await page.evaluate(async (id) => (await fetch(`/api/files/${id}/sprite`)).json(), id);
  expect(sprite.frames).toBeGreaterThan(1);
  const img = await page.evaluate(async (u) => { const r = await fetch(u); return r.status + ' ' + r.headers.get('content-type'); }, sprite.url);
  expect(img).toBe('200 image/webp');

  await page.locator('.tile').nth(0).click();
  const track = page.getByRole('slider', { name: 'Position' });
  await expect(track).toBeVisible();
  const video = page.locator('.viewer .slide[data-slot="1"] video');
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.duration || 0)).toBeGreaterThan(1);
  await page.waitForResponse((r) => r.url().includes('/sprite'), { timeout: 2000 }).catch(() => {});
  const box = (await track.boundingBox())!;
  const y = box.y + box.height / 2;

  // Hovering with a mouse: the small frame above the bar, the picture untouched.
  await page.mouse.move(box.x + box.width * 0.5, y);
  await expect(page.locator('.controls .preview .frame')).toBeVisible();
  await expect(page.locator('.viewer .scrub-frame')).toHaveCount(0);

  // Scrubbing: the frame shows in the player, over the picture and the same size; no small frame.
  // (Recorded as it appears: with a tiny test video the real picture can catch up almost at once,
  // and then the stand-in is rightly gone again.)
  await page.evaluate(() => {
    const w = window as any;
    w.__frames = [];
    new MutationObserver(() => {
      const el = document.querySelector('.viewer .scrub-frame') as HTMLElement | null;
      const v = document.querySelector('.viewer .slide[data-slot="1"] video') as HTMLVideoElement | null;
      if (!el || !v) return;
      const r = el.getBoundingClientRect();
      const vr = v.getBoundingClientRect();
      const k = Math.min(vr.width / v.videoWidth, vr.height / v.videoHeight);
      w.__frames.push({ w: r.width, h: r.height, vw: v.videoWidth * k, vh: v.videoHeight * k, pos: getComputedStyle(el).backgroundPosition, img: getComputedStyle(el).backgroundImage, small: !!document.querySelector('.controls .preview .frame') });
    }).observe(document.querySelector('.viewer')!, { subtree: true, childList: true, attributes: true, attributeFilter: ['style'] });
  });
  await page.mouse.move(box.x + box.width * 0.2, y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.7, y, { steps: 5 });
  await expect(page.locator('.controls .preview .at')).toBeVisible(); // the time stays above the bar
  await page.mouse.move(box.x + box.width * 0.05, y, { steps: 3 });
  const frames: any[] = await page.evaluate(() => (window as any).__frames);
  expect(frames.length).toBeGreaterThan(0);
  const f0 = frames[0];
  expect(Math.abs(f0.w - f0.vw)).toBeLessThan(3);
  expect(Math.abs(f0.h - f0.vh)).toBeLessThan(3);
  expect(f0.img).toContain('/sprites/');
  expect(frames.some((f) => f.small)).toBe(false); // no small frame while scrubbing
  expect(new Set(frames.map((f) => f.pos)).size).toBeGreaterThan(1); // other frames as it moves
  // One picture while the finger is down: the preview stays, even once the video
  // has caught up underneath (switching back and forth flickered).
  for (let i = 0; i < 4; i++) {
    await page.waitForTimeout(150);
    await expect(page.locator('.viewer .scrub-frame')).toHaveCount(1);
  }
  await page.mouse.up();
  // Once the video shows the spot itself, the preview gives way.
  await expect(page.locator('.viewer .scrub-frame')).toHaveCount(0);
});

test('video scrubbing: one seek at a time, never queued; exact seek on release; playback resumes', async ({ page }) => {
  await page.goto('/?q=system:type%3Dvideo');
  await expect(page.getByText(/^2 files/)).toBeVisible();
  await page.locator('.tile').nth(0).click();
  const video = page.locator('.viewer .slide[data-slot="1"] video');
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.duration || 0)).toBeGreaterThan(1);
  await expect(page.getByRole('button', { name: 'Pause' })).toBeVisible(); // playing
  await video.evaluate((v: HTMLVideoElement) => {
    const w = window as any;
    w.__seeks = 0;
    w.__overlap = 0;
    let inFlight = false;
    v.addEventListener('seeking', () => {
      w.__seeks++;
      if (inFlight) w.__overlap++;
      inFlight = true;
    });
    v.addEventListener('seeked', () => (inFlight = false));
  });
  const track = page.getByRole('slider', { name: 'Position' });
  const box = (await track.boundingBox())!;
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + box.width * 0.1, y);
  await page.mouse.down();
  // Count from here: before the scrub paused it, the looping clip may have wrapped (a seek of its own).
  await page.evaluate(() => {
    const w = window as any;
    w.__seeks = 0;
    w.__overlap = 0;
  });
  await page.mouse.move(box.x + box.width * 0.8, y, { steps: 40 });
  await page.waitForTimeout(300);
  expect(await video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(true); // paused while scrubbing
  const seeks = await page.evaluate(() => (window as any).__seeks);
  expect(seeks).toBeGreaterThan(0); // the picture follows
  expect(seeks).toBeLessThan(40); // but not one seek per movement
  expect(await page.evaluate(() => (window as any).__overlap)).toBe(0); // never queued
  // The dot and the played bar are right under the finger.
  const knob = (await page.locator('.controls .knob').boundingBox())!;
  expect(Math.abs(knob.x + knob.width / 2 - (box.x + box.width * 0.8))).toBeLessThan(3);
  const played = (await page.locator('.controls .played').boundingBox())!;
  expect(Math.abs(played.x + played.width - (box.x + box.width * 0.8))).toBeLessThan(3);
  await page.mouse.up();
  const t = await video.evaluate((v: HTMLVideoElement) => v.currentTime / v.duration);
  expect(t).toBeGreaterThan(0.7);
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(false); // playing again
});


test('library: Sort and filters > From picks which sites to show files from (one or more: a chip; All sites removes it); phones: a bottom sheet', async ({ page }) => {
  // (the test library's files come from no site: the counts are made up - two sites with files, safebooru with none,
  // and a gallery site, which is a comic site: never in the media's list)
  await page.route('**/api/sites', async (r) => {
    const res = await r.fetch();
    const body = await res.json();
    body.sites.push({ ...body.sites[0], id: 'gallery-site', site: 'gallery.test', host: 'gallery.test', engine: 'ehentai', off: false });
    await r.fulfill({ response: res, json: body });
  });
  await page.route('**/api/search/sites?*', (r) =>
    r.fulfill({
      json: {
        total: 26,
        sites: [
          { site: 'test-down', count: 3 },
          { site: 'test-slow', count: 2 },
          { site: 'gallery-site', count: 4 },
          { site: 'gone-site', count: 1, address: 'gone.test' }, // (removed, its file kept)
          { site: 'user', count: 6 }, // (files added by hand: not a site)
        ],
      },
    }),
  );
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible();
  await expect(page.locator('.library .status')).toHaveCount(0); // nothing to say under the search: no line
  const filters = page.getByRole('button', { name: 'Filters', exact: true });
  await filters.click();
  if (isPhone(page)) {
    // A sheet along the bottom, edge to edge.
    const panel = page.locator('.panel[data-sheet]');
    await expect(panel).toBeVisible();
    await page.waitForTimeout(300); // it has risen
    const b = (await panel.boundingBox())!;
    expect(b.x).toBeLessThanOrEqual(0.5);
    expect(Math.abs(b.x + b.width - page.viewportSize()!.width)).toBeLessThan(1);
    expect(Math.abs(b.y + b.height - page.viewportSize()!.height)).toBeLessThan(1);
  }
  const picker = page.getByRole('button', { name: /^Show files from/ });
  await expect(picker).toHaveText(/All sites/);
  await picker.click();
  const from = page.getByRole('dialog', { name: 'Show files from' });
  await expect(from.getByRole('button', { name: /^All sites/ })).toContainText('26'); // counts for this search
  await expect(from.getByRole('button', { name: /^All sites/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(from.getByRole('button', { name: /^test-down.invalid/ })).toContainText('3'); // sites by address, with their counts
  await expect(from.getByRole('button', { name: /^safebooru.org/ })).toHaveCount(0); // no files from it: not listed
  await expect(from.getByRole('button', { name: /^gallery.test/ })).toHaveCount(0); // a comic site: not in the media's
  // A removed site is listed while the search has files from it, by its address (2026-11-17); files added by hand
  // aren't a site.
  await expect(from.getByRole('button', { name: /^gone.test/ })).toContainText('1');
  await expect(from.getByRole('button', { name: /^user/ })).toHaveCount(0);
  await from.getByRole('button', { name: /^test-down.invalid/ }).click();
  await expect(page).toHaveURL(/system(%3A|:)site(%3D|=)test-down(&|$)/);
  await expect(page.locator('.bar .chip')).toHaveText(/from test-down.invalid/);
  await expect(from.getByRole('button', { name: /^test-down.invalid/ })).toHaveAttribute('aria-pressed', 'true'); // the page stays
  await expect(page.getByText('Nothing matches this search.')).toBeVisible(); // files from disk come from no site
  // A second site: files from either.
  await from.getByRole('button', { name: /^test-slow.invalid/ }).click();
  await expect(page).toHaveURL(/system(%3A|:)site(%3D|=)test-down(%2C|,)test-slow/);
  await expect(page.locator('.bar .chip')).toHaveText(/from test-down.invalid or test-slow.invalid/);
  await from.getByRole('button', { name: 'Back to sort and filters' }).click();
  await expect(picker).toHaveText(/test-down.invalid, test-slow.invalid/);
  // Unticking one leaves the other.
  await picker.click();
  await from.getByRole('button', { name: /^test-down.invalid/ }).click();
  await expect(page.locator('.bar .chip')).toHaveText('from test-slow.invalid');

  // All sites takes the chip out (other chips stay).
  await page.goto('/?q=system:type%3Dimage%20system:site%3Dtest-down');
  await filters.click();
  await picker.click();
  await from.getByRole('button', { name: /^All sites/ }).click();
  await expect(page.locator('.bar .chip')).toHaveCount(1);
  await expect(page.locator('.bar .chip')).toHaveText(/images/);
  await from.getByRole('button', { name: 'Back to sort and filters' }).click();
  await expect(picker).toHaveText(/All sites/);
  // The Other group has no Site entry any more (the From row does it).
  await expect(page.getByRole('dialog', { name: /filter/i }).getByRole('button', { name: /^Site/ })).toHaveCount(0);
});

test('downloads: a failed search says when it tries again by itself', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-webkit', 'one run is enough: the queue is on the server');
  await page.goto('/downloads');
  const d = await page.evaluate(() =>
    fetch('/api/downloads', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ site: 'test-down', query: 'retry_demo', max_posts: 0 }) }).then((r) => r.json()),
  );
  // (Shown live too - another test - but this one is about the retry line: read once it has failed.)
  await expect.poll(async () => (await (await page.request.get('/api/downloads')).json()).searches.find((x: { id: number }) => x.id === d.id)?.state).toBe('failed');
  await page.reload();
  await dlTab(page, 'History');
  const row = page.locator('.stack .item', { hasText: 'retry_demo' });
  await expect(row.locator('.state')).toHaveText('Failed');
  await expect(row.locator('.qsum')).toHaveText(/Trying again in 1 min/); // (finished ones are cards like the queue's: its summary)
  // Finished has Retry failed: every failed download tries again at once.
  const finished = page.locator('section.card', { has: page.getByRole('heading', { name: 'Finished' }) });
  const tries = (await (await page.request.get('/api/downloads')).json()).searches.find((s: { id: number }) => s.id === d.id)?.attempts ?? 0;
  await finished.getByRole('button', { name: 'Retry failed' }).click();
  await expect(page.getByText(/^Retrying \d+ failed downloads?$/)).toBeVisible();
  await expect
    .poll(async () => (await (await page.request.get('/api/downloads')).json()).searches.find((s: { id: number }) => s.id === d.id)?.attempts ?? 0)
    .toBeGreaterThan(tries); // it ran again (the test site is down: failed again)
  await expect(row.locator('.state')).toHaveText('Failed');
  await expect(row.locator('.qsum')).toHaveText(/Trying again in/);
  // Retry all can leave a different search at the front of this site's stack.
  await unfoldStacks(finished);
  await rowMenu(page, 'the download retry_demo', 'Remove');
  expect(d.id).toBeTruthy();
});

test('settings: download rules are saved on the server (empty = no limit)', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-webkit', 'one run is enough: settings are on the server');
  await page.goto('/settings/rules');
  const video = page.getByLabel('Skip videos larger than (MB)');
  await expect(video).toHaveValue('');
  await expect(video).toHaveAttribute('placeholder', 'No limit');
  await video.fill('500');
  await video.press('Tab');
  await expect.poll(async () => (await page.evaluate(async () => (await fetch('/api/settings')).json())).skipVideoMB).toBe(500);
  await page.reload();
  await expect(video).toHaveValue('500');
  await video.fill('');
  await video.press('Tab');
  await expect.poll(async () => (await page.evaluate(async () => (await fetch('/api/settings')).json())).skipVideoMB).toBe(0);
});

test('settings: the downloader skips files from a year and older', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-webkit', 'one run is enough: settings are on the server');
  const saved = async () => (await page.evaluate(async () => (await fetch('/api/settings')).json())).skipUploadedYear;
  await page.goto('/settings/downloads');
  const year = page.getByLabel('Skip files uploaded in this year or earlier');
  await expect(year).toHaveValue('');
  await year.fill('2015');
  await year.press('Tab');
  await expect.poll(saved).toBe(2015);
  // Not a year: the box goes back to what's set.
  await year.fill('15');
  await year.press('Tab');
  await expect(year).toHaveValue('2015');
  await year.fill('');
  await year.press('Tab');
  await expect.poll(saved).toBe(0);
});

test('settings: delete old files says what it takes and what frees the disk', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-webkit' && test.info().project.name !== 'iphone', 'a desktop and a phone');
  const posts: unknown[] = [];
  let state: Record<string, unknown> = {
    years: [
      { year: 2015, files: 1000, bytes: 2_000_000_000, favorites: 2 },
      { year: 2019, files: 500, bytes: 1_000_000_000 },
      { year: 2024, files: 40, bytes: 50_000_000 },
    ],
    undated: { items: 7, bytes: 70_000 },
    in_trash: [],
  };
  await page.route('**/api/old-files', (r) => r.fulfill({ json: state }));
  await page.route('**/api/old-files/job', (r) => r.fulfill({ json: { job: null } }));
  await page.route('**/api/old-files/delete', async (r) => {
    posts.push(r.request().postDataJSON());
    state = { ...state, years: [{ year: 2024, files: 40, bytes: 50_000_000 }], in_trash: [{ year: 2019, files: 1500, bytes: 3_000_000_000 }] };
    await r.fulfill({ json: { started: true } });
  });
  await page.route('**/api/old-files/purge', async (r) => {
    posts.push(r.request().postDataJSON());
    state = { ...state, in_trash: [] };
    await r.fulfill({ json: { started: true } });
  });
  await page.goto('/settings/library');
  const card = page.locator('section.card', { has: page.getByRole('heading', { name: 'Delete old files' }) });
  await expect(card).toContainText('7 files (68 KB) have no upload date and are never included.');
  await card.getByRole('button', { name: 'Uploaded in or before' }).click();
  // Each year counts everything before it.
  await page.getByRole('menuitemradio', { name: /2019 or earlier · 1,?500 files · 2\.8 GB/ }).click();
  await card.getByRole('button', { name: /Delete 1,?500 files \(2\.8 GB\)/ }).click();
  const dlg = page.getByRole('alertdialog');
  await expect(dlg).toContainText(/Delete 1,?500 files uploaded in or before 2019\?/);
  await expect(dlg).toContainText('That frees none of their 2.8 GB until');
  await expect(dlg).toContainText('2 of them are favorites.');
  await expect(dlg).toContainText('have no upload date and are never included');
  const go = dlg.getByRole('button', { name: 'Delete', exact: true });
  await expect(go).toBeDisabled();
  await dlg.getByRole('textbox').fill('delete');
  await go.click();
  await expect.poll(() => posts[0]).toEqual({ year: 2019, forever: false });
  // In the trash: what's left to free, and how.
  await expect(card).toContainText(/2019 or earlier: 1,?500 files in the trash\. Their 2\.8 GB is freed only once/);
  await card.getByRole('button', { name: 'Delete forever' }).click();
  await expect(dlg).toContainText('This frees 2.8 GB of disk space');
  await dlg.getByRole('textbox').fill('delete');
  await dlg.getByRole('button', { name: 'Delete forever' }).click();
  await expect.poll(() => posts[1]).toEqual({ year: 2019 });
  await expect(card).not.toContainText('in the trash');
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('settings: notifications card - other devices, kinds, service worker', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-webkit', 'one run is enough: devices and settings are on the server');
  const sw = await page.request.get('/sw.js');
  expect(sw.ok()).toBeTruthy();
  expect(sw.headers()['content-type']).toContain('javascript');
  await page.goto('/settings/notifications');
  // A device added elsewhere (a made-up but valid subscription).
  const added = await page.evaluate(async () => {
    const key = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const raw = new Uint8Array(await crypto.subtle.exportKey('raw', key.publicKey));
    const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const r = await fetch('/api/push/subscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subscription: { endpoint: 'https://push.example.invalid/abc', expirationTime: null, keys: { p256dh: b64(raw), auth: b64(crypto.getRandomValues(new Uint8Array(16))) } },
        label: 'Test phone',
      }),
    });
    return r.status;
  });
  expect(added).toBe(200);
  await page.reload();
  const card = page.locator('section.card', { has: page.getByRole('heading', { name: 'Notifications' }) });
  await expect(card.getByText('Test phone')).toBeVisible();
  // The kinds are shared settings.
  await card.getByLabel('Downloads that finish').uncheck();
  await expect.poll(async () => (await page.evaluate(async () => (await fetch('/api/settings')).json())).notifyDone).toBe(false);
  await card.getByLabel('Downloads that finish').check();
  await expect(card.getByLabel('Blacklisted tags in the library')).toBeChecked(); // on unless turned off
  await card.getByLabel('Blacklisted tags in the library').uncheck();
  await expect.poll(async () => (await page.evaluate(async () => (await fetch('/api/settings')).json())).notifyBlacklisted).toBe(false);
  await card.getByLabel('Blacklisted tags in the library').check();
  // Removing the other device.
  await card.getByRole('button', { name: 'Stop notifying Test phone' }).click();
  await expect(card.getByText('Test phone')).toHaveCount(0);
  const info = await page.evaluate(async () => (await fetch('/api/push')).json());
  expect(info.devices.length).toBe(0);
  expect(info.key.length).toBeGreaterThan(80);
});

test('downloads: max files stays empty (every post) when subscribing', async ({ page }) => {
  await page.goto('/downloads');
  const max = page.getByLabel(/^Max posts/);
  await expect(max).toHaveValue('');
  await page.getByRole('button', { name: 'Repeat' }).click();
  await page.getByRole('option', { name: 'Every hour' }).click();
  await expect(page.getByLabel('Max posts on the first check')).toHaveValue('');
  await expect(page.getByText(/The first check gets every post/)).toBeVisible();
  await page.getByRole('button', { name: 'Repeat' }).click();
  await page.getByRole('option', { name: 'Once' }).click();
  await expect(page.getByLabel('Max posts')).toHaveValue('');
});

const addDownload = (page: import('@playwright/test').Page, site: string, query: string) =>
  page.evaluate(
    ([site, query]) =>
      fetch('/api/downloads', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ site, query, max_posts: 0 }) }).then((r) => r.json()),
    [site, query],
  );
const removeDownload = (page: import('@playwright/test').Page, id: number) =>
  page.evaluate((id) => fetch(`/api/downloads/${id}/remove`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }), id);

test('downloads: changes made elsewhere show up live', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-webkit', 'one run is enough: the queue is on the server');
  await page.goto('/downloads');
  await page.waitForTimeout(1000); // the live stream is open
  // Added behind the page's back (as from another device): no polling for 20 s, so only the stream can show it.
  const d = await addDownload(page, 'test-slow', 'live_demo'); // (a slow site: it stays in the queue, the tab shown)
  await expect(page.locator('.stack .item', { hasText: 'live_demo' })).toBeVisible({ timeout: 1500 });
  await removeDownload(page, d.id);
  await expect(page.locator('.stack .item', { hasText: 'live_demo' })).toHaveCount(0, { timeout: 1500 });
});

test('downloads: a running search without an estimate has a moving striped bar; the speed shows, no per-file bar', async ({ page }) => {
  test.skip(test.info().project.name !== 'iphone', 'one run is enough: the test site keeps one search running at a time');
  await page.goto('/downloads');
  const d = await addDownload(page, 'test-hang', 'progress_demo'); // a site of its own: nothing else waits in its queue
  await page.reload(); // (shown live too - another test - but this one is about the bar)
  const row = page.locator('.stack .item', { hasText: 'progress_demo' });
  await expect(row.locator('.qnow .state')).toHaveText('Downloading'); // (no estimate, no speed yet: the state instead)
  // The test site never answers: no total, no file limit - a striped bar, not an empty one.
  await expect(row.getByRole('progressbar', { name: 'Downloading (no estimate)' })).toBeVisible();
  await expect(row.locator('.bar.striped')).toHaveCSS('animation-name', /stripes/);
  // Files in flight (a made-up stream, every 300 ms, 2 MB more each time, and the server's speed - its 10 s average):
  // only the speed shows, the server's.
  let read = 0;
  await page.route('**/api/events', (route) => {
    read += 2_000_000;
    const data = JSON.stringify([{ search: d.id, post: 9123456, read, total: 48_000_000 }]);
    route.fulfill({ status: 200, headers: { 'Content-Type': 'text/event-stream' }, body: `retry: 300

event: progress
data: ${data}

event: speed
data: {"${d.id}": 15200000}

` });
  });
  await page.reload();
  await expect(row.locator('.qnow')).toHaveText(/^\s*14 MB\/s\s*$/);
  await expect(row.locator('.now, .fbar')).toHaveCount(0);
  // Its site's other downloads have all the connections: it says so where the speed was.
  await page.unroute('**/api/events');
  await page.route('**/api/events', (route) =>
    route.fulfill({ status: 200, headers: { 'Content-Type': 'text/event-stream' }, body: `retry: 300\n\nevent: waiting\ndata: [${d.id}]\n\n` }));
  await page.reload();
  await expect(row.locator('.qnow')).toHaveText(/^\s*Waiting its turn\s*$/);
  await removeDownload(page, d.id);
});

test("library: resting the mouse on a tile zooms the tile itself into a larger card in the file's shape (a video plays, a picture shows bigger); moving the mouse shrinks it back", async ({ page }) => {
  test.skip(isPhone(page), 'mouse only');
  await page.goto('/');
  const tile = page.locator('.tile[aria-label$="1280×720"]').first(); // the landscape video
  await expect(tile).toBeVisible();
  const tb = (await tile.boundingBox())!; // (before: zoomed, it is the card)
  // When the card and its video appear (the video waits until the card has grown: no stutter).
  await page.evaluate(() => {
    const w = window as any;
    new MutationObserver(() => {
      if (!w.__cardAt && document.querySelector('.tile.zoomed')) w.__cardAt = performance.now();
      if (!w.__videoAt && document.querySelector('.tile.zoomed video')) w.__videoAt = performance.now();
    }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
  });
  await tile.hover();
  const card = page.locator('.tile.zoomed');
  await page.waitForTimeout(300); // (it grows from its place)
  await expect(card).toHaveCount(1);
  expect(await card.getAttribute('data-i')).toBe(await tile.getAttribute('data-i')); // the tile itself, no copy
  await expect(card.locator('.zoom-media')).toHaveClass(/\bready\b/); // playing
  const video = card.locator('video');
  expect(await video.evaluate((v: HTMLVideoElement) => v.muted)).toBe(true);
  const [cardAt, videoAt] = await page.evaluate(() => [(window as any).__cardAt, (window as any).__videoAt]);
  expect(videoAt - cardAt).toBeGreaterThan(300); // the grow takes 340 ms
  // Larger than the tile, in the video's shape (16:9), inside the grid.
  const cb = (await card.boundingBox())!;
  expect(cb.width).toBeGreaterThan(tb.width * 1.2);
  expect(cb.width / cb.height).toBeCloseTo(16 / 9, 1);
  // A move on the card keeps it (it opens at once and stays while the mouse is on it)...
  await page.mouse.move(tb.x + tb.width / 2 + 12, tb.y + tb.height / 2 + 6);
  await page.waitForTimeout(200);
  await expect(card).toHaveCount(1);
  await expect(page.locator('.tile.shrinking')).toHaveCount(0);
  // ...off the grid, it shrinks back to its place; back on the tile, it opens again (no wait).
  // (its shrinking lasts 220 ms - a check under load can come after it: noted as it happens)
  await page.evaluate(() => {
    const w = window as any;
    w.__shrank = false;
    new MutationObserver(() => {
      if (document.querySelector('.tile.shrinking')) w.__shrank = true;
    }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['class'] });
  });
  await page.mouse.move(2, 2);
  await expect.poll(() => page.evaluate(() => (window as any).__shrank)).toBe(true);
  await expect(card).toHaveCount(0);
  await page.mouse.move(tb.x + tb.width / 2, tb.y + tb.height / 2);
  await expect(card).toHaveCount(1);
  // A picture: a card too (the tall one in its shape).
  await page.goto('/?q=system:type%3Dimage');
  const tall = page.locator('.tile[aria-label="png 400×3000"]').first();
  await tall.hover();
  await expect(card).toHaveCount(1);
  await expect(card.locator('img.zoom-media')).toHaveCount(1);
  await expect(card.locator('.zoom-media')).toHaveClass(/\bready\b/);
  const pb = (await card.boundingBox())!;
  expect(pb.height / pb.width).toBeGreaterThan(4); // 400 x 3000, fitted
  // "Play videos on hover" off in Settings (this device's copy; the setting is shared): pictures' cards still open.
  await page.evaluate(() => localStorage.setItem('vitrine.hoverPreview', 'false'));
  await page.route('**/api/settings', async (route) => {
    const r = await route.fetch();
    route.fulfill({ response: r, json: { ...(await r.json()), hoverPreview: false } });
  });
  await page.reload();
  await tall.hover();
  await expect(card).toHaveCount(1);
  await expect(card.locator('img.zoom-media')).toHaveClass(/\bready\b/);
});

test('details: a very long tag wraps inside the panel', async ({ page }, info) => {
  const long = 'tsuihou_sareta_tensei_juukishi_wa_game_chishiki_de_musou_suru';
  await page.goto('/');
  const id: number = await page.evaluate(async (long) => {
    const id = (await (await fetch('/api/search?q=&limit=1')).json()).ids[0];
    await fetch('/api/tags', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: [id], add: [long], remove: [] }) });
    return id;
  }, long);
  const panel = page.locator('.viewer aside.panel');
  await page.locator('.tile').first().click();
  if (!(await panel.isVisible())) await page.getByRole('button', { name: 'Details' }).click();
  const pill = panel.locator('li', { hasText: long });
  await expect(pill).toBeVisible();
  await page.waitForTimeout(400); // the panel has slid in (wide screens)
  const [p, b] = [await pill.boundingBox(), await panel.boundingBox()];
  expect(p!.x + p!.width).toBeLessThanOrEqual(b!.x + b!.width + 0.5);
  expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await panel.getByRole('button', { name: 'Edit tags' }).click(); // the × shows while editing
  await pill.scrollIntoViewIfNeeded(); // (phones: the sheet may hold the tags below what shows)
  await expect(pill.getByRole('button', { name: 'Remove ' + long })).toBeInViewport();
  expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await panel.getByRole('button', { name: 'Save tags' }).click(); // nothing changed: just done
  await page.waitForTimeout(400); // the panel slides in
  if (process.env.SHOT) await panel.screenshot({ path: `${process.env.SHOT}/longtag-${info.project.name}.png` });
  await page.evaluate(async ([id, long]) => {
    await fetch('/api/tags', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: [id], add: [], remove: [long] }) });
  }, [id, long] as const);
});

test('grid: a new search shows none of the last one\'s pictures while its own come (or fail)', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible();
  const shown = page.locator('.tile .fit > img.in');
  await expect.poll(() => shown.count()).toBeGreaterThan(3);
  // Every thumbnail fails from now on (a site's pictures in a bad moment): the new search's tiles stay empty - not
  // the last search's pictures (Chrome kept them on the reused <img> until the new one came).
  await page.route('**/thumbs/**', (r) => r.fulfill({ status: 502, body: '' }));
  await page.getByRole('combobox', { name: 'Search' }).fill('system:type=video');
  await page.keyboard.press('Enter');
  await expect(page.getByText(/^\d+ files?\b/)).not.toHaveText(/^26 files/);
  // (a file in both searches keeps its own picture, loaded: fine - a shown picture that didn't load is the last one's)
  await page.waitForTimeout(600);
  expect(await shown.evaluateAll((els) => els.filter((el) => !(el as HTMLImageElement).naturalWidth).length)).toBe(0);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('search: the Animated and New filters (no form: added at once)', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible();
  const menu = page.getByRole('dialog', { name: /filter/i });
  const open = () => page.getByRole('button', { name: 'Filters', exact: true }).click();
  const chips = page.locator('.bar .chip');
  // Animated: what moves - the files with a length (videos, animated GIFs).
  const moving = await page.evaluate(() => fetch('/api/search?q=system:duration>0&limit=0').then((r) => r.json()));
  expect(moving.total).toBeGreaterThan(0);
  await open();
  await menu.getByRole('button', { name: /^Animated/ }).click();
  await expect(chips).toHaveText(['animated']);
  await expect(page.getByText(new RegExp(`^${moving.total} files?\\b`))).toBeVisible();
  // New: the files marked NEW (none here: the library was never marked as seen).
  await page.getByRole('button', { name: 'Clear search' }).click();
  await open();
  await menu.getByRole('button', { name: /^New/ }).click();
  await expect(chips).toHaveText(['NEW']);
  const fresh = await page.evaluate(() => fetch('/api/search?q=system:new&limit=0').then((r) => r.json()));
  expect(fresh.query).toBe('system:new');
});

test('search: the filter menu adds filters as readable chips, and a tapped filter chip opens its form', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible();
  const menu = page.getByRole('dialog', { name: /filter/i });
  const open = () => page.getByRole('button', { name: 'Filters', exact: true }).click();
  const chips = page.locator('.bar .chip');

  // Has audio: no form, added at once.
  await open();
  await menu.getByRole('button', { name: /^Has audio/ }).click();
  await expect(chips).toHaveText(['has audio']);
  await expect(page.getByText(/^1 file\b/)).toBeVisible(); // only the landscape clip has sound

  // Videos longer than 10 seconds.
  await page.getByRole('button', { name: 'Clear search' }).click();
  await open();
  await menu.getByRole('button', { name: /^Length/ }).click();
  await menu.getByLabel('Value').fill('10');
  await expect(menu.locator('.chip-preview')).toHaveText('longer than 10 seconds');
  await menu.getByRole('button', { name: 'Add filter' }).click();
  await expect(chips).toHaveText(['longer than 10 seconds']);
  await expect(page.getByText(/^1 file\b/)).toBeVisible();

  // Imported in the last 5 days, then edited to 2 hours by tapping the chip.
  await open();
  await menu.getByRole('button', { name: /^Imported/ }).click();
  await menu.getByLabel('How many').fill('5');
  await menu.getByLabel('How many').press('Enter');
  await expect(chips.nth(1)).toHaveText('imported in the last 5 days');
  await chips.nth(1).locator('.chip-main').click();
  await expect(menu).toBeVisible();
  await expect(menu.getByLabel('How many')).toHaveValue('5');
  await menu.getByLabel('How many').fill('2');
  await menu.getByRole('button', { name: 'Unit' }).click();
  await page.getByRole('option', { name: 'hours' }).click();
  await menu.getByRole('button', { name: 'Update' }).click();
  await expect(chips).toHaveText(['longer than 10 seconds', 'imported in the last 2 hours']);
  expect(page.url()).toContain(encodeURIComponent('system:imported<2h'));

  // Type: videos, and not videos.
  await page.getByRole('button', { name: 'Clear search' }).click();
  await open();
  await menu.getByRole('button', { name: /^Type/ }).click();
  await menu.getByRole('button', { name: 'Videos' }).click();
  await menu.getByRole('button', { name: 'Add filter' }).click();
  await expect(chips).toHaveText(['videos']);
  await expect(page.getByText(/^2 files/)).toBeVisible();
  await chips.first().locator('.chip-main').click();
  await menu.getByRole('tab', { name: 'Is not' }).click();
  await menu.getByRole('button', { name: 'Update' }).click();
  await expect(chips).toHaveText(['not videos']);
  await expect(page.getByText(/^24 files/)).toBeVisible();

  // Esc closes the menu.
  await open();
  await expect(menu).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
});

test('filter menu: a dropdown in a form opens fully over the page', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Filters', exact: true }).click();
  const menu = page.getByRole('dialog', { name: /filter/i });
  await menu.getByRole('button', { name: /^Imported/ }).click();
  for (const [dd, last] of [['Unit', 'years'], ['When', 'On a date']]) {
    await menu.getByRole('button', { name: dd }).click();
    await expect(page.getByRole('option', { name: last })).toBeInViewport({ ratio: 1 });
    await expect(menu.getByRole('heading', { name: 'Imported' })).toBeInViewport(); // the panel didn't scroll away
    expect(await menu.evaluate((el) => el.scrollTop)).toBe(0);
    await page.getByRole('option', { name: last }).click();
  }
  await expect(menu.getByLabel('Date')).toBeVisible(); // "On a date" picked
});

test('sort: the order opens a Sort by page, an order with two ways opens its own page (back arrows); Reset; a tap outside closes', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible();
  await page.getByRole('button', { name: 'Filters', exact: true }).click();
  const pick = page.getByRole('button', { name: /^Sort by/ });
  await expect(pick).toContainText('Uploaded');
  await expect(pick).toContainText('Newest first');
  await expect(page.getByRole('button', { name: 'Reset to default' })).toHaveCount(0);
  // Sort by -> Imported -> Oldest first: applied, back on the menu (still open).
  await pick.click();
  const sortPage = page.getByRole('dialog', { name: 'Sort' });
  await expect(sortPage.getByRole('heading', { name: 'Sort by' })).toBeVisible();
  await sortPage.getByRole('button', { name: /^Imported/ }).click();
  await expect(sortPage.getByRole('heading', { name: 'Imported' })).toBeVisible();
  await sortPage.getByRole('button', { name: /^Oldest first/ }).click();
  await expect.poll(() => new URL(page.url()).searchParams.get('sort')).toBe('imported_asc');
  await expect(pick).toContainText('Oldest first');
  // The back arrows: from a direction page to the orders, then to the menu (nothing changes).
  await pick.click();
  await sortPage.getByRole('button', { name: /^Uploaded/ }).click();
  await sortPage.getByRole('button', { name: 'Back to the orders' }).click();
  await expect(sortPage.getByRole('heading', { name: 'Sort by' })).toBeVisible();
  await sortPage.getByRole('button', { name: 'Back to sort and filters' }).click();
  await expect(pick).toContainText('Oldest first');
  expect(new URL(page.url()).searchParams.get('sort')).toBe('imported_asc');
  // Reset goes back to the default order.
  await page.getByRole('button', { name: 'Reset to default' }).click();
  await expect.poll(() => new URL(page.url()).searchParams.get('sort')).toBeNull();
  await expect(page.getByRole('button', { name: 'Reset to default' })).toHaveCount(0);
  await page.mouse.click(20, 600); // outside the menu and the search bar
  await expect(pick).toHaveCount(0);
});

test('settings: install a site from the plugin list, update one, install from a file - no restart', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-webkit', 'one run is enough: plugins are on the server');
  await page.goto('/settings/sites');
  const card = page.locator('section.card', { has: page.getByRole('heading', { name: 'Sites', exact: true }) });

  // Update: test-down has 1.1.0 in the list.
  const down = card.locator('article', { has: page.getByRole('heading', { name: 'test-down.invalid' }) });
  await expect(down.getByText('Version 1.1.0 is available')).toBeVisible();
  await page.getByRole('button', { name: 'More for test-down.invalid' }).click();
  await expect(page.getByRole('menuitem', { name: 'Update to 1.1.0' })).toBeVisible(); // also in its menu
  await page.keyboard.press('Escape');
  await down.getByRole('button', { name: 'Update test-down.invalid' }).click();
  await expect(page.getByText('Updated test-down.invalid to 1.1.0')).toBeVisible();
  await expect(down.getByText('Version 1.1.0 is available')).toHaveCount(0);
  await expect(down.locator('.meta')).toContainText('v1.1.0');

  // Install from the list.
  await card.getByRole('button', { name: 'Add site' }).click();
  const panel = card.getByRole('region', { name: 'Add a site' });
  await expect(panel.getByText('test-extra.invalid')).toHaveCount(0); // an adult site: only when asked for
  await panel.getByRole('checkbox', { name: 'Adult (18+)' }).check();
  await expect(panel.getByText('test-extra.invalid')).toBeVisible();
  await expect(panel.getByText('test-down.invalid')).toHaveCount(0); // installed sites aren't offered again
  await expect(panel.getByText('adult', { exact: true })).toBeVisible();
  await panel.getByRole('button', { name: 'Install test-extra.invalid' }).click();
  await expect(page.getByText('Installed test-extra.invalid 1.0.0')).toBeVisible();
  await expect(card.locator('article').getByRole('heading', { name: 'test-extra.invalid' })).toBeVisible();
  // Usable at once: it's a site for new downloads.
  await page.goto('/downloads');
  await page.getByRole('button', { name: 'Site', exact: true }).click();
  await expect(page.getByRole('menuitemradio', { name: 'test-extra.invalid' })).toBeVisible();
  await page.keyboard.press('Escape');

  // Install from a file; a bad file is refused.
  await page.goto('/settings/sites');
  await card.getByRole('button', { name: 'Add site' }).click();
  await expect(panel.getByText('Every site in the plugin list is installed.')).toBeVisible();
  await panel.getByLabel('Plugin file').setInputFiles({ name: 'broken.yaml', mimeType: 'text/yaml', buffer: Buffer.from('id: broken\nengine: nope\n') });
  await expect(page.getByText(/not a valid plugin/)).toBeVisible();
  await panel.getByLabel('Plugin file').setInputFiles({
    name: 'test-file.yaml',
    mimeType: 'text/yaml',
    buffer: Buffer.from('id: test-file\nsite: test-file.invalid\nversion: 0.1.0\nengine: gelbooru-v02\nbase: https://127.0.0.1:1\npost_url: https://127.0.0.1:1/post/{id}\n'),
  });
  await expect(page.getByText('Installed test-file.invalid 0.1.0')).toBeVisible();
  await expect(card.getByRole('heading', { name: 'test-file.invalid' })).toBeVisible();

  // Remove: a confirmation that says what stays; then it's offered again in the list.
  const extra = card.locator('article', { has: page.getByRole('heading', { name: 'test-extra.invalid' }) });
  await rowMenu(page, 'test-extra.invalid', 'Remove site');
  const confirm = page.getByRole('alertdialog', { name: 'Remove test-extra.invalid?' });
  await expect(confirm).toContainText('files, tags and login stay');
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  await expect(confirm).toHaveCount(0);
  await rowMenu(page, 'test-extra.invalid', 'Remove site');
  await confirm.getByRole('button', { name: 'Remove', exact: true }).click();
  await expect(page.getByText('Removed test-extra.invalid')).toBeVisible();
  await expect(card.getByRole('heading', { name: 'test-extra.invalid' })).toHaveCount(0);
  await card.getByRole('button', { name: 'Add site' }).click();
  await panel.getByRole('checkbox', { name: 'Adult (18+)' }).check();
  await expect(panel.getByText('test-extra.invalid')).toBeVisible(); // back in Add site
  await card.getByRole('button', { name: 'Close' }).click();
  // Built-in sites can be removed too (asked first - see the site on/off test).
  await page.getByRole('button', { name: 'More for safebooru.org' }).click();
  await expect(page.getByRole('menuitem', { name: /^Remove site/ })).toHaveCount(1);
  await page.keyboard.press('Escape');
  await rowMenu(page, 'test-file.invalid', 'Remove site');
  await confirmIn(page, 'Remove');
  await expect(card.getByRole('heading', { name: 'test-file.invalid' })).toHaveCount(0);
});

test('removing a site with files of it asks whether to erase every trace - Keep them or Erase everything..., then a word to type, older backups only when ticked', async ({ page }) => {
  // (the traces and the removal answered here: the shared test library keeps its sites)
  let sent: Record<string, unknown> | null = null;
  await page.route('**/api/plugins/safebooru/traces', (r) =>
    r.fulfill({ json: { traces: { files: 3, bytes: 3 * 1024 * 1024, shared: 2, comics: 0, records: 1, unknown: 4, other: true }, any: true, backups: 2 } }),
  );
  await page.route('**/api/plugins/safebooru/remove', async (r) => {
    sent = r.request().postDataJSON();
    const { sites } = await (await page.request.get('/api/sites')).json();
    await r.fulfill({ json: { removed: { id: 'safebooru', site: 'safebooru.org', restored: false }, sites, wiping: !!sent?.wipe } });
  });
  await page.goto('/settings/sites');
  const remove = async () => {
    await rowMenu(page, 'safebooru.org', 'Remove site');
    await page.getByRole('alertdialog', { name: 'Remove safebooru.org?' }).getByRole('button', { name: 'Remove', exact: true }).click();
  };
  // The next question takes the answered one's place cleanly (2026-11-17): the page behind stays dimmed throughout, and
  // the next one comes once the answered one has gone - never both on screen at once. (Watched frame by frame from
  // before the first question.)
  await page.evaluate(() => {
    const w = window as unknown as { swap: { frames: number; bare: number; both: number; seen: boolean } };
    w.swap = { frames: 0, bare: 0, both: 0, seen: false };
    const look = () => {
      // (on screen: not faded out, and some of it in sight - a phone's sheet waits below the screen, at full opacity)
      const shown = [...document.querySelectorAll<HTMLElement>('[role=alertdialog]')].filter((d) => Number(getComputedStyle(d).opacity) > 0.1 && d.getBoundingClientRect().top < innerHeight - 24);
      const dimmed = document.querySelector('.backdrop');
      if (shown.length || dimmed) w.swap.seen = true;
      if (w.swap.seen) {
        w.swap.frames++;
        if (!dimmed) w.swap.bare++;
        if (shown.length > 1) w.swap.both++;
      }
      if (w.swap.frames < 120) requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  });
  await remove();
  // First the question (2026-10-28: the word to type came with no asking whether to erase at all).
  const ask = page.getByRole('alertdialog', { name: 'Also erase every trace of safebooru.org?' });
  await expect(ask).toBeVisible();
  await expect(ask).toContainText('3 files (3.0 MB) only it gave are deleted for good.');
  await expect(ask).toContainText('2 files another site gave too stay, without its tags and links.');
  await expect(ask).toContainText('4 older deletion records');
  await expect(ask.getByRole('textbox')).toHaveCount(0); // (nothing to type yet)
  const swap = await page.evaluate(() => (window as unknown as { swap: { frames: number; bare: number; both: number } }).swap);
  expect(swap.bare, 'frames with the page behind not dimmed').toBe(0);
  expect(swap.both, 'frames with both questions on screen').toBe(0);
  await expect(page.getByRole('alertdialog')).toHaveCount(1); // (the answered one gone)
  await ask.getByRole('button', { name: 'Erase everything…' }).click();
  // Then the word to type.
  const sure = page.getByRole('alertdialog', { name: 'Erase every trace of safebooru.org for good?' });
  await expect(sure).toContainText('Cancel removes only the site.');
  const go = sure.getByRole('button', { name: 'Erase everything', exact: true });
  await expect(go).toBeDisabled();
  await sure.getByLabel('Type "erase" to confirm').fill('erase');
  await sure.getByRole('checkbox', { name: /Also delete older backups/ }).check();
  await go.click();
  await expect(sure).toHaveCount(0);
  await expect(page.getByText('Removed safebooru.org - erasing its traces')).toBeVisible();
  expect(sent).toEqual({ wipe: true, backups: true });

  // Keep them: only the site goes.
  await remove();
  await ask.getByRole('button', { name: 'Keep them' }).click();
  await expect(page.getByText('Removed safebooru.org', { exact: true })).toBeVisible();
  expect(sent).toEqual({ wipe: false, backups: false });

  // Cancel at the word: only the site goes too (and the box starts unticked again).
  sent = null;
  await remove();
  await ask.getByRole('button', { name: 'Erase everything…' }).click();
  await expect(sure.getByRole('checkbox', { name: /Also delete older backups/ })).not.toBeChecked();
  await sure.getByRole('button', { name: 'Cancel' }).click();
  await expect.poll(() => sent).toEqual({ wipe: false, backups: false });
});

// 2026-11-17: after a site and all its files were deleted, they were still there on returning to the media page until a
// reload - a wipe runs in the background; its notice says when it's done, and the library searches again.
test('library: files deleted in the background (a removed site wiped) leave the grid when the server says they are gone', async ({ page }) => {
  let armed = false;
  const { boot } = await (await page.request.get('/api/notices')).json();
  await page.route('**/api/events', (r) =>
    r.fulfill({
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: armed
        ? `retry: 300\n\nevent: notice\ndata: ${JSON.stringify({ boot, notices: [{ id: 990001, at: Date.now(), kind: 'app', text: 'Erased 3 files', tone: 'removed', category: 'deleted' }] })}\n\n`
        : 'retry: 300\n\n',
    }),
  );
  let searches = 0;
  page.on('request', (r) => {
    if (new URL(r.url()).pathname === '/api/search') searches++;
  });
  await page.goto('/');
  await expect(page.locator('.tile').first()).toBeVisible();
  await page.waitForTimeout(500);
  const before = searches;
  armed = true;
  await expect.poll(() => searches, { timeout: 5000 }).toBeGreaterThan(before);
});

// 2026-11-17: with a lot of files in the trash, the Empty trash popup took ages to show - it waited for the trash's
// totals (the whole library's figures) first.
test('trash: Empty trash asks at once, with the totals the page has (read again meanwhile)', async ({ page }) => {
  let slow = false;
  await page.route('**/api/trash', async (r) => {
    if (slow) await new Promise((done) => setTimeout(done, 4000));
    await r.fulfill({ json: { files: 12, bytes: 12 * 1024 * 1024, comics: 0, comic_bytes: 0, days: 0 } });
  });
  await page.goto('/trash');
  const empty = page.getByRole('button', { name: 'Empty trash' });
  await expect(empty).toBeVisible();
  await page.waitForTimeout(300); // (the totals have come)
  slow = true;
  const at = Date.now();
  await empty.click();
  await expect(page.getByRole('alertdialog')).toBeVisible({ timeout: 2000 });
  expect(Date.now() - at).toBeLessThan(2000);
  await expect(page.getByRole('alertdialog')).toContainText('12');
  await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }).click();
});

test('settings: a plugin update shows what the newer versions changed; Version history lists them all, the installed one marked', async ({ page }) => {
  const changelog = [
    { version: '1.2.0', date: '2026-10-28', changes: ['Downloads up to 6 files at once.'] },
    { version: '1.1.0', date: '2026-10-20', changes: ['An optional account.', 'Pages read at one a second.'] },
    { version: '1.0.0', changes: ['First version.'] },
  ];
  let have = '1.0.0';
  await page.route('**/api/plugins*', async (r) => {
    const u = new URL(r.request().url());
    if (u.pathname !== '/api/plugins') return r.fallback();
    const { sites } = await (await page.request.get('/api/sites')).json();
    have = sites.find((x: { id: string }) => x.id === 'safebooru')?.version || '1.0.0';
    await r.fulfill({ json: { plugins: [{ id: 'safebooru', name: 'Safebooru', site: 'safebooru.org', version: '1.2.0', installed: true, installed_version: have, update: true, kind: 'booru', changelog }] } });
  });
  await page.goto('/settings/sites');
  const card = page.locator('article.site', { has: page.getByRole('heading', { name: 'safebooru.org' }) });
  const news = card.getByLabel("What's new");
  await expect(news).toContainText('Downloads up to 6 files at once.');
  await expect(news).toContainText('An optional account.');
  await expect(news).not.toContainText('First version.'); // (the installed one's: not new)
  await rowMenu(page, 'safebooru.org', 'Version history');
  const history = card.getByRole('region', { name: 'Version history' });
  await expect(history).toContainText('First version.');
  await expect(history.locator('.ver', { hasText: 'v' + have })).toContainText('Installed');
  await expect(history).toContainText(/28 Oct|Oct 28/); // (a version's date: the check for one had lost its backslashes - never shown)
  await history.getByRole('button', { name: 'Close' }).click();
  await expect(history).toHaveCount(0);
});

test('downloads: how long a download has worked - on its opened card, counting on while it runs; a finished one in History', async ({ page }) => {
  await page.route('**/api/downloads', async (r) => {
    const res = await r.fetch();
    const body = await res.json();
    const base = { site: 'safebooru', max_posts: 500, site_total: 900, handled: 40, downloaded: 30, already: 2, deleted: 0, skipped: 0, blacklisted: 8, failed: 0, position: 1, created_at: Date.now() };
    body.searches = [
      ...body.searches,
      { ...base, id: 99101, query: 'timed_run', state: 'running', run_ms: 50_000, run_now: 58_000 },
      { ...base, id: 99102, query: 'timed_done', state: 'done', handled: 500, run_ms: 3_725_000, finished_at: Date.now() },
    ];
    await r.fulfill({ response: res, json: body });
  });
  await page.goto('/downloads');
  await page.getByRole('tab', { name: /Queue/ }).click();
  const head = page.getByRole('button', { name: 'Details for the download timed_run', exact: true });
  await head.click();
  const ran = page.locator('.item', { has: head }).locator('.qfacts .ran');
  await expect(ran).toHaveText('58 s');
  await expect(ran).toHaveText('1 min', { timeout: 5000 }); // (counting on between answers)
  if (process.env.SHOTS) await page.locator('.item', { has: head }).screenshot({ path: process.env.SHOTS + '/runtime-' + test.info().project.name + '.png' });
  await page.getByRole('tab', { name: /History/ }).click();
  const done = page.locator('.item', { hasText: 'timed_done' });
  await expect(done.locator('.qsum')).toHaveText(/1 h 2 min/); // (in its card's summary: how long it took)
  if (process.env.SHOTS) await done.screenshot({ path: process.env.SHOTS + '/runtime-done-' + test.info().project.name + '.png' });
});

// 2026-11-12: a download tapped in the menu - its tab, scrolled to, highlighted; a queue item's or a subscription's
// search tapped - the library with it, newest imported first.
test('downloads: the menu opens a download on its tab, highlighted; a search tapped is the library with it, newest imported first', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-webkit', 'one run is enough: the subscription is on the server');
  const base = { site: 'safebooru', max_posts: 500, site_total: 900, handled: 40, downloaded: 30, already: 2, deleted: 0, skipped: 0, blacklisted: 8, failed: 0, created_at: Date.now() };
  const mine = [
    ...Array.from({ length: 12 }, (_, k) => ({ ...base, id: 99300 + k, query: `filler_${k}`, state: 'queued', position: k + 1 })),
    { ...base, id: 99399, query: 'blue_sky', state: 'queued', position: 50 },
  ];
  await page.route('**/api/downloads', async (r) => {
    const res = await r.fetch();
    const body = await res.json();
    body.searches = [...body.searches, ...mine];
    await r.fulfill({ response: res, json: body });
  });
  await page.route('**/api/downloads?active=1', (r) => r.fulfill({ json: { searches: mine, sites_paused: {} } }));
  await page.goto('/settings');
  await page.evaluate(() => localStorage.setItem('vitrine.downloadsTab', 'history')); // (another tab looked at last)
  await page.locator('header.topbar').getByRole('button', { name: /^Downloads/ }).click();
  const menu = page.getByRole('dialog', { name: 'Downloads' });
  await menu.getByRole('button', { name: /^Show all/ }).click();
  await menu.locator('button.item', { hasText: 'blue_sky' }).click();
  await expect(page).toHaveURL(/\/downloads$/);
  await expect(page.getByRole('tab', { name: /Queue/ })).toHaveAttribute('aria-selected', 'true');
  const row = page.locator('[data-dl="99399"]');
  await expect(row).toHaveClass(/flash/);
  await expect(row).toBeInViewport();

  // Its search: the library itself with it, newest imported first.
  await row.locator('button.qlink', { hasText: 'blue_sky' }).click();
  await expect(page).toHaveURL(/\/\?q=blue_sky&sort=imported$|\/\?q=blue_sky$/);
  await expect(page.locator('.bar .chip')).toHaveText([/blue_sky/]);
  expect(await shownSort(page)).toBe('Newest imported');

  // A subscription's search: the same.
  const sub = await page.evaluate(() =>
    fetch('/api/subscriptions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ site: 'test-down', query: 'red', interval: 86400, initial_max: 0 }),
    }).then((r) => r.json()),
  );
  await page.evaluate((id) => {
    localStorage.setItem('vitrine.downloadsTab', 'subs');
    return id;
  }, sub.id);
  await page.goto('/downloads');
  await page.getByRole('tab', { name: /Subscriptions/ }).click();
  const subRow = page.locator(`li[data-sub="${sub.id}"]`);
  if (!(await subRow.isVisible())) await page.getByRole('button', { name: /^Unfold test-down/ }).first().click();
  await subRow.locator('.qlink').click();
  await expect(page.locator('.bar .chip')).toHaveText([/red/]);
  await page.evaluate((id) => fetch(`/api/subscriptions/${id}/remove`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }), sub.id);
});

test('downloads: on phones the summary is one row - too many for the width, it scrolls sideways with a soft edge', async ({ page }) => {
  test.skip(test.info().project.name !== 'iphone', 'phones');
  await page.setViewportSize({ width: 320, height: 640 });
  await page.route('**/api/downloads', async (r) => {
    const res = await r.fetch();
    const body = await res.json();
    body.refresh = [{ site: 'safebooru', posts: 120, due: 37, paused: false }];
    const base = { site: 'safebooru', max_posts: 0, site_total: 900, handled: 40, downloaded: 30, already: 2, deleted: 0, skipped: 0, blacklisted: 8, failed: 0, position: 1, created_at: Date.now() };
    body.searches = [{ ...base, id: 99001, query: 'sum_a', state: 'running' }, { ...base, id: 99002, query: 'sum_b', state: 'queued', handled: 0 }, { ...base, id: 99003, query: 'sum_c', state: 'queued', handled: 0 }];
    await r.fulfill({ response: res, json: body });
  });
  await page.route('**/api/failed*', (r) => r.fulfill({ json: { posts: [{ site: 'safebooru', post: 1, query: 'sum_a', error: 'x', url: 'https://safebooru.org/1', at: Date.now(), reason: 'other' }], reasons: { other: 1 } } }));
  await page.goto('/downloads');
  const sum = page.locator('.summary');
  await expect(sum.locator('.sum-item')).toHaveCount(4);
  const tops = await sum.locator('.sum-item').evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().top)));
  expect(new Set(tops).size).toBe(1); // one row
  expect(await sum.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true); // ...wider than the screen: it scrolls
  await expect(sum).toHaveClass(/fade-r/);
  await sum.evaluate((el) => (el.scrollLeft = el.scrollWidth));
  await expect(sum).toHaveClass(/fade-l/);
  await expect(sum).not.toHaveClass(/fade-r/);
});

test("what's new after an update: the new version's changes once per server, Don't show again, the switch in Settings > Updates; a sheet on phones", async ({ page }) => {
  const latest = readFileSync(new URL('../../CHANGELOG.md', import.meta.url), 'utf8').match(/^## (\d+\.\d+\.\d+(?:-hotfix)?)/m)![1];
  const set = (values: Record<string, unknown>) =>
    page.evaluate(async (v) => (await fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(v) })).status, values);
  const server = () => page.evaluate(async () => (await fetch('/api/settings')).json());
  try {
    // Updated from 1.0.0: the changes since then, each version under its heading (the title names none).
    expect(await set({ whatsNew: true, whatsNewSeen: '1.0.0' })).toBe(200);
    await page.goto('/');
    const box = page.getByRole('dialog', { name: /^What's new in Vitrine/ });
    await expect(box).toHaveAccessibleName("What's new in Vitrine");
    await expect(box.getByRole('heading', { name: `${latest} - ` }).first()).toBeVisible();
    expect(await box.getByRole('heading', { level: 2 }).count()).toBeGreaterThan(2); // (the title and two versions or more)
    await expect(box.locator('li').first()).toBeVisible();
    if (test.info().project.name === 'iphone') await expect(box).toHaveAttribute('data-sheet', '');
    // Scrolled to the end: room under the last line before the bottom bar's border (it touched it - 2026-11-10).
    const room = await box.evaluate((d) => {
      const body = d.querySelector('.body')!;
      body.scrollTop = body.scrollHeight;
      const items = body.querySelectorAll('li');
      return d.querySelector('footer')!.getBoundingClientRect().top - items[items.length - 1].getBoundingClientRect().bottom;
    });
    expect(room).toBeGreaterThanOrEqual(12);
    await box.getByRole('checkbox', { name: "Don't show again" }).check();
    await box.getByRole('button', { name: 'Got it' }).click();
    await expect(box).toHaveCount(0);
    await expect.poll(async () => { const s = await server(); return [s.whatsNew, s.whatsNewSeen]; }).toEqual([false, latest]);
    // Seen: not again (on any device - the setting is the server's).
    await page.reload();
    await expect(page.locator('.tile').first()).toBeVisible();
    await expect(box).toHaveCount(0);
    // The switch in Settings > Updates.
    await page.goto('/settings/updates');
    const sw = page.getByRole('checkbox', { name: /Show what's new after an update/ });
    await expect(sw).not.toBeChecked();
    await sw.check();
    await expect.poll(async () => (await server()).whatsNew).toBe(true);
    // Never shown on this server before: this version's changes; Escape closes it.
    expect(await set({ whatsNewSeen: '' })).toBe(200);
    await page.goto('/');
    await expect(box).toHaveAccessibleName(`What's new in Vitrine ${latest}`); // (one version: named)
    await page.keyboard.press('Escape');
    await expect(box).toHaveCount(0);
    await expect.poll(async () => (await server()).whatsNewSeen).toBe(latest);
  } finally {
    await set({ whatsNew: false }); // (whatever happened: no window over the next tests on this server)
  }
});

test('after an update the app starts once, on the new version: the server\'s page comes first when it answers at once (the saved one only without it)', async ({ page, context }) => {
  test.skip(test.info().project.name !== 'desktop-chromium', 'service workers are tested in Chromium');
  await context.addInitScript(() => localStorage.setItem('vitrine.sw', 'on'));
  await page.goto('/');
  await page.waitForFunction(() => !!navigator.serviceWorker?.controller, null, { timeout: 15000 });
  const own = await page.evaluate(() => document.querySelector('script[type="module"][src]')!.getAttribute('src'));
  // The device keeps an older version's page (its script gone from the server now).
  await page.evaluate(async () => {
    const cache = await caches.open('vitrine-shell-v3');
    const text = await (await cache.match('/'))!.text();
    await cache.put('/', new Response(text.replace(/\/assets\/index-[^"]+\.js/, '/assets/index-older.js'), { headers: { 'Content-Type': 'text/html' } }));
  });
  let loads = 0;
  page.on('load', () => loads++);
  await page.reload();
  await expect(page.locator('.tile img.in').first()).toBeVisible();
  expect(await page.evaluate(() => document.querySelector('script[type="module"][src]')!.getAttribute('src'))).toBe(own);
  await page.waitForTimeout(4500); // (an "updated" reload would come within 4 s of the start)
  expect(loads).toBe(1);
  await page.evaluate(async () => {
    for (const r of await navigator.serviceWorker.getRegistrations()) await r.unregister();
  });
});

test('a notification that started the app on an iPhone: the app goes to its page (the service worker\'s note, used once)', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-chromium', 'once is enough');
  await page.goto('/');
  await expect(page.locator('.tile img.in').first()).toBeVisible();
  const note = (at: number) =>
    page.evaluate(async (at) => {
      await (await caches.open('vitrine-shell-v3')).put('/open-next', new Response(JSON.stringify({ path: '/downloads', at })));
    }, at);
  await note(Date.now());
  await page.reload();
  await expect(page).toHaveURL(/\/downloads$/);
  expect(await page.evaluate(async () => !!(await (await caches.open('vitrine-shell-v3')).match('/open-next')))).toBe(false);
  // An old note (a start long after the tap) is dropped.
  await page.goto('/');
  await note(Date.now() - 60_000);
  await page.reload();
  await page.waitForTimeout(500);
  await expect(page).toHaveURL(/\/$/);
});

test('anonymous sign-in: Chrome can install after login and the saved manifest stays private', async ({ page, context, request }) => {
  test.skip(test.info().project.name !== 'desktop-chromium', 'Chrome manifest loader and service worker');
  const update = (anonymousLogin: boolean) => page.request.post('/api/settings', { data: { anonymousLogin } });
  const files = ['/manifest.webmanifest', '/icon-192.png?v=4', '/icon-512.png?v=4', '/sw.js'];
  try {
    expect((await update(true)).ok()).toBe(true);
    // The request fixture has no browser cookies.
    for (const file of files) expect((await request.get(file)).status()).toBe(404);
    await context.addInitScript(() => localStorage.setItem('vitrine.sw', 'on'));
    await page.goto('/settings/account');
    const chrome = await context.newCDPSession(page);
    const manifest = await chrome.send('Page.getAppManifest');
    expect(manifest.errors).toEqual([]);
    expect(JSON.parse(manifest.data ?? '{}').name).toBe('Vitrine');
    await page.waitForFunction(() => !!navigator.serviceWorker.controller);
    const statuses = () => page.evaluate((urls) => Promise.all(urls.map(async (url) => (await fetch(url)).status)), files);
    const saved = () => page.evaluate((urls) => Promise.all(urls.map(async (url) => !!(await caches.match(url)))), files.slice(0, 3));
    expect(await statuses()).toEqual([200, 200, 200, 200]);
    await expect.poll(saved).toEqual([true, true, true]);
    await page.getByRole('button', { name: 'Log out', exact: true }).click();
    await expect(page).toHaveTitle('Sign in');
    await expect(page.locator('link[rel="manifest"]')).toHaveCount(0);
    expect(await saved()).toEqual([false, false, false]);
    expect(await statuses()).toEqual([404, 404, 404, 404]);
  } finally {
    await login(page);
    expect((await update(false)).ok()).toBe(true);
  }
});

test('offline: the app, the last results and their thumbnails stay on the device', async ({ page, context }) => {
  test.skip(test.info().project.name !== 'desktop-chromium', 'service workers are tested in Chromium');
  const origin = ''; // (the tests run on the built app)
  await context.addInitScript(() => localStorage.setItem('vitrine.sw', 'on'));
  await page.goto(origin + '/');
  await page.waitForFunction(() => !!navigator.serviceWorker?.controller, null, { timeout: 15000 });
  await page.reload(); // now through the service worker
  await expect(page.locator('.tile img.in').first()).toBeVisible();
  const saved = () => page.evaluate(async () => (await (await caches.open('vitrine-thumbs-b1')).keys()).length);
  await expect.poll(saved).toBeGreaterThan(5);

  await context.setOffline(true);
  await page.reload();
  await expect(page.getByText(/Offline · showing saved results/)).toBeVisible();
  await expect(page.locator('.tile img.in').first()).toBeVisible();
  await expect(page.locator('.topbar .count')).toHaveText(/\d+ files/);

  // Back online: the note goes; Settings shows what's kept and clears it.
  await context.setOffline(false);
  await page.reload();
  await expect(page.getByText(/Offline · showing/)).toHaveCount(0);
  await page.goto(origin + '/settings/device');
  await expect(page.getByText(/\d+ thumbnails/)).toBeVisible();
  await page.locator('.saved').getByRole('button', { name: 'Clear' }).click();
  await expect(page.locator('.saved')).toContainText('Nothing yet');
  await page.evaluate(async () => {
    for (const r of await navigator.serviceWorker.getRegistrations()) await r.unregister();
  });
});

test('suggestions: as wide as the row on Tag rules and the library\'s search row; back in a box left mid-word they open again', async ({ page }) => {
  await page.route('**/api/autocomplete?*', (r) => r.fulfill({ json: { suggestions: [{ tag: 'blue_sky', count: 3 }, { tag: 'blue_hair', count: 2 }], took_ms: 0 } }));
  const list = page.getByRole('listbox');
  const sides = async (l: import('@playwright/test').Locator) => {
    const b = (await l.boundingBox())!;
    return [Math.round(b.x), Math.round(b.x + b.width)];
  };
  const panel = list.locator('..');

  // Tag rules: both boxes of both cards, as wide as their row, right under the box.
  await page.goto('/tags/rules');
  const forms = page.locator('.form');
  await expect(forms).toHaveCount(2);
  for (const f of [0, 1]) {
    for (const b of [0, 1]) {
      const form = forms.nth(f);
      const box = form.getByRole('combobox').nth(b);
      await box.click();
      await box.pressSequentially('blu');
      await expect(list).toBeVisible();
      await expect.poll(() => sides(panel)).toEqual(await sides(form));
      const under = (await box.boundingBox())!;
      expect(Math.abs((await panel.boundingBox())!.y - (under.y + under.height + 4))).toBeLessThan(10);
      await box.fill('');
      await expect(list).toHaveCount(0);
    }
  }

  // The library: over what's beside the bar too (a stand-in: the new-files button depends on a shared setting).
  await page.goto('/');
  await expect(page.locator('.tile img.in').first()).toBeVisible();
  await page.locator('.search-row').evaluate((r) => {
    const beside = document.createElement('div');
    beside.style.cssText = 'flex: none; width: 52px';
    r.prepend(beside);
  });
  const box = page.locator('.field input[role="combobox"]');
  await box.click();
  await box.pressSequentially('blu');
  await expect(list).toBeVisible();
  await expect.poll(() => sides(panel)).toEqual(await sides(page.locator('.search-row')));

  // Left mid-word and back: open again, no key pressed.
  await box.evaluate((b: HTMLInputElement) => b.blur());
  await expect(list).toHaveCount(0);
  await box.focus();
  await expect(list).toBeVisible();
  // Back in a box with nothing to complete: nothing opens.
  await box.fill('');
  await expect(list).toHaveCount(0);
  await box.evaluate((b: HTMLInputElement) => b.blur());
  await page.waitForTimeout(200);
  await box.focus();
  await page.waitForTimeout(400);
  await expect(list).toHaveCount(0);
});

test('the search bar\'s clear button closes the suggestions, and an answer on its way doesn\'t open them again', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('.tile img.in').first()).toBeVisible();
  const box = page.locator('.field input[role="combobox"]');
  const list = page.getByRole('listbox');
  const clear = page.getByRole('button', { name: 'Clear search' });
  // Open.
  await box.click();
  await box.pressSequentially('blue');
  await expect(list).toBeVisible();
  await clear.click();
  await expect(list).toHaveCount(0);
  await expect(box).toHaveValue('');
  // Not focused afterwards (the recent searches don't open): on a computer and a phone alike.
  await expect(box).not.toBeFocused();
  // Just typed: the suggestions not here yet.
  await box.click();
  await box.pressSequentially('blue');
  await clear.click();
  await page.waitForTimeout(600);
  await expect(list).toHaveCount(0);
  // Typing again still suggests.
  await box.pressSequentially('blue');
  await expect(list).toBeVisible();
});

test('phone sheets sit above the on-screen keyboard, the box being typed in in sight', async ({ page }) => {
  test.skip(!isPhone(page), 'phones');
  await page.goto('/?q=blue_sky');
  await expect(page.locator('.tile img.in').first()).toBeVisible();
  const keyboard = (px: number) => safariKeyboard(page, px);
  const above = async (sheet: import('@playwright/test').Locator, kb: number) => {
    const height = page.viewportSize()!.height;
    await expect.poll(async () => Math.round((await sheet.boundingBox())!.y + (await sheet.boundingBox())!.height)).toBe(height - kb);
    expect((await sheet.boundingBox())!.y).toBeGreaterThanOrEqual(0);
  };
  const kb = 340;

  // Naming a saved search.
  await page.getByRole('button', { name: /^Saved searches/ }).click();
  const saved = page.getByRole('dialog', { name: 'Saved searches' });
  await saved.locator('.bar-row .add').click();
  const name = saved.getByRole('textbox', { name: 'Name for the current search' });
  await name.focus();
  const room = await keyboard(kb); // (the keyboard, and on an iPhone its form bar: a box has the focus)
  await above(saved, room);
  const box = (await name.boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(page.viewportSize()!.height - room);
  await above(saved, await keyboard(0));
  await saved.getByRole('button', { name: /^Close/ }).click();
  await expect(saved).toHaveCount(0);

  // The search menu.
  await page.getByRole('button', { name: 'Filters', exact: true }).click();
  const menu = page.locator('.panel.sheet');
  await above(menu, await keyboard(kb));
  await keyboard(0);
});

test('saved thumbnails: a full batch starts the next and the old store goes; a store too long to list still shows and clears', async ({ page, context }) => {
  test.skip(test.info().project.name !== 'desktop-chromium', 'service workers are tested in Chromium');
  await context.addInitScript(() => localStorage.setItem('vitrine.sw', 'on'));
  await page.goto('/');
  await page.waitForFunction(() => !!navigator.serviceWorker?.controller, null, { timeout: 15000 });
  const seed = (state: object) =>
    page.evaluate(async (state) => {
      navigator.serviceWorker.controller!.postMessage({ type: 'clear-thumbs' }); // (it forgets what it has saved)
      await new Promise((r) => setTimeout(r, 2000));
      await (await caches.open('vitrine-thumbs-v1')).put('/old', new Response('old'));
      await (await caches.open('vitrine-thumbs-state')).put('/state', new Response(JSON.stringify(state)));
    }, state);
  const state = () => page.evaluate(async () => (await (await caches.open('vitrine-thumbs-state')).match('/state'))!.json());
  const stores = () => page.evaluate(async () => (await caches.keys()).filter((k) => k.startsWith('vitrine-thumbs-')).sort());

  // One short of full: the next thumbnail fills the batch.
  await expect(page.locator('.tile img.in').first()).toBeVisible();
  await seed({ batch: 5, count: 7499, older: 100 });
  // (an address the worker hasn't seen: those it has saved since it started, it skips)
  await page.evaluate(async () => {
    await fetch(document.querySelector<HTMLImageElement>('.tile img.in')!.src + '&unseen=1');
  });
  await expect.poll(async () => (await state()).batch).toBe(6);
  expect((await state()).older).toBe(7500);
  expect(await stores()).toEqual(['vitrine-thumbs-b5', 'vitrine-thumbs-b6', 'vitrine-thumbs-state']);

  // The old store, too long for the browser to list (Chromium: "Operation too large").
  await seed({ batch: 1, count: 0, older: 0 });
  await context.addInitScript(() => {
    Cache.prototype.keys = () => Promise.reject(new DOMException('Operation too large', 'AbortError'));
  });
  await page.goto('/settings/device');
  await expect(page.locator('.saved')).toContainText('Many thumbnails');
  await page.locator('.saved').getByRole('button', { name: 'Clear' }).click();
  await expect(page.locator('.saved')).toContainText('Nothing yet');
  expect(await stores()).not.toContain('vitrine-thumbs-v1');
  await page.evaluate(async () => {
    for (const r of await navigator.serviceWorker.getRegistrations()) await r.unregister();
  });
});

test('search chips: drag one onto another to make an OR group', async ({ page }) => {
  await page.goto('/?q=' + encodeURIComponent('blue_sky red limit:20'));
  await expect(page.getByText(/^0 files/)).toBeVisible(); // both tags: nothing has both
  const chips = page.locator('.bar .chip');
  await expect(chips).toHaveCount(3);
  await page.waitForTimeout(400); // (the chips opened to their widths: where they are now)
  const center = async (i: number) => {
    const b = (await chips.nth(i).locator('.chip-main').boundingBox())!;
    return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
  };
  const from = await center(1); // red
  const to = await center(0); // blue_sky
  if (isPhone(page)) {
    // Touch: press and hold, then slide (synthetic pointer events - the hold starts the drag).
    const el = chips.nth(1).locator('.chip-main');
    const ev = (type: string, p: { x: number; y: number }) =>
      el.dispatchEvent(type, { pointerId: 7, pointerType: 'touch', isPrimary: true, button: 0, clientX: p.x, clientY: p.y, bubbles: true });
    await ev('pointerdown', from);
    await page.waitForTimeout(450);
    await ev('pointermove', { x: (from.x + to.x) / 2, y: to.y });
    await ev('pointermove', to);
    await expect(chips.nth(0)).toHaveClass(/target/);
    await ev('pointerup', to);
  } else {
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(from.x - 20, from.y, { steps: 3 });
    await page.mouse.move(to.x, to.y, { steps: 6 });
    await expect(page.locator('.drag-chip')).toBeVisible(); // the chip follows the pointer
    await expect(chips.nth(0)).toHaveClass(/target/);
    await page.mouse.up();
  }
  await expect(chips).toHaveCount(2);
  await expect(chips.nth(0)).toHaveText(/blue_sky\s*OR\s*red/);
  await expect(page.getByText(/^6 files/)).toBeVisible();
  expect(decodeURIComponent(new URL(page.url()).searchParams.get('q')!)).toContain('( blue_sky ~ red )');
  await expect(page.getByRole('dialog', { name: 'Edit search chip' })).toHaveCount(0); // the drop didn't open the editor

  // A tap still edits; a limit chip doesn't combine (no drag starts).
  await chips.nth(0).locator('.chip-main').click();
  await expect(page.getByRole('dialog', { name: 'Edit search chip' })).toBeVisible();
  await page.keyboard.press('Escape');
  if (!isPhone(page)) {
    const lim = await center(1);
    const grp = await center(0);
    await page.mouse.move(lim.x, lim.y);
    await page.mouse.down();
    await page.mouse.move(grp.x, grp.y, { steps: 6 });
    await expect(page.locator('.drag-chip')).toHaveCount(0);
    await page.mouse.up();
    await expect(chips).toHaveCount(2);
  }
});

test('subscriptions: a filter and an order once there are several (the order is remembered)', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-webkit', 'one run is enough: subscriptions are on the server');
  await page.goto('/downloads');
  const names = ['delta', 'alpha', 'zeta', 'echo', 'bravo', 'charlie'];
  const ids: number[] = await page.evaluate(async (names) => {
    const out: number[] = [];
    for (const q of names) {
      const r = await fetch('/api/subscriptions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ site: 'test-down', query: 'list_' + q, interval: 604800, initial_max: 0 }) });
      out.push((await r.json()).id);
    }
    return out;
  }, names);
  await page.reload();
  await dlTab(page, 'Subscriptions'); // (remembered over the reloads below)
  const card = page.locator('section.card', { has: page.getByRole('heading', { name: 'Subscriptions' }) });
  const filter = card.getByLabel('Filter subscriptions');
  await expect(filter).toBeVisible();
  // The order is an icon inside the filter, on its line (never a second line, even on a phone).
  const fb = (await filter.boundingBox())!;
  const ob = (await card.getByRole('button', { name: 'Order subscriptions by' }).boundingBox())!;
  expect(ob.y).toBeGreaterThanOrEqual(fb.y);
  expect(ob.y + ob.height).toBeLessThanOrEqual(fb.y + fb.height + 1);
  expect(ob.x + ob.width).toBeLessThanOrEqual(fb.x + fb.width + 1);
  await page.screenshot({ path: test.info().outputPath('subs-tools.png') });
  await filter.fill('zeta');
  await expect(card.locator('li .query')).toHaveText(['list_zeta']);
  await expect(card.getByText('Showing 1 of 6')).toBeVisible();
  await filter.fill('nothing_like_it');
  await expect(card.getByText('No subscriptions match "nothing_like_it"')).toBeVisible();
  await filter.fill('');
  await card.getByRole('button', { name: 'Order subscriptions by' }).click();
  await page.getByRole('option', { name: 'Name' }).click();
  await expect(card.locator('li .query').first()).toHaveText('list_alpha');
  await expect(card.locator('li .query').last()).toHaveText('list_zeta');
  await page.reload();
  await expect(card.getByRole('button', { name: 'Order subscriptions by' })).toHaveAttribute('data-value', 'name');
  await expect(card.locator('li .query').first()).toHaveText('list_alpha');
  await page.evaluate(async (ids) => {
    for (const id of ids) await fetch(`/api/subscriptions/${id}/remove`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    localStorage.removeItem('vitrine.subSort');
  }, ids);
});

test('subscription groups: subscribe into a new or existing group, move, act on all, fold, rename, delete', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-webkit', 'one run is enough: subscriptions are on the server');
  await page.goto('/downloads');
  await dlTab(page, 'Subscriptions');
  const card = page.locator('section.card', { has: page.getByRole('heading', { name: 'Subscriptions' }) });
  const subscribe = async (q: string, group: string, newName = '') => {
    await page.getByRole('button', { name: 'Site', exact: true }).click();
    await page.getByRole('menuitemradio', { name: 'test-down.invalid' }).click();
    await page.getByRole('combobox', { name: 'Search on the site' }).fill(q);
    await page.getByRole('button', { name: 'Repeat' }).click();
    await page.getByRole('option', { name: 'Every week' }).click();
    await page.getByRole('button', { name: 'Group', exact: true }).click();
    await page.getByRole('option', { name: group }).click();
    if (newName) await page.getByLabel('New group name').fill(newName);
    await page.getByRole('button', { name: 'Subscribe', exact: true }).click();
  };
  await subscribe('grp_a', 'New group…', 'Artists');
  await expect(page.getByText('Subscribed to "grp_a" in "Artists"', { exact: false })).toBeVisible();
  const group = card.getByRole('region', { name: 'Group Artists' });
  // Groups start folded; unfolded, the device remembers.
  await expect(group.locator('li')).toHaveCount(0);
  await group.getByRole('button', { name: 'Unfold Artists' }).click();
  await expect(group.locator('li .query')).toHaveText(['grp_a']);
  // Its subscriptions are cards with round corners, like the ones outside a group.
  expect(await group.locator('li').first().evaluate((el) => getComputedStyle(el).borderTopLeftRadius)).toBe('12px');
  await subscribe('grp_b', 'Artists');
  await expect(group.locator('.count')).toHaveText('2');
  await subscribe('grp_c', 'No group');
  await expect(card.getByRole('heading', { name: 'Not in a group' })).toBeVisible();

  // Move grp_c into the group from its menu.
  await rowMenu(page, 'grp_c', 'Move to group', 'Artists');
  await expect(group.locator('.count')).toHaveText('3');
  await expect(card.getByRole('heading', { name: 'Not in a group' })).toHaveCount(0);

  // Act on everything in the group.
  await rowMenu(page, 'Artists', 'Pause all');
  await expect(group.locator('.group-head .state.paused')).toBeVisible();
  await rowMenu(page, 'Artists', 'Resume all');
  await expect(group.locator('.group-head .state.paused')).toHaveCount(0);
  await rowMenu(page, 'Artists', 'Schedule for all', 'Every 3 days');
  await expect(group.locator('li').filter({ hasText: 'Every 3 days' })).toHaveCount(3);

  // Check depth: set on the group, its subscriptions get it by default; one can set its own.
  await rowMenu(page, 'Artists', 'Check depth', '200 posts');
  await expect(async () => {
    await rowMenu(page, 'grp_a', 'Check depth');
    await expect(page.getByRole('menuitemradio', { name: 'Default (200 posts)' })).toHaveAttribute('aria-checked', 'true', { timeout: 1000 });
  }).toPass();
  await page.getByRole('menuitemradio', { name: '50 posts', exact: true }).click();
  await expect(async () => {
    await rowMenu(page, 'grp_a', 'Check depth');
    await expect(page.getByRole('menuitemradio', { name: '50 posts', exact: true })).toHaveAttribute('aria-checked', 'true', { timeout: 1000 });
  }).toPass();
  await page.getByRole('menuitemradio', { name: 'Default (200 posts)' }).click();

  // Fold and unfold (remembered on this device).
  await group.getByRole('button', { name: 'Fold Artists' }).click();
  await expect(group.locator('li')).toHaveCount(0);
  await page.reload();
  await expect(group.locator('li')).toHaveCount(0);
  await group.getByRole('button', { name: 'Unfold Artists' }).click();
  await expect(group.locator('li')).toHaveCount(3);

  // A long group name shortens in Move to group: every choice and the current one's check mark stay inside the menu
  // (2026-11-18: the name ran past the menu's edge, the check mark outside it).
  const long = Array(10).fill('Soles').join(' ');
  await rowMenu(page, 'Artists', 'Rename');
  await group.getByLabel('New name for Artists').fill(long);
  await group.getByRole('button', { name: 'Rename', exact: true }).click();
  await expect(card.getByRole('region', { name: `Group ${long}` })).toBeVisible();
  await rowMenu(page, 'grp_a', 'Move to group');
  const choices = page.getByRole('menuitemradio');
  await expect(choices.filter({ hasText: long })).toBeVisible();
  await expect(page.locator('.menu .mpage')).toHaveCount(1); // (the page slid in: measured where it stays)
  const box = (await page.locator('.menu').boundingBox())!;
  for (const el of [...(await choices.all()), page.locator('.menu [aria-checked="true"] svg')]) {
    const b = (await el.boundingBox())!;
    expect(b.x + b.width).toBeLessThanOrEqual(box.x + box.width);
  }
  await page.keyboard.press('Escape'); // (back to the menu, then closed)
  await page.keyboard.press('Escape');
  await expect(page.locator('.menu')).toHaveCount(0);
  await rowMenu(page, long, 'Rename');
  await card.getByLabel(`New name for ${long}`).fill('Artists');
  await card.getByRole('button', { name: 'Rename', exact: true }).click();
  await expect(group).toBeVisible();

  // Rename, then delete: the subscriptions stay, in no group.
  await rowMenu(page, 'Artists', 'Rename');
  await group.getByLabel('New name for Artists').fill('Favorites');
  await group.getByRole('button', { name: 'Rename', exact: true }).click();
  const renamed = card.getByRole('region', { name: 'Group Favorites' });
  await expect(renamed).toBeVisible();
  await rowMenu(page, 'Favorites', 'Delete group');
  await expect(page.getByRole('alertdialog', { name: 'Delete the group "Favorites"?' })).toContainText('Its 3 subscriptions stay, in no group.');
  await confirmIn(page, 'Delete group');
  await expect(renamed).toHaveCount(0);
  await expect(group).toHaveCount(0);
  await expect(card.locator('li .query')).toHaveCount(3); // still subscribed, now in no group
  for (const q of ['grp_a', 'grp_b', 'grp_c']) {
    await rowMenu(page, q, 'Unsubscribe');
    await confirmIn(page, 'Unsubscribe');
    await expect(card.locator('li', { hasText: q })).toHaveCount(0);
  }
});

test('first run: the empty library welcomes you and points the way', async ({ page }) => {
  // An empty library (the test one has files): every search finds nothing.
  await page.route('**/api/search?*', (route) =>
    route.fulfill({ json: { result: 'empty', total: 0, matched: 0, ids: [], unknown: [], seed: 0, took_ms: 0, query: '', now: Date.now() } }),
  );
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Welcome to Vitrine' })).toBeVisible();
  await expect(page.getByText('Vitrine can download from safebooru.org', { exact: false })).toBeVisible();
  await expect(page.getByText('vitrine import /path/to/folder')).toBeVisible();
  await page.getByRole('button', { name: 'Start a download' }).click();
  await expect(page).toHaveURL(/\/downloads$/);
  await expect(page.getByRole('combobox', { name: 'Search on the site' })).toBeFocused();
  await page.goto('/');
  await page.getByRole('button', { name: 'Open Sites' }).click();
  await expect(page).toHaveURL(/\/settings\/sites$/);
  await expect(page.getByRole('heading', { name: 'Sites', exact: true })).toBeInViewport();
});

test('login: the password can be shown; a hint says how to reset it', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => fetch('/api/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }));
  await page.goto('/');
  const pw = page.getByLabel('Password', { exact: true });
  await expect(pw).toHaveAttribute('type', 'password');
  await pw.fill('typo-check');
  await page.getByRole('button', { name: 'Show the password' }).click();
  await expect(pw).toHaveAttribute('type', 'text');
  await page.getByRole('button', { name: 'Hide the password' }).click();
  await expect(pw).toHaveAttribute('type', 'password');
  await expect(page.getByText(/Forgot it\?/)).toBeVisible();
  await expect(page.getByText('vitrine passwd')).toBeVisible();
});

test('downloads: the limit counts every post gone through (new, had or blacklisted)', async ({ page }) => {
  await page.goto('/downloads');
  await page.getByLabel('Max posts').fill('1000');
  await expect(page.getByText('Stops after going through 1,000 posts - new, had or blacklisted.')).toBeVisible();
});

const setSettings = (page: import('@playwright/test').Page, v: Record<string, unknown>) =>
  page.evaluate((v) => fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(v) }), v);

test('new files: first in the grid with NEW marks, whatever the order; the top bar pill marks them as seen', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-webkit', 'one run is enough: "seen" is a shared setting');
  // (Set before the app opens: on a fresh library its first start marks everything seen.)
  // "Seen" just before the 3 newest files (imported last when the test library was made).
  const { seenAt, newest, before } = await page.evaluate(async () => {
    const set = await (await fetch('/api/settings')).json();
    const ids: number[] = (await (await fetch('/api/search?q=&limit=26')).json()).ids;
    const files = (await (await fetch('/api/files?ids=' + ids.join(','))).json()).files;
    const times = files.map((f: { imported_at: number }) => f.imported_at).sort((a: number, b: number) => b - a);
    const cut = times.find((t: number) => times.filter((x: number) => x > t).length >= 3)!;
    return { seenAt: cut, newest: ids.slice(0, times.filter((x: number) => x > cut).length), before: set.seenAt };
  });
  await setSettings(page, { seenAt });
  // Seen in the viewer: answered here, so the shared test library keeps its new files for the other tests (the
  // server's side: TestSearch in internal/server).
  const seenSent: number[] = [];
  await page.route('**/api/files/seen', (r) => {
    seenSent.push(...r.request().postDataJSON().ids);
    return r.fulfill({ json: { seen: 1 } });
  });
  await page.goto('/?sort=imported_asc'); // oldest first - the new ones still come first
  const pill = page.getByRole('button', { name: /^Mark the \d+ new files? as seen$/ });
  await expect(pill).toHaveAccessibleName(`Mark the ${newest.length} new files as seen`);
  await expect(pill).toHaveText(''); // (just the broom; how many in its label)
  await expect(page.locator('.tile .new-badge')).toHaveCount(newest.length);
  for (let i = 0; i < newest.length; i++) await expect(page.locator(`.tile[data-i="${i}"] .new-badge`)).toBeVisible(); // first, in the main grid
  expect(Number(await page.locator('.tile[data-i="0"]').getAttribute('data-id'))).toBe(newest[0]); // newest first
  await expect(page.getByRole('region', { name: 'New files' })).toHaveCount(0); // no section of their own
  // Open: the viewer marks it NEW too - while it's in view; seen now, so back on it later, no mark; past the new ones,
  // none either.
  await page.locator('.tile[data-i="0"]').click();
  await expect(page.locator('.viewer .top .chip.new')).toHaveText('NEW');
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('.viewer .top .chip.new')).toHaveText('NEW');
  await page.keyboard.press('ArrowLeft');
  await expect(page.locator('.viewer .top .chip.new')).toHaveCount(0);
  for (let i = 0; i < newest.length; i++) await page.keyboard.press('ArrowRight');
  await expect(page.locator('.viewer .top .chip.new')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.locator('.viewer')).toHaveCount(0);
  // Every new file it showed: told to the server once each; their tiles lose the mark, the pill counts the rest.
  expect(seenSent).toEqual(newest);
  await expect(page.locator('.tile .new-badge')).toHaveCount(0);
  await expect(pill).toHaveCount(0);
  await page.unroute('**/api/files/seen');
  // The pill (a search again: the server, not having been told, has them new still): no pill, no marks; the setting
  // moved on.
  await page.reload();
  await expect(pill).toHaveAccessibleName(`Mark the ${newest.length} new files as seen`);
  await pill.click();
  await expect(pill).toHaveCount(0);
  await expect(page.locator('.tile .new-badge')).toHaveCount(0);
  await expect.poll(async () => (await page.evaluate(async () => (await fetch('/api/settings')).json())).seenAt).toBeGreaterThan(seenAt);
  await setSettings(page, { seenAt: before || Date.now() });
});

test('new files: the notification link shows the whole library', async ({ page }) => {
  // A "new files" notification opens /?new=1: the whole library, whatever search was open.
  await page.goto('/?q=blue_sky&new=1');
  await expect(page.locator('.bar .chip')).toHaveCount(0);
  await expect(page.getByText(/^26 files/)).toBeVisible();
  expect(new URL(page.url()).searchParams.get('new')).toBeNull();
});

test('settings: new files order is saved', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-webkit', 'one run is enough: shared settings');
  await page.goto('/settings/new');
  await page.getByRole('button', { name: 'New files order' }).click();
  await page.getByRole('menuitemradio', { name: /^Oldest first/ }).click();
  await expect.poll(async () => (await page.evaluate(async () => (await fetch('/api/settings')).json())).newOrder).toBe('imported_asc');
  await expect(page.getByRole('button', { name: 'New files order' })).toHaveText(/Oldest first/);
  await expect(page.getByRole('tab', { name: 'Automatically' })).toHaveCount(0); // new files are always added
  await setSettings(page, { newOrder: 'imported' });
});

test('settings: the default search is the library search bar - autocomplete and filters, no order or saved searches', async ({ page }) => {
  test.skip(test.info().project.name === 'desktop-chromium', 'phones and desktop WebKit are enough: shared settings');
  await page.goto('/settings/library');
  await setSettings(page, { defaultSearch: '' });
  await page.reload();
  const bar = page.getByRole('group', { name: 'Default search', exact: true });
  await expect(bar.getByRole('button', { name: /Saved searches/ })).toHaveCount(0);
  const input = bar.getByRole('combobox', { name: 'Default search', exact: true });
  await input.click();
  await input.pressSequentially('blue_s');
  await expect(page.getByRole('option', { name: /blue_sky/ })).toBeVisible();
  await input.pressSequentially('ky ');
  await expect(bar.locator('.chip')).toHaveText(['blue_sky']);

  await bar.getByRole('button', { name: 'Filters', exact: true }).click();
  const menu = page.getByRole('dialog', { name: 'Filters' });
  await expect(menu.getByRole('heading', { name: 'Filters' })).toBeVisible();
  await expect(menu.getByRole('button', { name: /^Sort by/ })).toHaveCount(0); // the order has its own setting
  await menu.getByRole('button', { name: /^Has audio/ }).click();
  await expect(bar.locator('.chip')).toHaveText(['blue_sky', 'has audio']);
  await expect
    .poll(async () => (await page.evaluate(async () => (await fetch('/api/settings')).json())).defaultSearch)
    .toBe('blue_sky system:has_audio');
  // A word left in the box counts when you leave it.
  await input.click();
  await page.keyboard.press('Escape'); // the filter menu, if still open
  await input.pressSequentially('-red');
  await page.getByText('When the app opens without one.').click();
  await expect(bar.locator('.chip')).toHaveText(['blue_sky', 'has audio', /−red/]);
  // Clean up once that is saved (a save still on its way would come back after).
  const server = () => page.evaluate(async () => (await (await fetch('/api/settings')).json()).defaultSearch);
  await expect.poll(server).toBe('blue_sky system:has_audio -red');
  await page.goto('/settings/account'); // away from the field: nothing more to save
  await setSettings(page, { defaultSearch: '' });
  await expect.poll(server).toBe('');
});

test('settings: the default sort is an action menu - a field, then its direction', async ({ page }) => {
  test.skip(test.info().project.name === 'desktop-chromium', 'phones (a sheet) and desktop (a menu) are enough');
  await page.goto('/settings/library');
  const field = page.getByRole('button', { name: 'Default sort', exact: true });
  await expect(field).toHaveText(/Newest uploaded/);
  await field.click();
  const menu = page.getByRole('menu', { name: 'Default sort', exact: true });
  await expect(menu.getByRole('menuitemradio', { name: /Uploaded/ })).toHaveAttribute('aria-checked', 'true');
  await expect(menu.getByRole('menuitemradio', { name: /Uploaded/ })).toContainText('Newest first');
  await menu.getByRole('menuitemradio', { name: /File size/ }).click();
  await page.getByRole('menu', { name: 'File size' }).getByRole('menuitemradio', { name: 'Smallest first' }).click();
  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect(field).toHaveText(/File size - smallest first/);
  await expect.poll(async () => (await page.evaluate(async () => (await fetch('/api/settings')).json())).defaultSort).toBe('size_asc');
  await setSettings(page, { defaultSort: 'uploaded' });
});

// Phones: the details sheet up, the picture fits in the room above it (it stayed centered behind the sheet, the room
// above empty); closed, it's back in the middle.
test('phones: with the details up, the picture sits in the room above the sheet', async ({ page }) => {
  const vw = page.viewportSize()!;
  test.skip(vw.width >= 900, 'phones only (wide screens: a column beside the picture)');
  await page.goto('/');
  await page.locator('.tile').nth(3).click();
  const pic = page.locator('.viewer .slide[data-slot="1"] img:not(.under)').first();
  await expect(pic).toBeVisible();
  const before = (await pic.boundingBox())!;
  await page.getByRole('button', { name: 'Details', exact: true }).click();
  const panel = page.getByRole('complementary', { name: 'Details' });
  await expect(panel).toBeVisible();
  await page.waitForTimeout(500); // (the sheet slid up, the picture glided)
  const sheet = (await panel.boundingBox())!;
  const up = (await pic.boundingBox())!;
  expect(up.y + up.height).toBeLessThanOrEqual(sheet.y + 1); // all of it above the sheet
  expect(Math.abs(up.x + up.width / 2 - vw.width / 2)).toBeLessThan(2); // centered across
  await panel.getByRole('button', { name: 'Close details' }).click();
  await expect(panel).toHaveCount(0);
  await page.waitForTimeout(500);
  const back = (await pic.boundingBox())!;
  expect(Math.round(back.y)).toBe(Math.round(before.y));
});

test('phones: dragging the details sheet down, the picture follows it live (grows into the room it leaves); let go, it goes back or on from there', async ({ page }) => {
  const vw = page.viewportSize()!;
  test.skip(vw.width >= 900, 'phones only');
  await page.goto('/');
  await page.locator('.tile').nth(3).click();
  const pic = page.locator('.viewer .slide[data-slot="1"] img:not(.under)').first();
  await expect(pic).toBeVisible();
  const full = (await pic.boundingBox())!;
  await page.getByRole('button', { name: 'Details', exact: true }).click();
  const panel = page.getByRole('complementary', { name: 'Details' });
  await page.waitForTimeout(500);
  const up = (await pic.boundingBox())!;
  const head = (await panel.locator('.panel-head').boundingBox())!;
  const x = head.x + head.width / 3;
  const drag = async (to: number) => {
    for (let i = 1; i <= 6; i++) await page.mouse.move(x, head.y + 20 + (to * i) / 6);
  };
  // Half way down (held): the picture is lower and bigger than with the sheet up, its middle in the room above it.
  await page.mouse.move(x, head.y + 20);
  await page.mouse.down();
  await drag(60);
  await page.waitForTimeout(100);
  const mid = (await pic.boundingBox())!;
  const sheetTop = (await panel.boundingBox())!.y;
  expect(mid.height).toBeGreaterThan(up.height + 5);
  expect(mid.height).toBeLessThan(full.height);
  expect(Math.abs(mid.y + mid.height / 2 - sheetTop / 2)).toBeLessThan(3);
  // Let go there: not closed - both go back.
  await page.mouse.up();
  await expect(panel).toBeVisible();
  await page.waitForTimeout(400);
  expect(Math.abs((await pic.boundingBox())!.height - up.height)).toBeLessThan(1);
  // Dragged far and let go: closed, the picture going on from where the drag had it (no jump back first).
  await page.mouse.move(x, head.y + 20);
  await page.mouse.down();
  await drag(200);
  await page.waitForTimeout(100);
  const held = (await pic.boundingBox())!;
  await page.mouse.up();
  const after = (await pic.boundingBox())!;
  expect(after.height).toBeGreaterThanOrEqual(held.height - 2);
  await expect(panel).toHaveCount(0);
  await page.waitForTimeout(400);
  const back = (await pic.boundingBox())!;
  expect(Math.abs(back.height - full.height)).toBeLessThan(1);
  expect(Math.abs(back.y - full.y)).toBeLessThan(1);
});

test('details: a close button, Escape, a tap outside; phones: a sheet (the standard height) that drags down to close', async ({ page }) => {
  await page.goto('/');
  await page.locator('.tile').nth(3).click();
  const panel = page.getByRole('complementary', { name: 'Details' });
  const open = () => page.getByRole('button', { name: 'Details', exact: true }).click();
  await open();
  await expect(panel).toBeVisible();
  await expect(panel.getByText('Type')).toBeVisible();
  await expect(panel.getByText('Imported')).toBeVisible();
  // The close button.
  await panel.getByRole('button', { name: 'Close details' }).click();
  await expect(panel).toHaveCount(0);
  // Escape closes the details first, then the viewer.
  await open();
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(page.locator('.viewer')).toBeVisible();
  // A tap on the picture (outside the details) closes them.
  await open();
  const vw = page.viewportSize()!;
  await page.mouse.click(vw.width / 4, 60 + 40);
  await expect(panel).toHaveCount(0);
  await expect(page.locator('.viewer')).toBeVisible();
  if (vw.width < 900) {
    await open();
    await page.waitForTimeout(400); // the sheet has slid up
    const box = (await panel.boundingBox())!;
    expect(box.height / vw.height).toBeCloseTo(0.7, 2); // the standard sheet height (--sheet-max-h)
    // Drag the header down.
    const head = (await panel.locator('.panel-head').boundingBox())!;
    const x = head.x + head.width / 3;
    await page.mouse.move(x, head.y + 20);
    await page.mouse.down();
    for (let i = 1; i <= 8; i++) await page.mouse.move(x, head.y + 20 + i * 25);
    await page.mouse.up();
    await expect(panel).toHaveCount(0);
    // Dragged nearly all the way, then flicked back up: it stays.
    await open();
    await page.waitForTimeout(400);
    const h2 = (await panel.locator('.panel-head').boundingBox())!;
    await page.mouse.move(x, h2.y + 20);
    await page.mouse.down();
    for (let i = 1; i <= 10; i++) await page.mouse.move(x, h2.y + 20 + i * 40);
    await page.waitForTimeout(150); // (held there a moment)
    for (let i = 1; i <= 3; i++) await page.mouse.move(x, h2.y + 20 + 400 - i * 30);
    await page.mouse.up();
    await page.waitForTimeout(400);
    await expect(panel).toBeVisible();
    expect(Math.abs((await panel.boundingBox())!.y - box.y)).toBeLessThan(2); // back in its place
    // Dragged that far and held still, let go: closes, as before. (With a mouse the flick above had selected the
    // sheet's text, and this press dragged it natively - the sheet stopped following after one move.)
    expect(await page.evaluate(() => String(getSelection()))).toBe('');
    await page.mouse.move(x, h2.y + 20);
    await page.mouse.down();
    for (let i = 1; i <= 10; i++) await page.mouse.move(x, h2.y + 20 + i * 15);
    await page.waitForTimeout(150);
    await page.mouse.up();
    await expect(panel).toHaveCount(0);
  }
});

test('downloads on phones: a queue card is one line and a summary; opened, its numbers say what they are and its actions show', async ({ page }) => {
  test.skip(test.info().project.name !== 'iphone', 'the phone layout');
  const now = Date.now();
  const s = { id: 1, site: 'safebooru', query: 'blue_sky', state: 'paused', max_posts: 0, site_total: 400, handled: 120, downloaded: 100, already: 20, deleted: 0, skipped: 0, blacklisted: 0, failed: 0, position: 0, created_at: now };
  const sub = { id: 7, site: 'safebooru', query: 'some_artist', interval: 43200, paused: false, initial_max: 100, checks: 3, downloaded: 50, last_new: 2, created_at: now, last_check_at: now - 3600_000, next_check_at: now + 3600_000 };
  await page.route('**/api/downloads', (r) => r.fulfill({ json: { sites: ['safebooru'], searches: [s], subscriptions: [sub], groups: [], refresh: [] } }));
  await page.goto('/downloads');
  const queue = page.locator('section.card', { has: page.getByRole('heading', { name: 'Queue' }) });
  // Closed: the search, its state, its bar and a short summary - no numbers grid, no actions.
  const head = queue.getByRole('button', { name: 'Details for the download blue_sky', exact: true });
  await expect(head).toHaveAttribute('aria-expanded', 'false');
  await expect(queue.locator('.qhead .state')).toHaveText('Paused');
  await expect(queue.locator('.qsum')).toHaveText('100 new');
  await expect(queue.locator('.qgrid')).toHaveCount(0);
  // Opened (a tap anywhere on it): how far out of the goal (no limit: the site's count), each kind with its name,
  // and the actions as buttons, all on screen.
  await queue.locator('.qsum').click({ force: true }); // (at its place: the header's button lies over the whole card)
  await expect(head).toHaveAttribute('aria-expanded', 'true');
  await expect(queue.locator('.qfacts')).toContainText('120 of 400 posts');
  await expect(queue.locator('.qcell')).toHaveText(['100new', '20had']);
  await expect(queue.locator('.qcell.good b')).toHaveText('100');
  const resume = queue.getByRole('button', { name: /^Resume/ });
  await resume.scrollIntoViewIfNeeded();
  await expect(resume).toBeInViewport();
  await expect(queue.getByRole('button', { name: /^Remove/ })).toBeVisible();
  await head.click();
  await expect(queue.locator('.qgrid')).toHaveCount(0);
  // A subscription: its facts on one line; its actions behind ⋯ (no strip).
  await dlTab(page, 'Subscriptions');
  const row = page.locator('li[data-sub="7"]');
  await expect(row.locator('.facts')).toContainText('Every 12 hours');
  await expect(row.locator('.facts')).toContainText('50 files');
  await expect(row.locator('.acts')).toHaveCount(0);
  // The menu (a sheet on phones) is fully on screen, its schedule page too.
  await page.getByRole('button', { name: 'More for some_artist' }).click();
  await expect(page.getByRole('menuitem', { name: /^Unsubscribe/ })).toBeInViewport();
  await page.getByRole('menuitem', { name: /^Schedule/ }).click();
  await expect(page.getByRole('menuitemradio', { name: 'Every day' })).toBeInViewport();
  await expect(page.getByRole('menuitemradio', { name: 'Every 12 hours' })).toHaveAttribute('aria-checked', 'true');
});

test('downloads page: a stopped site at the top, a summary that links to its tabs, failed files by why (Dismiss), subscriptions that need a look, earlier finished ones folded', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-chromium', 'one run is enough: made-up lists');
  const now = Date.now();
  const H = 3600_000;
  const D = 24 * H;
  const search = (id: number, query: string, state: string, extra: object = {}) => ({
    id, site: 'safebooru', query, state, max_posts: 0, site_total: 0, handled: 0, downloaded: 0, already: 0, deleted: 0, skipped: 0, blacklisted: 0, position: id, failed: 0, created_at: now - H, ...extra,
  });
  const sub = (id: number, query: string, extra: object = {}) => ({
    id, site: 'safebooru', query, interval: 86400, paused: false, initial_max: 0, checks: 40, downloaded: 120, last_new: 2, created_at: now - 200 * D, last_check_at: now - 3 * H, next_check_at: now + 5 * H, depth: 0, last_found_at: now - 2 * D, ...extra,
  });
  let posts = [
    { site: 'safebooru', post: '101', query: 'blue_sky', error: 'HTTP 404 Not Found', at: now - H, reason: 'notFound' },
    { site: 'safebooru', post: '102', query: 'blue_sky', error: 'HTTP 404 Not Found', at: now - 2 * H, reason: 'notFound' },
    { site: 'safebooru', post: '103', query: 'sunset', error: 'read tcp: connection reset by peer', at: now - 3 * H, reason: 'connection' },
  ];
  const reasons = () => posts.reduce<Record<string, number>>((m, p) => ({ ...m, [p.reason]: (m[p.reason] ?? 0) + 1 }), {});
  const dismissed: string[] = [];
  await page.route('**/api/failed-posts', (route) => route.fulfill({ json: { posts, reasons: reasons() } }));
  await page.route('**/api/failed-posts/dismiss', (route) => {
    const { reason } = route.request().postDataJSON(); // (all of a reason)
    const gone = posts.filter((p) => p.reason === reason).map((p) => p.post);
    dismissed.push(...gone);
    posts = posts.filter((p) => !gone.includes(p.post));
    return route.fulfill({ json: { dismissed: gone.length } });
  });
  await page.route('**/api/downloads', (route) =>
    route.fulfill({
      json: {
        sites: ['safebooru', 'example'],
        sites_paused: { example: { since: new Date(now - 60_000).toISOString(), until: new Date(now + 9 * 60_000).toISOString(), reason: 'connection refused', tries: 3 } },
        searches: [
          search(1, 'blue_sky', 'running', { handled: 10, site_total: 100, downloaded: 10 }),
          search(2, 'cloud', 'queued'),
          search(10, 'river', 'done', { handled: 6, site_total: 6, downloaded: 6, finished_at: now - 60_000 }),
          search(11, 'snow', 'done', { handled: 4, site_total: 4, downloaded: 4, finished_at: now - 3 * D }),
        ],
        subscriptions: [sub(1, 'blue_sky'), sub(2, 'old_tag', { last_found_at: now - 120 * D, last_new: 0 }), sub(3, 'broken_tag', { error: 'HTTP 403 Forbidden' })],
        groups: [],
        refresh: [{ site: 'safebooru', posts: 300, due: 12 }],
      },
    }),
  );
  await page.goto('/downloads');
  // The stopped site: a banner above everything, naming it, with Try now.
  const banner = page.locator('.page-inner > .paused-line');
  await expect(banner).toContainText("example isn't answering");
  await expect(banner.getByRole('button', { name: 'Try now' })).toBeVisible();
  // The summary: what's going on, zeros left out.
  const summary = page.locator('.summary');
  await expect(summary.getByRole('button', { name: '1 running' })).toBeVisible();
  await expect(summary.getByRole('button', { name: '1 waiting' })).toBeVisible();
  await expect(summary.getByRole('button', { name: '3 failed files' })).toBeVisible();
  await expect(summary.getByRole('button', { name: '2 subscriptions to look at' })).toBeVisible();
  await expect(summary.getByRole('button', { name: '12 posts to refresh' })).toBeVisible();
  // Failed files: to History, grouped by why.
  await summary.getByRole('button', { name: '3 failed files' }).click();
  await expect(page.getByRole('tab', { name: /^History/ })).toHaveAttribute('aria-selected', 'true');
  const failed = page.locator('section.card', { has: page.getByRole('heading', { name: 'Failed files' }) });
  const notFound = failed.locator('.reason-block', { hasText: 'Not on the site any more' });
  await expect(notFound.locator('.count')).toHaveText('2');
  await expect(failed.locator('.reason-block', { hasText: 'Connection problems' })).toBeVisible();
  // Dismiss all of one reason: gone from the list (and the summary).
  await notFound.getByRole('button', { name: 'Dismiss all' }).click();
  await expect(notFound).toHaveCount(0);
  expect(dismissed.sort()).toEqual(['101', '102']);
  await expect(summary.getByRole('button', { name: '1 failed file' })).toBeVisible();
  // Finished: today's shown, the earlier ones folded (remembered).
  const finished = page.locator('section.card', { has: page.getByRole('heading', { name: 'Finished' }) });
  await expect(finished.locator('.stack .item', { hasText: 'river' })).toBeVisible();
  await expect(finished.locator('.stack .item', { hasText: 'snow' })).toHaveCount(0);
  await finished.getByRole('button', { name: /^Earlier/ }).click();
  await expect(finished.locator('.stack .item', { hasText: 'snow' })).toBeVisible();
  // Subscriptions to look at: to Subscriptions, only those (a failing one, one quiet for months).
  await summary.getByRole('button', { name: '2 subscriptions to look at' }).click();
  await expect(page.getByRole('tab', { name: /^Subscriptions/ })).toHaveAttribute('aria-selected', 'true');
  const subs = page.locator('section.card', { has: page.getByRole('heading', { name: 'Subscriptions' }) });
  await expect(subs.getByRole('button', { name: /^Needs a look/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(subs.locator('li .query')).toHaveText(['broken_tag', 'old_tag']);
  await expect(subs.locator('li', { hasText: 'old_tag' }).locator('.health.quiet')).toHaveAttribute('aria-label', 'Nothing new for months'); // (its health dot)
  await subs.getByRole('button', { name: /^Needs a look/ }).click();
  await expect(subs.locator('li .query')).toHaveCount(3);
  // The tab is remembered on this device.
  await page.reload();
  await expect(page.getByRole('tab', { name: /^Subscriptions/ })).toHaveAttribute('aria-selected', 'true');
});

// The multiselect dot and the new label overlapped on thumbnails (2026-11-12).
test('new files: while selecting, the NEW pill sits beside the round check, not under it', async ({ page }) => {
  test.skip(isPhone(page), 'the same CSS: the right-click menu is enough');
  // (everything new for this page only: the settings are shared with the tests running meanwhile)
  await page.route('**/api/settings', async (r) => {
    if (r.request().method() !== 'GET') return r.continue();
    const res = await r.fetch();
    await r.fulfill({ response: res, json: { ...(await res.json()), seenAt: 1, newFromBulk: true } });
  });
  await page.goto('/');
  const tile = page.locator('.tile[data-i="0"]');
  await expect(tile.locator('.new-badge')).toBeVisible();
  await tile.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Select' }).click();
  await expect(page.getByText('1 selected')).toBeVisible();
  const check = (await tile.locator('.check').boundingBox())!;
  await expect.poll(async () => (await tile.locator('.new-badge').boundingBox())!.x).toBeGreaterThanOrEqual(check.x + check.width);
});

test('new files: "Bulk downloads count as new" off leaves bulk files (imports, one-off downloads) unmarked', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-webkit', 'one run is enough: shared settings');
  // (Set before the app opens: on a fresh library its first start marks everything seen.)
  const before = await page.evaluate(async () => (await (await fetch('/api/settings')).json()).seenAt);
  await setSettings(page, { seenAt: 1 }); // everything is new...
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Mark the 26 new files as seen' })).toBeVisible();
  await expect(page.locator('.tile .new-badge').first()).toBeVisible();
  // ...but the test library was imported (bulk): with the setting off, nothing is.
  await page.goto('/settings/new');
  await page.getByText('Bulk downloads count as new').click();
  await expect.poll(async () => (await page.evaluate(async () => (await fetch('/api/settings')).json())).newFromBulk).toBe(false);
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible();
  await expect(page.getByRole('button', { name: /^Mark the/ })).toHaveCount(0);
  await expect(page.locator('.tile .new-badge')).toHaveCount(0);
  expect((await page.evaluate(() => fetch('/api/new?q=&since=1&new_bulk=0').then((r) => r.json()))).new).toBe(0);
  await setSettings(page, { seenAt: before || Date.now(), newFromBulk: true });
});

test('search bar: chips stay on one line (scrolling sideways), suggestions are as wide as the box, clear sits in front', async ({ page }) => {
  await page.goto('/?q=' + encodeURIComponent('blue_sky landscape cloud -rain some_very_long_tag_name another_long_tag_name system:width>100'));
  const field = page.locator('.bar .field').first();
  const chips = field.locator('.chips');
  await expect(field.locator('.chip')).toHaveCount(7);
  const box = (await field.boundingBox())!;
  expect(box.height).toBeLessThan(64); // one line
  if ((page.viewportSize()?.width ?? 0) < 600) {
    expect(await chips.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true); // the rest scrolls
  }
  // A swipe that starts on a chip's text scrolls the row too (not only one on its × or empty space).
  for (const sel of ['.chip-main', '.chip-x']) {
    const ta = await field.locator(sel).first().evaluate((el) => getComputedStyle(el).touchAction);
    expect(ta === 'auto' || ta === 'manipulation' || ta.includes('pan-x')).toBe(true);
  }
  // Clear sits where the magnifier was.
  await expect(field.locator('.lead.clear')).toBeVisible();
  // Suggestions under the whole box, as wide as it.
  const input = page.getByRole('combobox', { name: 'Search' });
  await input.click();
  await input.pressSequentially('re'); // (a tag not in the search: those already there aren't suggested)
  const list = page.locator('.list[data-floating]:not([data-leaving])'); // (the search bar's suggestions: at the top of the page; not one fading out)
  await expect(list).toBeVisible();
  const lb = (await list.boundingBox())!;
  const fb = (await field.boundingBox())!;
  expect(Math.abs(lb.width - fb.width)).toBeLessThan(2);
  expect(Math.abs(lb.x - fb.x)).toBeLessThan(2);
  // Clearing empties it and the magnifier comes back.
  await field.locator('.lead.clear').click();
  await expect(field.locator('.chip')).toHaveCount(0);
  await expect(field.locator('.lead.clear')).toHaveCount(0);
});

test('search bar: suggestions show for the second tag too, with the chips overflowing', async ({ page }) => {
  await page.goto('/?q=' + encodeURIComponent('some_very_long_tag_name another_long_tag_name third_tag'));
  const input = page.getByRole('combobox', { name: 'Search' });
  const list = page.locator('.list[data-floating]:not([data-leaving])'); // (the search bar's suggestions: at the top of the page)
  // Really seen: on top at its center, and nothing above it masks or clips it.
  const shown = () =>
    list.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const top = document.elementFromPoint(r.left + r.width / 2, r.top + Math.min(20, r.height / 2));
      let masked = false;
      for (let a: Element | null = el; a; a = a.parentElement) {
        const cs = getComputedStyle(a);
        if ((cs.maskImage && cs.maskImage !== 'none') || (cs.webkitMaskImage && cs.webkitMaskImage !== 'none')) masked = true;
      }
      return !!top && el.contains(top) && !masked;
    });
  await input.click();
  await input.pressSequentially('blu');
  await expect(list).toBeVisible();
  expect(await shown()).toBe(true);
  await input.press('Enter'); // picks blue_sky
  await expect(page.locator('.bar .chip')).toHaveCount(4);
  await input.pressSequentially('land');
  await expect(list).toBeVisible();
  expect(await shown()).toBe(true);
  // The typing box stays small next to the chips (the first chips aren't pushed far away).
  const w = await page.locator('.bar .chips > .wrap').evaluate((el) => el.getBoundingClientRect().width);
  const fw = await page.locator('.bar .chips').evaluate((el) => el.clientWidth);
  expect(w).toBeLessThan(fw * 0.6);
});

test('new download: the search box suggests library tags; a pick goes in without its namespace', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-webkit', 'one run is enough: it tags a file on the server');
  await page.goto('/');
  const id: number = await page.evaluate(async () => {
    const id = (await (await fetch('/api/search?q=&limit=1')).json()).ids[0];
    await fetch('/api/tags', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: [id], add: ['creator:dl_suggest_artist'], remove: [] }) });
    return id;
  });
  await page.goto('/downloads');
  const box = page.getByRole('combobox', { name: 'Search on the site' });
  await box.click();
  await box.pressSequentially('-dl_sugg');
  const option = page.getByRole('option', { name: /creator:dl_suggest_artist/ });
  await expect(option).toBeVisible();
  await option.click();
  await expect(box).toHaveValue('-dl_suggest_artist '); // no "creator:", the minus kept
  // Enter (no suggestion picked) still starts the download - on an offline test site (never a real one:
  // the form starts on safebooru.org, and this used to download hundreds of its files).
  await page.getByRole('button', { name: 'Site', exact: true }).click();
  await page.getByRole('menuitemradio', { name: 'test-down.invalid' }).click();
  await box.fill('blue_sky');
  await page.waitForTimeout(150);
  await box.press('Escape');
  await box.press('Enter');
  // (it started: in the queue, or - the test site being down - already in History)
  await expect.poll(async () => (await (await page.request.get('/api/downloads')).json()).searches.some((x: { query: string }) => x.query === 'blue_sky')).toBe(true);
  await page.evaluate(async (id) => {
    await fetch('/api/tags', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: [id], add: [], remove: ['creator:dl_suggest_artist'] }) });
    const d = await (await fetch('/api/downloads')).json();
    for (const s of d.searches.filter((x: { query: string }) => x.query === 'blue_sky')) await fetch('/api/downloads/' + s.id + '/remove', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  }, id);
});

test('search bar: a very long tag shows in full in its chip (the row scrolls)', async ({ page }) => {
  const tag = 'character:a_very_long_character_name_(with_a_long_series_name_in_brackets)';
  await page.goto('/?q=' + encodeURIComponent('blue_sky ' + tag));
  const chip = page.locator('.bar .chip').nth(1);
  await expect(chip).toBeVisible();
  await page.waitForTimeout(300); // (chips grow in)
  const [c, a] = [await chip.boundingBox(), await chip.locator('.atom').boundingBox()];
  expect(a!.x).toBeGreaterThanOrEqual(c!.x); // the text starts inside the chip
  expect(a!.x + a!.width).toBeLessThanOrEqual(c!.x + c!.width + 0.5);
  await expect(chip.getByRole('button', { name: 'Remove ' + tag + ' from the search' })).toBeVisible();
  expect(await chip.locator('.atom').evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true); // nothing cut off
  await expect(chip.locator('.atom')).toHaveText(tag.slice('character:'.length)); // the type shows as the color
  await expect(chip.locator('.atom')).toHaveCSS('color', 'rgb(166, 227, 161)'); // character: green
  expect(await chip.locator('.chip-main').getAttribute('title')).toContain(tag); // the whole tag on hover
});

test('backups: back up now, download, restore (staged until a restart) or cancel, restore from a file, delete, settings', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-webkit', 'one run is enough: backups are files on the server');
  await page.goto('/settings/backups');
  const card = page.locator('section.card', { has: page.getByRole('heading', { name: 'Backups' }) });
  await card.scrollIntoViewIfNeeded();
  const rows = card.getByRole('list', { name: 'Backups' }).locator('li');
  const before = await rows.count();
  await card.getByRole('button', { name: 'Back up now' }).click();
  await expect(page.getByText(/^Backed up \(/)).toBeVisible();
  await expect(rows).toHaveCount(before + 1);
  await expect(rows.first()).toContainText('Today at');
  await expect(rows.first()).toContainText('newest');
  // Download (from its ⋯ menu): a gzip file.
  const backupMenu = async (item: string) => {
    await rows.first().getByRole('button', { name: /^More for the backup/ }).click();
    await page.getByRole('menuitem', { name: new RegExp('^' + item) }).click();
  };
  const [dl] = await Promise.all([page.waitForEvent('download'), backupMenu('Download')]);
  const { readFileSync } = await import('node:fs');
  const bytes = { data: Array.from(readFileSync(await dl.path())) };
  expect(bytes.data.slice(0, 2)).toEqual([0x1f, 0x8b]);
  // Restore: confirm, then it waits for a restart; cancel it.
  await backupMenu('Restore');
  // It can't be undone: the focus starts on Cancel (a stray Enter does nothing).
  await expect(page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' })).toBeFocused();
  await confirmIn(page, 'Restore');
  await expect(card.getByText('A restore is ready.')).toBeVisible();
  await expect(card.getByRole('button', { name: 'Restart now' })).toBeVisible();
  await card.getByRole('button', { name: 'Cancel restore' }).click();
  await expect(card.getByText('A restore is ready.')).toHaveCount(0);
  // From a file: something that isn't a backup is refused; the downloaded one is staged.
  const input = card.locator('input[type=file]');
  await input.setInputFiles({ name: 'nope.db.gz', mimeType: 'application/gzip', buffer: Buffer.from('not a backup') });
  await confirmIn(page, 'Restore');
  await expect(page.getByText(/not a database|not a Vitrine library/)).toBeVisible();
  await input.setInputFiles({ name: 'vitrine.db.gz', mimeType: 'application/gzip', buffer: Buffer.from(bytes.data) });
  await confirmIn(page, 'Restore');
  await expect(card.getByText('A restore is ready.')).toBeVisible();
  await card.getByRole('button', { name: 'Cancel restore' }).click();
  await expect(card.getByText('A restore is ready.')).toHaveCount(0);
  // Settings: kept on the server.
  await card.getByRole('button', { name: 'How many backups to keep' }).click();
  await page.getByRole('option', { name: 'Keep 14' }).click();
  await expect.poll(async () => (await page.evaluate(async () => (await fetch('/api/settings')).json())).backupKeep).toBe(14);
  await card.getByText('Back up every day').click();
  await expect.poll(async () => (await page.evaluate(async () => (await fetch('/api/settings')).json())).backupAuto).toBe(false);
  await page.evaluate(() => fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ backupAuto: true, backupKeep: 7 }) }));
  // Delete.
  await backupMenu('Delete');
  await confirmIn(page, 'Delete');
  await expect(rows).toHaveCount(before);
});

test('selection: the tag editor shows how many files have each tag; + gives one to all, × removes one from all', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-webkit', 'one run is enough: it tags files on the server');
  await page.goto('/');
  const ids: number[] = await page.evaluate(async () => {
    const ids = (await (await fetch('/api/search?q=&limit=2')).json()).ids;
    const tag = (ids: number[], add: string[]) =>
      fetch('/api/tags', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids, add, remove: [] }) });
    await tag(ids, ['sel_both']);
    await tag([ids[0]], ['sel_one']);
    return ids;
  });
  await page.goto('/');
  await page.locator('.tile[data-i="0"]').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Select' }).click();
  await page.locator('.tile[data-i="1"]').click();
  await expect(page.getByText('2 selected')).toBeVisible();
  await page.getByRole('toolbar').getByRole('button', { name: 'Tags', exact: true }).click();
  const ed = page.getByRole('dialog', { name: 'Tags of the selected files' });
  await expect(ed.getByRole('heading', { name: 'Tags of 2 files' })).toBeVisible();
  // sel_one is on 1 of 2: give it to both. sel_both: remove from both.
  await ed.getByRole('button', { name: 'Add sel_one to all 2 files' }).click();
  await ed.getByRole('button', { name: 'Remove sel_both from all' }).click();
  await expect(ed.getByText('1 to add, 1 to remove')).toBeVisible();
  await ed.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText(/Saved for 2 files/)).toBeVisible();
  const after = await page.evaluate(async (ids) => (await (await fetch('/api/tags/of', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids }) })).json()).tags, ids);
  expect(after.find((t: { tag: string }) => t.tag === 'sel_one')?.count).toBe(2);
  expect(after.find((t: { tag: string }) => t.tag === 'sel_both')).toBeUndefined();
  await page.evaluate(async (ids) => {
    await fetch('/api/tags', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids, add: [], remove: ['sel_one'] }) });
  }, ids);
});

test('sort menu: more orders - file size both ways, number of tags, random (the same shuffle on a refresh)', async ({ page }) => {
  await page.goto('/');
  // Nothing pinned as new (an earlier test may have moved "seen up to" on the server).
  await setSettings(page, { seenAt: Date.now() });
  await page.reload();
  await expect(page.getByText(/^26 files/)).toBeVisible();
  const sizes = () =>
    page.evaluate(async () => {
      const url = new URL(location.href);
      const sort = url.searchParams.get('sort') ?? '';
      const r = await (await fetch('/api/search?limit=26&q=' + encodeURIComponent(sort ? 'sort:' + sort : ''))).json();
      const files = (await (await fetch('/api/files?ids=' + r.ids.join(','))).json()).files as { id: number; size: number }[];
      const by = new Map(files.map((f) => [f.id, f.size]));
      return (r.ids as number[]).map((id) => by.get(id)!);
    });
  await page.getByRole('button', { name: 'Filters' }).click();
  await page.getByRole('button', { name: /^Sort by/ }).click();
  await page.getByRole('button', { name: /^File size/ }).click();
  await page.getByRole('button', { name: /^Largest first/ }).click();
  await expect(page).toHaveURL(/sort=size/);
  await expect(page.getByRole('button', { name: /^Sort by/ })).toContainText('Largest first');
  const desc = await sizes();
  expect(desc).toEqual([...desc].sort((a, b) => b - a));
  // The grid shows that order: the first tile is the largest file.
  const first = Number(await page.locator('.tile[data-i="0"]').getAttribute('data-id'));
  const largest = await page.evaluate(async () => (await (await fetch('/api/search?limit=1&q=sort:size')).json()).ids[0]);
  expect(first).toBe(largest);
  await page.getByRole('button', { name: /^Sort by/ }).click();
  await page.getByRole('button', { name: /^File size/ }).click();
  await page.getByRole('button', { name: /^Smallest first/ }).click();
  await expect(page).toHaveURL(/sort=size_asc/);
  const asc = await sizes();
  expect(asc).toEqual([...asc].sort((a, b) => a - b));
  // Number of tags is offered too.
  await page.getByRole('button', { name: /^Sort by/ }).click();
  await expect(page.getByRole('button', { name: /^Number of tags/ })).toBeVisible();
  await page.getByRole('button', { name: /^Random/ }).click(); // no directions: applied at once
  await expect(page).toHaveURL(/sort=random/);
  await expect(page.getByRole('button', { name: /^Sort by/ })).toHaveAttribute('data-dir', '');
  await page.keyboard.press('Escape');
  const order = () => page.locator('.tile').evaluateAll((els) => els.slice(0, 12).map((el) => el.getAttribute('data-id')));
  await expect.poll(async () => (await order()).filter(Boolean).length).toBe(12);
  const before = await order();
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange'))); // a check for new files, no change
  await page.waitForTimeout(300);
  expect(await order()).toEqual(before);
});

test('settings: sections - a list on phones (each opens with a back link), side by side on wide screens; listed in the menu', async ({ page }) => {
  await page.goto('/settings');
  const nav = page.getByRole('navigation', { name: 'Settings sections' });
  await expect(nav.getByRole('button')).toHaveCount(11);
  const wide = (page.viewportSize()?.width ?? 0) >= 900;
  if (wide) {
    // The first section shows beside the list.
    await expect(page.getByRole('heading', { name: 'Media', exact: true })).toBeVisible();
    await nav.getByRole('button', { name: /^Backups/ }).click();
    await expect(page).toHaveURL(/\/settings\/backups$/);
    await expect(nav).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Backups' })).toBeVisible();
  } else {
    await expect(page.getByRole('heading', { name: 'Media', exact: true })).toHaveCount(0); // just the list
    await nav.getByRole('button', { name: /^Downloads/ }).click();
    await expect(page).toHaveURL(/\/settings\/downloads$/);
    await expect(nav).toHaveCount(0);
    await expect(page.getByLabel('Skip videos larger than (MB)')).toBeVisible();
    await page.getByRole('button', { name: 'Settings', exact: true }).click(); // the back link
    await expect(nav).toBeVisible();
  }
  // The menu lists the sections under Settings.
  await page.getByRole('button', { name: 'Menu' }).click();
  await unfold(page, 'settings');
  await page.getByRole('navigation').getByRole('button', { name: 'Notifications', exact: true }).click();
  await expect(page).toHaveURL(/\/settings\/notifications$/);
  await expect(page.getByRole('heading', { name: 'Notifications' })).toBeVisible();
});

test('viewer: the next still image is decoded in the background first (its slide shows the thumbnail until then)', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-chromium', 'one run is enough');
  await page.goto('/?q=system:type%3Dimage');
  await expect(page.locator('.tile[data-i="1"]')).toBeVisible();
  // Hold back the files (originals) for a moment: the next slide must wait for its decode.
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  await page.route('**/files/**', async (route) => {
    await gate;
    await route.continue();
  });
  await page.locator('.tile[data-i="0"]').click();
  const nextImg = page.locator('.viewer .slide[data-slot="2"] img:not(.under)');
  await expect(nextImg).toHaveCount(1);
  expect(await nextImg.getAttribute('src')).toMatch(/^data:/); // not until decoded (a transparent pixel): the thumbnail shows
  await expect(page.locator('.viewer .slide[data-slot="2"] img.under')).toHaveAttribute('src', /thumbs/); // (under it, until it has faded in)
  release();
  await expect(nextImg).toHaveAttribute('src', /\/files\//); // decoded: the full picture
  await page.unroute('**/files/**');
});

test('startup: a repeat visit shows the app at once, even when the server is slow to answer', async ({ page }) => {
  await page.goto('/'); // first visit: the session and settings are kept on this device
  await expect(page.getByText(/^26 files/)).toBeVisible();
  const slow = async (route: import('@playwright/test').Route) => {
    await new Promise((r) => setTimeout(r, 2500));
    await route.continue();
  };
  await page.route('**/api/session', slow);
  await page.route('**/api/settings', slow);
  const t0 = Date.now();
  await page.reload();
  await expect(page.locator('.topbar')).toBeVisible({ timeout: 1500 }); // not waiting on the server
  expect(Date.now() - t0).toBeLessThan(2500);
  await expect(page.locator('#splash')).toHaveCount(0);
  await expect(page.getByText(/^26 files/)).toBeVisible({ timeout: 8000 }); // the library once the settings are read
  await page.unroute('**/api/session');
  await page.unroute('**/api/settings');
});

test('viewer: a big image shows at the screen\'s size; zooming in switches to the full size', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-chromium', 'one run is enough');
  await page.goto('/?q=' + encodeURIComponent('system:width>3000'));
  await page.locator('.tile').first().click();
  const img = page.locator('.viewer .slide[data-slot="1"] img:not(.under)');
  await expect(img).toHaveAttribute('src', /[?&]size=\d+/); // a screen-sized copy
  const box = (await page.locator('.stage').boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2); // a click zooms in (to 100 %)
  await expect(img).not.toHaveAttribute('src', /[?&]size=/); // the original, once decoded
});

// The test pictures are color-shifted copies of one pattern: alike pairs (as color variants).
test('duplicates: compare a pair (flip, side by side), keep one and undo, keep both with keys and undo', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('vitrine.dupeLevel', '6')); // (Very similar: the test library has no exact copies)
  const list = () => page.evaluate(() => fetch('/api/dupes?max=6&limit=100').then((r) => r.json()));
  await expect.poll(async () => (await list()).total).toBeGreaterThan(1);
  const before = await list();
  const first = before.pairs[0];
  await page.goto('/duplicates');
  await expect(page.getByRole('heading', { name: 'Duplicates' })).toBeVisible();
  await expect(page.getByText(`${before.total} to check`)).toBeVisible();
  await expect(page.getByText(/The colors differ/)).toBeVisible();

  // Flip: one picture at a time, a tap switches.
  await page.getByRole('tab', { name: 'Flip' }).click();
  const visible = page.locator('.layer:not(.hidden) img');
  await expect(visible).toHaveAttribute('alt', 'File A');
  await page.getByRole('button', { name: /Switch between A and B/ }).click();
  await expect(visible).toHaveAttribute('alt', 'File B');
  // Side by side: both.
  await page.getByRole('tab', { name: 'Side by side' }).click();
  await expect(page.locator('.stage.side .pane img')).toHaveCount(2);

  // Keep A: B is deleted (with its other pairs); Undo brings it back.
  await expect(page.getByRole('button', { name: 'Undo', exact: true })).toBeDisabled(); // nothing chosen yet
  await page.getByRole('button', { name: 'Keep A' }).click();
  await expect(page.locator('.toast')).toHaveCount(0); // no notice: the Undo button holds the last choice
  await expect.poll(async () => (await list()).pairs.some((p: { a: { id: number }; b: { id: number } }) => p.a.id === first.a.id && p.b.id === first.b.id)).toBe(false);
  await page.getByRole('button', { name: 'Undo: kept A, deleted B' }).click();
  await expect.poll(async () => (await list()).total).toBe(before.total);
  await expect(page.getByText(`${before.total} to check`)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Undo', exact: true })).toBeDisabled();

  // Keys: K keeps both, Z takes it back.
  await page.keyboard.press('k');
  await expect(page.getByRole('button', { name: 'Undo: kept both' })).toBeEnabled();
  await expect(page.getByText(`${before.total - 1} to check`)).toBeVisible();
  await page.keyboard.press('z');
  await expect.poll(async () => (await list()).total).toBe(before.total);

  // Skip: the next pair, the count unchanged on the server.
  await page.getByRole('button', { name: /^Skip/ }).click();
  await expect(page.getByText(`${before.total - 1} to check`)).toBeVisible();
  expect((await list()).total).toBe(before.total);
});

test('duplicates: a picture still loading has a spinner on its pane until it comes', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('vitrine.dupeLevel', '6')); // (Very similar: the test library has no exact copies)
  await page.goto('/');
  const list = () => page.evaluate(() => fetch('/api/dupes?max=6&limit=100').then((r) => r.json()));
  await expect.poll(async () => (await list()).total).toBeGreaterThan(0);
  const a = (await list()).pairs[0].a;
  // File A's picture is held back (a huge image on a slow connection) until released.
  const path = new URL(a.url, page.url()).pathname;
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  await page.route((u) => u.pathname === path, async (route) => {
    await held;
    await route.continue();
  });
  await page.goto('/duplicates');
  await page.getByRole('tab', { name: 'Side by side' }).click();
  const paneA = page.locator('.stage.side .pane').first();
  const paneB = page.locator('.stage.side .pane').nth(1);
  await expect(paneA.getByRole('status', { name: 'Loading' })).toBeVisible();
  await expect(paneB.getByRole('status')).toHaveCount(0); // (B came)
  release();
  await expect(paneA.getByRole('status')).toHaveCount(0);
});

test('duplicates: the menu shows how many wait', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('vitrine.dupeLevel', '6')); // (Very similar: the test library has no exact copies)
  await page.goto('/');
  await page.getByRole('button', { name: 'Menu' }).click();
  await expect(page.locator('#nav-drawer').getByRole('button', { name: /Duplicates \d+/ })).toBeVisible();
  await page.locator('#nav-drawer').getByRole('button', { name: /Duplicates/ }).click();
  await expect(page).toHaveURL(/\/duplicates$/);
});

test('duplicates: "Same picture" shows only pairs whose pictures match exactly', async ({ page }) => {
  const exact = await page.evaluate(() => fetch('/api/dupes?max=0&limit=100').then((r) => r.json()));
  expect(exact.pairs.every((p: { distance: number }) => p.distance === 0)).toBe(true);
  await page.goto('/duplicates');
  await expect(page.getByRole('button', { name: 'How alike' })).toContainText('Same picture'); // the default
  await page.getByRole('button', { name: 'How alike' }).click();
  await page.getByRole('option', { name: /Same picture/ }).click();
  if (exact.total > 0) await expect(page.getByText(`${exact.total} to check`)).toBeVisible();
  else await expect(page.getByRole('heading', { name: 'No duplicates to check' })).toBeVisible();
  // Back to the usual level for the other tests.
  await page.getByRole('button', { name: 'How alike' }).click();
  await page.getByRole('option', { name: /Very similar/ }).click();
});

test('video scrubbing with a mouse never starts a browser drag, even with text selected', async ({ page }, info) => {
  test.skip(info.project.name === 'iphone', 'mouse only');
  await page.goto('/?q=system:type%3Dvideo');
  await page.locator('.tile').nth(0).click();
  const track = page.getByRole('slider', { name: 'Position' });
  await expect(track).toBeVisible();
  const video = page.locator('.viewer .slide[data-slot="1"] video');
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.duration || 0)).toBeGreaterThan(1);
  await page.evaluate(() => {
    (window as unknown as { drags: number }).drags = 0;
    document.addEventListener('dragstart', () => (window as unknown as { drags: number }).drags++, true);
    // Text selected around the player (e.g. by a double-click), which the browser would drag.
    const r = document.createRange();
    r.selectNodeContents(document.querySelector('.viewer')!);
    getSelection()!.removeAllRanges();
    getSelection()!.addRange(r);
  });
  const box = (await track.boundingBox())!;
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + box.width * 0.2, y);
  await page.mouse.down();
  for (let x = 0.2; x <= 0.7; x += 0.05) await page.mouse.move(box.x + box.width * x, y);
  await page.mouse.up();
  expect(await page.evaluate(() => (window as unknown as { drags: number }).drags)).toBe(0);
  expect(await page.evaluate(() => getSelection()!.toString())).toBe('');
  const d = await video.evaluate((v: HTMLVideoElement) => v.duration);
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(d * 0.5);
  await expect(track).toBeFocused();
});

test('settings: FlareSolverr address - saved and checked, a clear error when it does not answer, empty turns it off', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-webkit', 'one run is enough: the address is on the server');
  await page.goto('/settings/sites');
  const box = page.getByRole('textbox', { name: 'FlareSolverr address' });
  await expect(page.getByText(/Not set up/)).toBeVisible();
  await box.fill('http://127.0.0.1:1');
  await page.getByRole('button', { name: 'Save', exact: true }).last().click();
  await expect(page.getByRole('status').filter({ hasText: /didn't answer/ })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Test', exact: true })).toBeVisible(); // saved: now a test button
  // A FlareSolverr that answers (stood in for here).
  await page.route('**/api/flaresolverr', (r) =>
    r.request().method() === 'POST' ? r.fulfill({ json: { url: 'http://127.0.0.1:1', version: '3.3.21' } }) : r.continue(),
  );
  await page.getByRole('button', { name: 'Test', exact: true }).click();
  await expect(page.getByText('Connected to FlareSolverr 3.3.21')).toBeVisible();
  await page.unroute('**/api/flaresolverr');
  // After a reload it's still set; emptied, it's off.
  await page.reload();
  await expect(box).toHaveValue('http://127.0.0.1:1');
  await box.fill('');
  await page.getByRole('button', { name: 'Save', exact: true }).last().click();
  await expect(page.getByText(/Not set up/)).toBeVisible();
  expect((await page.evaluate(() => fetch('/api/flaresolverr').then((r) => r.json()))).url).toBe('');
});

test('details: many sources - their own section, the first few shown, the rest folded (grouped by site)', async ({ page }) => {
  await page.route('**/api/files/*/tags', async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    body.urls = [
      { url: 'https://safebooru.org/index.php?page=post&s=view&id=1', kind: 'post', site: 'safebooru' },
      { url: 'https://a.example.test/video/1/some-title', kind: 'source', site: 'safebooru' },
      { url: 'https://b.example.test/watch/2', kind: 'source', site: 'safebooru' },
      { url: 'https://a.example.test/video/3/another-title', kind: 'source', site: 'safebooru' },
      { url: 'https://c.example.test/v/4', kind: 'source', site: 'safebooru' },
    ];
    await route.fulfill({ response: res, json: body });
  });
  await page.goto('/');
  await page.locator('.tile').nth(3).click();
  await page.getByRole('button', { name: 'Details' }).click();
  await expect(page.getByRole('region', { name: "Where it's from" }).getByRole('link', { name: 'Open the source' })).toHaveCount(0);
  const srcs = page.getByRole('region', { name: 'Sources' });
  // The same rows as "Where it's from": the first three, then "1 more source" opens the rest (the same site's
  // links together, in the order they came); Show fewer folds them again.
  const rows = srcs.locator('li.row');
  await expect(rows).toHaveCount(3);
  await expect(rows.first().locator('.q')).toHaveText('a.example.test');
  await expect(rows.first().locator('.path')).toHaveText('/video/1/some-title');
  if (process.env.SHOTS) await srcs.screenshot({ path: process.env.SHOTS + '/sources-folded-' + test.info().project.name + '.png' });
  await srcs.getByRole('button', { name: '1 more source' }).click();
  await expect(rows.locator('.q')).toHaveText(['a.example.test', 'a.example.test', 'b.example.test', 'c.example.test']);
  await page.waitForTimeout(500);
  if (process.env.SHOTS) await srcs.screenshot({ path: process.env.SHOTS + '/sources-' + test.info().project.name + '.png' });
  await srcs.getByRole('button', { name: 'Show fewer' }).click();
  await expect(rows).toHaveCount(3);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('details: the post page and source links have copy buttons', async ({ page, context }, info) => {
  test.skip(info.project.name !== 'desktop-chromium', 'clipboard reading: Chromium');
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.route('**/api/files/*/tags', async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    body.urls = [
      { url: 'https://safebooru.org/index.php?page=post&s=view&id=1', kind: 'post', site: 'safebooru' },
      { url: 'https://example.test/some_artist/1', kind: 'source', site: 'safebooru' },
      { url: 'https://www.gone.test/post/show/12345', kind: 'post', site: 'gone-site' }, // (a removed site)
    ];
    body.sources = [{ site: 'gone-site', query: 'blue_sky', first_at: Date.now(), downloaded: true }];
    await route.fulfill({ response: res, json: body });
  });
  // Site icons (the server fetches them from the sites: answered here instead).
  const favicon = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  await page.route('**/api/favicon?*', (route) =>
    new URL(route.request().url()).searchParams.get('host') === 'safebooru.org'
      ? route.fulfill({ contentType: 'image/png', body: favicon })
      : route.fulfill({ status: 404, json: { error: 'no icon' } }),
  );
  await page.goto('/');
  await page.locator('.tile').nth(3).click();
  await page.getByRole('button', { name: 'Details' }).click();
  const found = page.getByRole('region', { name: "Where it's from" });
  const srcs = page.getByRole('region', { name: 'Sources' });
  // The post page's row shows its site's icon; the source's site (its own section) has none: the link icon.
  await expect(found.locator('li.row').nth(0).locator('.ic.site img.shown')).toBeVisible();
  // Each row names its site by its address - a removed one's too (from its post link), not its plugin's ID
  // (2026-11-17), the post page's row and the search's under it alike.
  await expect(found.locator('li.row').nth(0).locator('.sub')).toHaveText('safebooru.org');
  await expect(found.locator('li.row').nth(1).locator('.sub')).toHaveText('gone.test');
  await expect(found.locator('li.row').nth(2).locator('.sub')).toContainText('gone.test');
  await expect(found).not.toContainText('gone-site');
  await expect(srcs.locator('.row').nth(0).locator('.ic svg')).toBeVisible();
  await expect(srcs.locator('.row').nth(0).locator('.ic img')).toHaveCount(0);
  await expect(srcs.locator('.unfold')).toHaveCount(0); // (one source: nothing stacked)
  if (process.env.SHOT) await found.screenshot({ path: process.env.SHOT.replace('.png', '-icons.png') });
  await found.getByRole('button', { name: 'Copy the post page link' }).first().click();
  await expect(page.getByText('Copied the post page link')).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('https://safebooru.org/index.php?page=post&s=view&id=1');
  await srcs.getByRole('button', { name: 'Copy the source link' }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('https://example.test/some_artist/1');
  // The links themselves still open the pages.
  await expect(found.getByRole('link', { name: 'Open the post page' }).first()).toHaveAttribute('href', /safebooru\.org/);
  // Open looks and reacts like Copy: the same size, the same hover background.
  const open = srcs.getByRole('link', { name: 'Open the source' });
  const copy = srcs.getByRole('button', { name: 'Copy the source link' });
  const look = (l: typeof open) => l.evaluate((el) => {
    const s = getComputedStyle(el);
    return [el.getBoundingClientRect().width, el.getBoundingClientRect().height, s.borderRadius, s.color, s.backgroundColor].join(' ');
  });
  await open.hover();
  await page.waitForTimeout(250); // the hover fade
  const openHovered = await look(open);
  if (process.env.SHOT) await srcs.screenshot({ path: process.env.SHOT });
  await copy.hover();
  await page.waitForTimeout(250);
  expect(openHovered).toBe(await look(copy));
});

test('viewer: swiping down with the details open closes the viewer on wide screens (the details sheet first on phones)', async ({ page }, info) => {
  await page.goto('/');
  await page.locator('.tile').nth(3).click();
  await expect(page.getByText('4 / 26')).toBeVisible();
  await page.getByRole('button', { name: 'Details' }).click();
  await expect(page.getByRole('complementary', { name: 'Details' })).toBeVisible();
  await page.waitForTimeout(400);
  const box = (await page.locator('.stage').boundingBox())!;
  const x = box.x + box.width / 2;
  const y0 = box.y + box.height * 0.3; // on the picture (not the control bar along the top)
  await page.mouse.move(x, y0);
  await page.mouse.down();
  await page.mouse.move(x, y0 + 100, { steps: 5 });
  await page.mouse.move(x, y0 + 200, { steps: 5 });
  await page.mouse.up();
  if (isPhone(page)) {
    await expect(page.getByRole('complementary', { name: 'Details' })).toHaveCount(0); // the sheet went
    await expect(page.locator('.viewer')).toHaveCount(1);
  } else {
    await expect(page.locator('.viewer')).toHaveCount(0); // closed in one swipe
  }
  void info;
});

test('settings: top spacing is only offered on phones', async ({ page }, info) => {
  test.skip(info.project.name === 'iphone', 'desktop only');
  await page.goto('/settings/viewing');
  await expect(page.getByRole('checkbox', { name: /Start videos muted/ })).toBeVisible();
  await expect(page.getByRole('slider', { name: 'Top spacing' })).toHaveCount(0);
});

test('a press outside the filter menu only closes it (the tile under it does not open)', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible();
  await page.getByRole('button', { name: 'Filters', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Filters' })).toBeVisible();
  if (isPhone(page)) {
    // A sheet: the press lands on the dimmed strip above it (over the top bar - which must not react).
    await page.waitForTimeout(300);
    await page.mouse.click(page.viewportSize()!.width / 2, 10);
    await expect(page.getByRole('navigation', { name: 'Main' })).toHaveCount(0);
  } else {
    const tile = page.locator('.tile').last();
    await tile.scrollIntoViewIfNeeded();
    const box = (await tile.boundingBox())!;
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  }
  await expect(page.getByRole('dialog', { name: 'Filters' })).toHaveCount(0);
  await page.waitForTimeout(500);
  await expect(page.locator('.viewer')).toHaveCount(0); // nothing opened
});

test('settings: a site can be switched off (not offered for downloads, its queue waits) and on again; the built-in one can be removed', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-webkit', 'one run is enough: sites are on the server');
  await page.goto('/settings/sites');
  const site = page.locator('article.site', { has: page.getByRole('heading', { name: 'safebooru.org' }) });
  await rowMenu(page, 'safebooru.org', 'Switch off');
  await expect(site.locator('.status')).toHaveText('Off');
  await expect(page.getByText(/^safebooru\.org is off/)).toBeVisible();
  await page.goto('/downloads');
  await page.getByRole('button', { name: 'Site', exact: true }).click();
  await expect(page.getByRole('menuitemradio', { name: 'safebooru.org' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  const refused = await page.evaluate(async () => (await fetch('/api/downloads', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ site: 'safebooru', query: 'blue_sky', max_posts: 1 }) })).status);
  expect(refused).not.toBe(200);

  await page.goto('/settings/sites');
  await rowMenu(page, 'safebooru.org', 'Switch on');
  await expect(site.locator('.status')).not.toHaveText('Off');
  await page.goto('/downloads');
  await page.getByRole('button', { name: 'Site', exact: true }).click();
  await expect(page.getByRole('menuitemradio', { name: 'safebooru.org' })).toBeVisible();
  await page.keyboard.press('Escape');

  // The built-in site can be removed too (asked first; not done here).
  await page.goto('/settings/sites');
  await rowMenu(page, 'safebooru.org', 'Remove site');
  await expect(page.getByRole('alertdialog', { name: 'Remove safebooru.org?' })).toContainText('Add it again from Add a site');
  await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
});

test('downloads: a whole site folds (its subscriptions) - folded to start with, opened ones remembered on the device', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-webkit', 'one run is enough: subscriptions are on the server');
  await page.goto('/downloads');
  const ids: number[] = await page.evaluate(async () => {
    const out: number[] = [];
    for (const [site, q] of [['test-down', 'list_fold_a'], ['test-slow', 'list_fold_b']]) {
      const r = await fetch('/api/subscriptions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ site, query: q, interval: 604800, initial_max: 0 }) });
      out.push((await r.json()).id);
    }
    return out;
  });
  await page.reload();
  await dlTab(page, 'Subscriptions');
  const card = page.locator('section.card', { has: page.getByRole('heading', { name: 'Subscriptions' }) });
  // Folded to start with (like the groups).
  await expect(card.getByRole('button', { name: 'Unfold test-down.invalid' })).toHaveAttribute('aria-expanded', 'false');
  await expect(card.getByText('list_fold_a')).toHaveCount(0);
  await card.getByRole('button', { name: 'Unfold test-down.invalid' }).click();
  await expect(card.getByText('list_fold_a')).toBeVisible();
  await expect(card.getByText('list_fold_b')).toHaveCount(0); // the other site stays folded
  // Opened: remembered.
  await page.reload();
  await expect(card.getByText('list_fold_a')).toBeVisible();
  await card.getByRole('button', { name: 'Fold test-down.invalid' }).click();
  await expect(card.getByText('list_fold_a')).toHaveCount(0);
  await page.evaluate(async (ids) => {
    for (const id of ids) await fetch(`/api/subscriptions/${id}/remove`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    localStorage.removeItem('vitrine.openSubSites');
  }, ids);
});

test('details: the file ID shows, the same as in the address, with a copy button', async ({ page }) => {
  await page.goto('/');
  const tile = page.locator('.tile').nth(2);
  await expect(tile).toHaveAttribute('data-id', /^\d+$/);
  const id = await tile.getAttribute('data-id');
  await tile.click();
  await page.getByRole('button', { name: 'Details', exact: true }).click();
  const panel = page.getByRole('complementary', { name: 'Details' });
  await expect(panel.locator('dd.id')).toHaveText(id!);
  await expect.poll(() => new URL(page.url()).searchParams.get('f')).toBe(id);
  await expect(panel.getByRole('button', { name: 'Copy the file ID' })).toBeVisible();
});

// Many sites on several engines (faked): the picker lists the engines, each a page of its sites.
async function manySites(page: import('@playwright/test').Page) {
  const extra = [
    ['shimmie_a', 'shimmie-a.invalid', 'shimmie2'],
    ['shimmie_b', 'shimmie-b.invalid', 'shimmie2'],
    ['shimmie_c', 'shimmie-c.invalid', 'shimmie2'],
    ['masto_a', 'masto-a.invalid', 'mastodon'],
    ['html_a', 'html-a.invalid', 'gelbooru-v02-html'],
  ];
  await page.route('**/api/downloads', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = await res.json();
    body.sites = [...body.sites, ...extra.map((x) => x[0])];
    await route.fulfill({ response: res, json: body });
  });
  await page.route('**/api/sites', async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    body.sites = [...body.sites, ...extra.map(([id, site, engine]) => ({ id, site, name: site, engine, fields: [], set: {}, version: '1.0.0' }))];
    await route.fulfill({ response: res, json: body });
  });
}

test('new download: with many sites on several engines, the site menu groups them by engine', async ({ page }) => {
  await manySites(page);
  await page.goto('/downloads');
  const field = page.getByRole('button', { name: 'Site', exact: true });
  await field.click();
  const menu = page.getByRole('menu', { name: 'Site' });
  await expect(menu.getByRole('menuitemradio', { name: /^Shimmie2/ })).toContainText('3 sites');
  await expect(menu.getByRole('menuitemradio', { name: /^masto-a\.invalid/ })).toContainText('Mastodon'); // alone: listed as itself
  await expect(menu.getByRole('menuitemradio', { name: /^Gelbooru 0\.2\b/ }).first()).toHaveAttribute('aria-checked', 'true'); // the current site's engine
  await menu.getByRole('menuitemradio', { name: /^Shimmie2/ }).click();
  await page.getByRole('menu', { name: 'Shimmie2' }).getByRole('menuitemradio', { name: 'shimmie-b.invalid' }).click();
  await expect(field).toHaveText(/shimmie-b\.invalid/);
  await field.click(); // at once, while the last menu is still fading out
  await expect(page.getByRole('menu', { name: 'Site' }).getByRole('menuitemradio', { name: /^Shimmie2/ })).toContainText('shimmie-b.invalid');
  await page.keyboard.press('Escape');
});

test('duplicates: two videos play in step, one bar scrubs both, flipping keeps the moment', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('vitrine.dupeLevel', '6')); // (Very similar: the test library has no exact copies)
  await page.goto('/');
  const vids = await page.evaluate(async () => {
    const ids = (await (await fetch('/api/search?limit=26&q=')).json()).ids as number[];
    const files = (await (await fetch('/api/files?ids=' + ids.join(','))).json()).files as { mime: string }[];
    return files.filter((f) => f.mime.startsWith('video/')).map((f) => ({ ...f, tags: 0, sites: null }));
  });
  expect(vids.length).toBeGreaterThanOrEqual(2);
  await page.route('**/api/dupes?*', (route) =>
    route.fulfill({ json: { total: 1, pairs: [{ a: vids[0], b: vids[1], distance: 3 }], progress: { checked: 1, total: 1 } } }),
  );
  await page.goto('/duplicates');
  await page.getByRole('tab', { name: 'Side by side' }).click();
  const times = () => page.locator('.stage video').evaluateAll((vs) => vs.map((v) => (v as HTMLVideoElement).currentTime));
  const bar = page.getByRole('slider', { name: 'Position (both videos)' });
  await expect(bar).toBeVisible();
  await expect.poll(async () => (await times())[0]).toBeGreaterThan(0.5); // playing
  await expect.poll(() => times().then(([p, q]) => Math.abs(p - q) < 0.3)).toBe(true); // in step

  // Scrubbing moves both.
  await bar.fill('4');
  await expect.poll(async () => (await times()).every((t) => Math.abs(t - 4) < 0.6)).toBe(true);
  // Pause pauses both.
  await page.getByRole('button', { name: 'Pause both' }).click();
  await expect.poll(() => page.locator('.stage video').evaluateAll((vs) => vs.every((v) => (v as HTMLVideoElement).paused))).toBe(true);
  await page.getByRole('button', { name: 'Play both' }).click();

  // Flip: the hidden one keeps up.
  await page.getByRole('tab', { name: 'Flip' }).click();
  // (flip makes new video elements: they join at the moment on show, then keep in step - read once a second after
  // the flip, a busy machine sometimes caught them still settling)
  await expect.poll(() => times().then(([p, q]) => Math.abs(p - q) < 0.3), { timeout: 6000 }).toBe(true);
});

test('duplicates: on a slow connection both videos still play, together, with nothing pressed (the slower one froze, seeking every frame)', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-chromium', 'a throttled network: Chrome only');
  test.setTimeout(60000);
  await page.addInitScript(() => localStorage.setItem('vitrine.dupeLevel', '6'));
  await page.goto('/');
  const vids = await page.evaluate(async () => {
    const ids = (await (await fetch('/api/search?limit=26&q=')).json()).ids as number[];
    const files = (await (await fetch('/api/files?ids=' + ids.join(','))).json()).files as { mime: string }[];
    return files.filter((f) => f.mime.startsWith('video/')).map((f) => ({ ...f, tags: 0, sites: null }));
  });
  await page.route('**/api/dupes?*', (route) => route.fulfill({ json: { total: 1, pairs: [{ a: vids[0], b: vids[1], distance: 3 }], progress: { checked: 1, total: 1 } } }));
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 150, downloadThroughput: 300_000, uploadThroughput: 300_000 });
  await page.goto('/duplicates');
  await page.getByRole('tab', { name: 'Side by side' }).click();
  const times = () => page.locator('.stage video').evaluateAll((vs) => vs.map((v) => (v as HTMLVideoElement).currentTime));
  await expect.poll(async () => Math.min(...(await times())), { timeout: 40000 }).toBeGreaterThan(1.5); // both moving
  const [x, y] = await times();
  expect(Math.abs(x - y)).toBeLessThan(0.5); // and together
  // Not stuck seeking (its clock moved with each seek, but no picture came).
  let seeking = 0;
  for (let k = 0; k < 10; k++) {
    if (await page.locator('.stage video').evaluateAll((vs) => vs.some((v) => (v as HTMLVideoElement).seeking))) seeking++;
    await page.waitForTimeout(300);
  }
  expect(seeking).toBeLessThanOrEqual(3);
});

test('phones: action sheets sit edge to edge like the details and drag down to close', async ({ page }) => {
  test.skip(test.info().project.name !== 'iphone', 'phones only (wider screens get a menu at the button)');
  await page.goto('/settings/sites');
  await page.getByRole('button', { name: 'More for safebooru.org', exact: true }).click();
  const menu = page.getByRole('menu', { name: 'More for safebooru.org' });
  await expect(menu).toBeVisible();
  await page.waitForTimeout(400); // slid in
  const box = (await menu.boundingBox())!;
  const vw = page.viewportSize()!;
  expect(Math.round(box.x)).toBe(0); // edge to edge
  expect(Math.round(box.width)).toBe(vw.width);
  expect(Math.round(box.y + box.height)).toBe(vw.height); // down to the bottom
  // A short drag springs back; a long one closes it.
  const grab = menu.locator('.grab-zone');
  const g = (await grab.boundingBox())!;
  await page.mouse.move(g.x + g.width / 2, g.y + g.height / 2);
  await page.mouse.down();
  await page.mouse.move(g.x + g.width / 2, g.y + g.height / 2 + 15, { steps: 3 }); // a nudge
  await page.mouse.up();
  await expect(menu).toBeVisible();
  await page.waitForTimeout(300);
  // Dragged nearly off, then flicked back up: it stays.
  await page.mouse.move(g.x + g.width / 2, g.y + g.height / 2);
  await page.mouse.down();
  await page.mouse.move(g.x + g.width / 2, g.y + box.height - 20, { steps: 8 });
  await page.waitForTimeout(150);
  await page.mouse.move(g.x + g.width / 2, g.y + box.height - 110, { steps: 3 });
  await page.mouse.up();
  await page.waitForTimeout(300);
  await expect(menu).toBeVisible();
  expect(Math.abs((await menu.boundingBox())!.y - box.y)).toBeLessThan(2);
  await page.mouse.move(g.x + g.width / 2, g.y + g.height / 2);
  await page.mouse.down();
  await page.mouse.move(g.x + g.width / 2, g.y + 200, { steps: 8 });
  await page.mouse.up();
  await expect(page.getByRole('menu')).toHaveCount(0);
});

test('tag rules: a parent\'s "add children" box stays put above its children, with an Add button; the blacklist has one too', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-webkit', 'one run is enough: tag rules are on the server');
  await page.goto('/tags/rules');
  await page.evaluate(() => fetch('/api/relations', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'parent', action: 'add', from: 'red', to: 'rule_parent' }) }));
  await page.reload();
  const group = page.locator('.group', { hasText: 'rule_parent' });
  await expect(group.locator('.pill')).toHaveCount(1);
  const box = group.getByRole('combobox', { name: 'Add a child to rule_parent' });
  const add = group.getByRole('button', { name: 'Add', exact: true });
  await expect(add).toBeDisabled(); // nothing typed
  await page.waitForTimeout(400); // (the lists slide in after loading)
  const y0 = (await box.boundingBox())!.y;
  await box.fill('blue_sky landscape');
  await add.click();
  await expect(group.locator('.pill')).toHaveCount(3);
  await expect(box).toHaveValue('');
  expect((await box.boundingBox())!.y).toBe(y0); // still in the same place
  for (const c of ['red', 'blue_sky', 'landscape']) await group.getByRole('button', { name: `Remove ${c} from rule_parent` }).click();
  await expect(page.locator('.group', { hasText: 'rule_parent' })).toHaveCount(0);

  // The blacklist: an Add button beside its box.
  const panel = page.locator('.blacklist');
  await panel.getByRole('combobox', { name: 'Add to the blacklist' }).fill('nothing_like_this');
  await panel.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(panel.locator('.pill')).toHaveCount(1);
  await panel.getByRole('button', { name: 'Remove nothing_like_this from the blacklist' }).click();
  await expect(panel.locator('.pill')).toHaveCount(0);
});

test('settings: a change made just before leaving the page is still saved', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-webkit', 'one run is enough: settings are on the server');
  await page.goto('/settings/viewing');
  const muted = page.getByRole('checkbox', { name: /Start videos muted/ });
  await expect(muted).not.toBeChecked();
  await muted.check();
  await page.reload(); // at once - before the usual short wait to group changes
  await expect.poll(async () => (await page.evaluate(async () => (await fetch('/api/settings')).json())).startMuted).toBe(true);
  await setSettings(page, { startMuted: false });
});

test('video sound: double-tap the middle toggles it; a volume slider (where the browser allows) remembers the level on this device', async ({ page }) => {
  await page.goto('/');
  await setSettings(page, { startMuted: true }); // (videos start muted with the setting on: toggled from there)
  await page.goto('/?q=system:type%3Dvideo%20system:has_audio');
  await page.locator('.tile').first().click();
  const video = page.locator('.viewer video');
  await expect(video).toHaveCount(1);
  const muted = () => video.evaluate((v: HTMLVideoElement) => v.muted);
  await expect.poll(muted).toBe(true); // starts muted (the setting)
  const box = (await page.locator('.stage').boundingBox())!;
  const mouseUI = test.info().project.name !== 'iphone';
  // Touch: double-tap the middle; a mouse: M (a click plays/pauses there).
  const toggleSound = () => (mouseUI ? page.keyboard.press('m') : page.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 2));
  await toggleSound();
  await expect.poll(muted).toBe(false);
  if (!mouseUI) await expect(page.locator('.flash.mid svg')).toBeVisible(); // (the text is for screen readers)
  await page.waitForTimeout(400);
  await toggleSound();
  await expect.poll(muted).toBe(true);

  const settable = await page.evaluate(() => {
    const v = document.createElement('video');
    v.volume = 0.5;
    return v.volume === 0.5;
  });
  const slider = page.getByRole('slider', { name: 'Volume' });
  if (!settable || isPhone(page)) {
    await setSettings(page, { startMuted: false });
    if (isPhone(page)) {
      await expect(slider).toBeHidden(); // phones: the volume buttons
      return;
    }
    await expect(slider).toHaveCount(0); // iOS: the hardware buttons decide
    return;
  }
  await page.getByRole('button', { name: 'Unmute' }).hover();
  await slider.fill('0.3');
  await expect.poll(muted).toBe(false); // moving it turns the sound on
  expect(await video.evaluate((v: HTMLVideoElement) => v.volume)).toBeCloseTo(0.3, 2);
  // Muted and unmuted again: back to that level; also on the next video / after a reload.
  await page.getByRole('button', { name: 'Mute' }).click();
  await page.getByRole('button', { name: 'Unmute' }).click();
  expect(await video.evaluate((v: HTMLVideoElement) => v.volume)).toBeCloseTo(0.3, 2);
  await page.reload();
  await expect(page.locator('.viewer video')).toHaveCount(1);
  await page.getByRole('button', { name: 'Unmute' }).click();
  expect(await page.locator('.viewer video').evaluate((v: HTMLVideoElement) => v.volume)).toBeCloseTo(0.3, 2);
  await page.evaluate(() => localStorage.removeItem('vitrine.volume'));
  await setSettings(page, { startMuted: false });
});

test('phones: the fast scroller moves to the side the thumb scrolls on', async ({ page }) => {
  test.skip(test.info().project.name !== 'iphone', 'phones only');
  await page.setViewportSize({ width: 393, height: 430 }); // a short window: the scroller shows
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible();
  const fast = page.locator('.fast');
  await expect(fast).toBeAttached();
  // A tap on that side of the grid (it opens the file there; closed again).
  const touch = async (side: 'left' | 'right') => {
    const r = (await page.locator('#grid-scroller').boundingBox())!;
    await page.touchscreen.tap(side === 'left' ? r.x + 40 : r.x + r.width - 80, r.y + r.height - 100); // (on a tile: the top is under the bars)
    await page.getByRole('button', { name: 'Close' }).click();
    await expect(page.locator('.viewer')).toHaveCount(0);
  };
  await expect(fast).not.toHaveClass(/left/); // on the right to begin with
  await touch('left');
  await expect(fast).toHaveClass(/left/);
  const box = (await fast.boundingBox())!;
  expect(Math.round(box.x)).toBeLessThan(5); // against the left edge
  await touch('right');
  await expect(fast).not.toHaveClass(/left/);
});

test('phones: tapping a suggestion picks it and keeps the keyboard up (the box keeps focus)', async ({ page }) => {
  test.skip(test.info().project.name !== 'iphone', 'touch');
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible();
  const input = page.locator('.field input');
  await input.tap();
  await input.pressSequentially('blue_s');
  const option = page.getByRole('option', { name: /blue_sky/ });
  await expect(option).toBeVisible();
  const b = (await option.boundingBox())!;
  await page.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2);
  await expect(page.locator('.chip')).toHaveText(/blue_sky/);
  await expect(page.getByText(/^4 files/)).toBeVisible();
  expect(await input.evaluate((el) => el === document.activeElement)).toBe(true);
});

test('a tag added to the search from the details: the search line shows its end (the new chip, the typing box)', async ({ page }) => {
  test.skip(test.info().project.name !== 'iphone', 'a narrow search line');
  await page.goto('/?q=blue_sky%20-nothing_like_aaaa%20-nothing_like_bbbb%20-nothing_like_cccc');
  await expect(page.getByText(/^4 files/)).toBeVisible();
  const chips = page.locator('.bar .chips');
  await chips.evaluate((el) => (el.scrollLeft = 0)); // looking at the start
  await page.locator('.tile').first().click();
  await page.getByRole('button', { name: 'Details', exact: true }).click();
  const panel = page.getByRole('complementary', { name: 'Details' });
  await panel.getByRole('button', { name: 'landscape', exact: true }).click();
  await page.getByRole('menu').getByRole('menuitem', { name: 'Add to search' }).click();
  await expect(page).toHaveURL(/landscape/);
  await expect
    .poll(() => chips.evaluate((el) => Math.round(el.scrollWidth - el.clientWidth - el.scrollLeft)))
    .toBeLessThanOrEqual(1);
});

// Selecting a saved search left the line at its start; only a search with more chips than before followed.
for (const from of ['/', '/?q=-one_there_before%20-another_there_before%20-a_third_there_before%20-a_fourth_there_before']) {
  test(`a saved search picked from ${from === '/' ? 'an empty search' : 'a longer one'}: the search line shows its end`, async ({ page }) => {
    test.skip(test.info().project.name !== 'iphone', 'a narrow search line');
    const query = 'blue_sky -nothing_like_aaaa -nothing_like_bbbb -nothing_like_cccc';
    await page.route('**/api/saved*', (r) =>
      r.request().method() === 'GET' ? r.fulfill({ json: { saved: [{ id: 904, name: 'Long one', query, sort: '', count: 4 }] } }) : r.continue(),
    );
    await page.goto(from);
    await page.getByRole('button', { name: /^Saved searches/ }).click();
    await page.getByRole('dialog', { name: 'Saved searches' }).getByText('Long one').click();
    await expect(page).toHaveURL(/nothing_like_cccc/);
    await expect
      .poll(() => page.locator('.bar .chips').evaluate((el) => Math.round(el.scrollWidth - el.clientWidth - el.scrollLeft)))
      .toBeLessThanOrEqual(1);
    expect(await page.locator('.bar .chips').evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
  });
}

// The more was typed in the search bar, the bigger the padding at the end got.
test('typing a long word: the room after it stays the same, and none of it is cut off', async ({ page }) => {
  test.skip(test.info().project.name !== 'iphone', 'a narrow search line');
  await page.goto('/');
  const box = page.locator('.bar .chips input');
  await box.fill('some_long_tag_name_'.repeat(8));
  const room = await box.evaluate((el: HTMLInputElement) => {
    const s = document.createElement('span');
    s.style.cssText = 'position:absolute;white-space:pre';
    s.style.font = getComputedStyle(el).font;
    s.textContent = el.value;
    document.body.append(s);
    const w = s.getBoundingClientRect().width;
    s.remove();
    return { room: el.clientWidth - w, cut: el.scrollWidth - el.clientWidth };
  });
  expect(room.room).toBeLessThanOrEqual(14);
  expect(room.cut).toBeLessThanOrEqual(0);
});

// Files arrived while the viewer was open, and go in once the grid is quiet - just as a tag from the details is being
// searched: that took the search it was still waiting for with it, the chip there and the old files under it.
test('a tag added to the search while files are waiting to come in: its search still runs to the end', async ({ page }) => {
  const arrive = await arriveTwo(page);
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible();
  const want = await page.evaluate(() => fetch('/api/search?limit=1&q=landscape').then((r) => r.json()));
  expect(want.total).toBeLessThan(26);
  await page.locator(`.tile[data-id="${want.ids[0]}"]`).click();
  await page.getByRole('button', { name: 'Details', exact: true }).click();
  const panel = page.getByRole('complementary', { name: 'Details' });
  await arrive(false); // (the viewer is open: they wait)
  await page.route('**/api/search?*landscape*', async (route) => {
    await new Promise((r) => setTimeout(r, 1500)); // a search that takes a moment
    await route.fallback();
  });
  await panel.getByRole('button', { name: 'landscape', exact: true }).click();
  await page.getByRole('menu').getByRole('menuitem', { name: 'Add to search' }).click();
  await expect(page).toHaveURL(/landscape/);
  await expect(page.locator('.bar .chip', { hasText: 'landscape' })).toBeVisible();
  await expect(page.getByText(new RegExp(`^${want.total} files?`))).toBeVisible({ timeout: 5000 });
  await page.waitForTimeout(1000);
  await expect(page.getByText(new RegExp(`^${want.total} files?`))).toBeVisible();
});

test('grid: a thumbnail still on its way shows a spinner after a moment; one that failed is asked again', async ({ page }) => {
  let failed = false;
  let release: () => void = () => {};
  const held = new Promise<void>((r) => (release = r));
  await page.route('**/thumbs/**', async (route) => {
    if (!failed) {
      failed = true;
      return route.fulfill({ status: 503, body: '' }); // the first one fails once
    }
    await held; // the rest wait
    await route.continue();
  });
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible();
  const waiting = page.locator('.tile .waiting').first();
  await expect.poll(() => waiting.evaluate((el) => getComputedStyle(el).opacity)).toBe('1'); // after half a second
  release();
  await expect.poll(() => page.locator('.tile img:not(.in)').count(), { timeout: 10_000 }).toBe(0); // all in, the failed one too
  await expect(page.locator('.tile .waiting').first()).toBeHidden();
});

test('phones: suggestions never reach under the keyboard (and the bar iOS puts above it)', async ({ page }) => {
  test.skip(test.info().project.name !== 'iphone', 'an on-screen keyboard');
  // The keyboard up: the visible part of the page ends 360 px down.
  await page.addInitScript(() => {
    const fake = { height: 360, offsetTop: 0, width: innerWidth, addEventListener() {}, removeEventListener() {} };
    Object.defineProperty(window, 'visualViewport', { get: () => fake });
  });
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible();
  const input = page.locator('.field input');
  await input.tap();
  await input.pressSequentially('b');
  const list = page.getByRole('listbox');
  await expect(list).toBeVisible();
  const top = (await list.boundingBox())!.y;
  const max = await list.evaluate((el) => parseFloat(getComputedStyle(el).maxHeight));
  expect(top + max).toBeLessThanOrEqual(360 - 8 + 1);
});

test('phones: a zoomed picture keeps gliding after a flick, then stops', async ({ page }) => {
  test.skip(test.info().project.name !== 'iphone', 'touch');
  await page.goto('/?q=system:type%3Dimage');
  await page.locator('.tile').first().click();
  const box = (await page.locator('.stage').boundingBox())!;
  await page.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 2);
  await expect.poll(() => imageScale(page)).toBeGreaterThan(1.5);
  await page.waitForTimeout(400); // the zoom animation done
  const tx = () =>
    page.locator('.viewer .slide[data-slot="1"] img:not(.under)').evaluate((img) => new DOMMatrix(getComputedStyle(img).transform).e);
  // A quick flick to the right with one finger.
  await page.locator('.stage').evaluate(async (stage) => {
    const r = stage.getBoundingClientRect();
    const y = r.top + r.height / 2;
    const fire = (type: string, x: number) =>
      stage.dispatchEvent(new PointerEvent(type, { pointerId: 21, pointerType: 'touch', clientX: x, clientY: y, button: 0, bubbles: true }));
    const x0 = r.left + r.width / 2 - 60;
    fire('pointerdown', x0);
    for (let i = 1; i <= 6; i++) {
      await new Promise((res) => setTimeout(res, 16));
      fire('pointermove', x0 + i * 12);
    }
    fire('pointerup', x0 + 72);
  });
  const atRelease = await tx();
  await page.waitForTimeout(300);
  const later = await tx();
  expect(later).toBeGreaterThan(atRelease + 5); // still moving after the finger left
  await page.waitForTimeout(1500);
  const settled = await tx();
  await page.waitForTimeout(300);
  expect(await tx()).toBeCloseTo(settled, 0); // and it stops
});

test('pinching smaller than the fit gives a little, then springs back', async ({ page }) => {
  test.skip(test.info().project.name !== 'iphone', 'touch');
  await page.goto('/?q=system:type%3Dimage');
  await page.locator('.tile').first().click();
  await expect(page.locator('.viewer .slide[data-slot="1"] img:not(.under)')).toBeVisible();
  const stage = page.locator('.stage');
  const pinch = (from: number, to: number, up: boolean) =>
    stage.evaluate(
      (el, [from, to, up]) => {
        const r = el.getBoundingClientRect();
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const fire = (type: string, id: number, x: number) =>
          el.dispatchEvent(new PointerEvent(type, { pointerId: id, pointerType: 'touch', clientX: x, clientY: cy, button: 0, bubbles: true }));
        fire('pointerdown', 31, cx - (from as number));
        fire('pointerdown', 32, cx + (from as number));
        for (let d = from as number; d >= (to as number); d -= 10) {
          fire('pointermove', 31, cx - d);
          fire('pointermove', 32, cx + d);
        }
        if (up) {
          fire('pointerup', 31, cx - (to as number));
          fire('pointerup', 32, cx + (to as number));
        }
      },
      [from, to, up] as const,
    );
  await pinch(120, 40, false); // fingers together: smaller than fitted, with resistance
  const squeezed = await imageScale(page);
  expect(squeezed).toBeLessThan(1);
  expect(squeezed).toBeGreaterThan(0.5); // resistance: not a third of the size
  await stage.evaluate((el) => {
    const r = el.getBoundingClientRect();
    for (const id of [31, 32])
      el.dispatchEvent(new PointerEvent('pointerup', { pointerId: id, pointerType: 'touch', clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0, bubbles: true }));
  });
  await expect.poll(() => imageScale(page)).toBe(1); // sprung back
});

test('video scrub bar: pressed, it shows no focus outline (Tab still does)', async ({ page }) => {
  await page.goto('/?q=system:type%3Dvideo');
  await page.locator('.tile').first().click();
  const track = page.getByRole('slider', { name: 'Position' });
  await expect(track).toBeVisible();
  const b = (await track.boundingBox())!;
  await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
  await expect(track).toBeFocused();
  expect(await track.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe('none');
});

test('a mouse on a zoomed picture: the wheel zooms (down to the fit, not into the next file); the middle button pans without closing', async ({ page }) => {
  test.skip(test.info().project.name === 'iphone', 'a mouse');
  await page.goto('/?q=system:type%3Dimage');
  await page.locator('.tile').nth(1).click();
  await expect(page.getByText(/^2 \//)).toBeVisible();
  const stage = page.locator('.stage');
  const b = (await stage.boundingBox())!;
  const cx = b.x + b.width / 2;
  const cy = b.y + b.height / 2;
  await page.mouse.click(cx, cy); // zoom to 100 %
  await expect.poll(() => imageScale(page)).toBeGreaterThan(1);
  await page.waitForTimeout(300);
  const at100 = await imageScale(page);
  await page.mouse.wheel(0, -200); // in
  await expect.poll(() => imageScale(page)).toBeGreaterThan(at100);

  // Middle button held: pans, and doesn't close.
  const tx = () => page.locator('.viewer .slide[data-slot="1"] img:not(.under)').evaluate((img) => new DOMMatrix(getComputedStyle(img).transform).e);
  const before = await tx();
  await page.mouse.move(cx, cy);
  await page.mouse.down({ button: 'middle' });
  await page.mouse.move(cx + 80, cy, { steps: 4 });
  await page.mouse.up({ button: 'middle' });
  expect(Math.abs((await tx()) - before)).toBeGreaterThan(20);
  await expect(page.locator('.viewer')).toBeVisible();

  // Wheel out to the fit, and on: still this file.
  for (let i = 0; i < 12; i++) await page.mouse.wheel(0, 400);
  await expect.poll(() => imageScale(page)).toBe(1);
  await expect(page.getByText(/^2 \//)).toBeVisible();
  // After a rest the wheel moves between files again.
  await page.waitForTimeout(600);
  await page.mouse.wheel(0, 200);
  await expect(page.getByText(/^3 \//)).toBeVisible();
  // Not zoomed: a middle click closes.
  await page.mouse.click(cx, cy, { button: 'middle' });
  await expect(page.locator('.viewer')).toHaveCount(0);
});

test('pinching near an edge: the picture follows the fingers smoothly, then settles inside the edges', async ({ page }) => {
  test.skip(test.info().project.name !== 'iphone', 'touch');
  await page.goto('/?q=system:type%3Dimage');
  await page.locator('.tile').first().click();
  await expect(page.locator('.viewer .slide[data-slot="1"] img:not(.under)')).toBeVisible();
  const stage = page.locator('.stage');
  // Fingers spread around a point near the picture's edge on the side where it
  // leaves bars (it's smaller than the screen there), step by step. After each
  // step: where that point is across the picture (0 = one edge, 1 = the other).
  const spots = await stage.evaluate(async (el) => {
    const r = el.getBoundingClientRect();
    const img = el.querySelector('.slide[data-slot="1"] img:not(.under)') as HTMLImageElement;
    // The picture itself inside the element (it's fitted in, with bars).
    const pic = () => {
      const b = img.getBoundingClientRect();
      const k = Math.min(b.width / img.naturalWidth, b.height / img.naturalHeight);
      const w = img.naturalWidth * k;
      const h = img.naturalHeight * k;
      return { left: b.left + (b.width - w) / 2, top: b.top + (b.height - h) / 2, width: w, height: h };
    };
    const f = pic();
    const vertical = f.height < r.height - 1; // bars above and below
    const at = vertical ? { x: r.left + r.width / 2, y: f.top + 20 } : { x: f.left + 20, y: r.top + r.height / 2 };
    const fire = (type: string, id: number, d: number) =>
      el.dispatchEvent(
        new PointerEvent(type, {
          pointerId: id,
          pointerType: 'touch',
          clientX: vertical ? at.x : at.x + d,
          clientY: vertical ? at.y + d : at.y,
          button: 0,
          bubbles: true,
        }),
      );
    fire('pointerdown', 41, -20);
    fire('pointerdown', 42, 20);
    const out: number[] = [];
    for (let d = 22; d <= 50; d += 2) {
      fire('pointermove', 41, -d);
      fire('pointermove', 42, d);
      await new Promise(requestAnimationFrame); // the page updates after the event
      const b = pic();
      out.push(vertical ? (at.y - b.top) / b.height : (at.x - b.left) / b.width);
    }
    return out;
  });
  // It grows around the fingers: the same spot stays under them all along
  // (held in the middle until it filled the screen, it slid, then jumped).
  for (const spot of spots) expect(spot).toBeCloseTo(spots[0], 2);
  expect(await imageScale(page)).toBeGreaterThan(1.5);
  await stage.evaluate((el) => {
    for (const id of [41, 42]) el.dispatchEvent(new PointerEvent('pointerup', { pointerId: id, pointerType: 'touch', button: 0, bubbles: true }));
  });
  // Let go: back inside the edges - each way, centered if smaller than the
  // screen, else covering it.
  await expect
    .poll(() =>
      page.locator('.viewer .slide[data-slot="1"] img:not(.under)').evaluate((img: HTMLImageElement) => {
        const e = img.getBoundingClientRect();
        const k = Math.min(e.width / img.naturalWidth, e.height / img.naturalHeight);
        const b = { width: img.naturalWidth * k, height: img.naturalHeight * k, left: 0, top: 0 };
        b.left = e.left + (e.width - b.width) / 2;
        b.top = e.top + (e.height - b.height) / 2;
        const s = img.closest('.stage')!.getBoundingClientRect();
        const fits = (lo: number, size: number, slo: number, ssize: number) =>
          size < ssize ? Math.abs(lo + size / 2 - (slo + ssize / 2)) < 1 : lo <= slo + 0.5 && lo + size >= slo + ssize - 0.5;
        return fits(b.left, b.width, s.left, s.width) && fits(b.top, b.height, s.top, s.height);
      }),
    )
    .toBe(true);
});

test('swiping down to close: the controls fade away with the drag', async ({ page }) => {
  test.skip(test.info().project.name !== 'iphone', 'touch');
  await page.goto('/?q=system:type%3Dvideo');
  await page.locator('.tile').first().click();
  const top = page.locator('.viewer .top');
  const bottom = page.locator('.viewer .bottom');
  await expect(bottom).toBeVisible();
  await expect.poll(() => top.evaluate((el) => getComputedStyle(el).opacity)).toBe('1');
  const stage = page.locator('.stage');
  const drag = (dy: number, upToo: boolean) =>
    stage.evaluate(
      (el, [dy, upToo]) => {
        const r = el.getBoundingClientRect();
        const x = r.left + r.width / 2;
        const y = r.top + r.height / 3;
        const fire = (type: string, py: number) =>
          el.dispatchEvent(new PointerEvent(type, { pointerId: 51, pointerType: 'touch', clientX: x, clientY: py, button: 0, bubbles: true }));
        fire('pointerdown', y);
        for (let d = 0; d <= (dy as number); d += 10) fire('pointermove', y + d);
        if (upToo) fire('pointerup', y);
      },
      [dy, upToo] as const,
    );
  await drag(200, false); // held well down: the controls are gone
  await expect.poll(() => top.evaluate((el) => Number(getComputedStyle(el).opacity))).toBeLessThan(0.05);
  await expect.poll(() => bottom.evaluate((el) => Number(getComputedStyle(el).opacity))).toBeLessThan(0.05);
  await stage.evaluate((el) => {
    const r = el.getBoundingClientRect();
    // back up before letting go: it stays open, the controls come back
    for (let d = 200; d >= 0; d -= 20)
      el.dispatchEvent(new PointerEvent('pointermove', { pointerId: 51, pointerType: 'touch', clientX: r.left + r.width / 2, clientY: r.top + r.height / 3 + d, button: 0, bubbles: true }));
    el.dispatchEvent(new PointerEvent('pointerup', { pointerId: 51, pointerType: 'touch', clientX: r.left + r.width / 2, clientY: r.top + r.height / 3, button: 0, bubbles: true }));
  });
  await expect(page.locator('.viewer')).toBeVisible();
  await expect.poll(() => top.evaluate((el) => getComputedStyle(el).opacity)).toBe('1');
});

test("the grid behind the viewer follows the file being viewed - closing doesn't jump", async ({ page }) => {
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible();
  const grid = page.locator('#grid-scroller');
  await page.locator('.tile[data-i="0"]').click();
  await expect(page.locator('.viewer')).toBeVisible();
  for (let i = 0; i < 25; i++) await page.keyboard.press('ArrowRight');
  await expect(page.getByText('26 / 26', { exact: true })).toBeVisible();
  // Still open: the last file's tile is already on screen behind it.
  await expect
    .poll(() =>
      grid.evaluate((el) => {
        const t = el.querySelector('.tile[data-i="25"]');
        if (!t) return false;
        const a = t.getBoundingClientRect();
        const b = el.getBoundingClientRect();
        return a.top >= b.top - 1 && a.bottom <= b.bottom + 1;
      }),
    )
    .toBe(true);
  const before = await grid.evaluate((el) => el.scrollTop);
  if (isPhone(page)) expect(before).toBeGreaterThan(0); // (on desktop all 26 fit)
  await page.keyboard.press('Escape');
  await expect(page.locator('.viewer')).toHaveCount(0);
  expect(await grid.evaluate((el) => el.scrollTop)).toBe(before); // no jump on closing
});

test('opening a file: the controls fade in once, above the opening animation (never covered by it)', async ({ page }) => {
  await page.goto('/?q=system:type%3Dimage');
  await expect(page.locator('.tile img.in').first()).toBeVisible();
  // Every frame from the tap on: the controls' opacity only ever goes up, and
  // while the animation runs, what's drawn at the close button is the button.
  const { seen, covered } = await page.evaluate(async () => {
    const out: number[] = [];
    const covered: string[] = [];
    (document.querySelector('.tile') as HTMLElement).click();
    const t0 = performance.now();
    while (performance.now() - t0 < 700) {
      await new Promise(requestAnimationFrame);
      const top = document.querySelector('.viewer .top');
      if (top) out.push(Number(getComputedStyle(top).opacity));
      const layer = document.querySelector<HTMLElement>('.hero-layer');
      const close = document.querySelector('.viewer .top button');
      if (layer && close) {
        layer.style.pointerEvents = 'auto'; // so the hit test sees it (it ignores pointer-events: none)
        const b = close.getBoundingClientRect();
        const at = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
        layer.style.pointerEvents = '';
        if (!close.contains(at)) covered.push(String((at as HTMLElement)?.className));
      }
    }
    return { seen: out, covered };
  });
  expect(covered).toEqual([]);
  expect(seen.length).toBeGreaterThan(5);
  expect(seen[0]).toBeLessThan(0.5);
  for (let i = 1; i < seen.length; i++) expect(seen[i]).toBeGreaterThanOrEqual(seen[i - 1] - 0.001);
  expect(seen[seen.length - 1]).toBe(1);
});

test('sidebar: the hover moves at once from item to item (never two lit, no fade)', async ({ page }) => {
  test.skip(test.info().project.name === 'iphone', 'a mouse');
  await page.goto('/');
  await page.getByRole('button', { name: 'Menu' }).click();
  const tabs = page.locator('#nav-drawer .tab:not(.active)');
  await expect(tabs.nth(1)).toBeVisible();
  await page.waitForTimeout(300); // the drawer slides in
  const a = (await tabs.nth(0).boundingBox())!;
  const b = (await tabs.nth(1).boundingBox())!;
  await page.mouse.move(a.x + 40, a.y + a.height / 2);
  await page.mouse.move(b.x + 40, b.y + b.height / 2);
  // One frame later (the browser updates hover with the next frame).
  const bg = await tabs.evaluateAll(async (els) => {
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    return els.slice(0, 2).map((e) => getComputedStyle(e).backgroundColor);
  });
  expect(bg[0]).toBe('rgba(0, 0, 0, 0)');
  expect(bg[1]).toBe('rgba(49, 50, 68, 0.5)');
});

test('notices go where their kind is set: Copied on screen (not the bell), a delete with Undo pops up and goes to the bell; each says its kind', async ({ page, context }, info) => {
  test.skip(info.project.name !== 'desktop-chromium', 'clipboard: Chromium; the notices are the same everywhere');
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto('/?q=system:type%3Dimage');
  await clearBell(page);
  await page.reload();
  await page.locator('.tile').nth(5).click();
  await page.getByRole('button', { name: 'Details' }).click();
  await page.getByRole('button', { name: 'Copy the file ID' }).click();
  // Copied: on screen a moment (its default), not to the bell.
  await expect(page.locator('.toast.done', { hasText: 'Copied the file ID' })).toBeVisible();
  // Delete is in the details now (not among the viewer's buttons), and asks first.
  await expect(page.locator('.viewer .top').getByRole('button', { name: 'Delete' })).toHaveCount(0);
  await page.locator('.viewer').getByRole('button', { name: 'Delete file' }).click();
  await expect(page.getByRole('alertdialog', { name: 'Delete this file?' }).locator('.thumbs img')).toHaveCount(1);
  await confirmIn(page, 'Delete');
  // With Undo: it pops up (a bin) - and goes to the bell (its default).
  const removed = page.locator('.toast.removed', { hasText: 'to the trash' });
  await expect(removed.locator('.badge svg')).toBeVisible();
  await removed.getByRole('button', { name: 'Undo' }).click(); // (the file comes back: covered by the delete tests)
  await expect(removed).toHaveCount(0);
  // (the details, then the viewer: the top bar shows)
  await expect(async () => {
    await page.keyboard.press('Escape');
    await expect(page.locator('.viewer')).toHaveCount(0, { timeout: 500 });
  }).toPass();
  const bell = page.getByRole('button', { name: /^Notifications, \d+ unread$/ });
  await expect(bell).toBeVisible();
  await bell.click();
  const panel = page.getByRole('dialog', { name: 'Notifications' });
  await expect(panel.locator('.row.removed', { hasText: 'to the trash' }).first().locator('.badge svg')).toBeVisible();
  await expect(panel.locator('li', { hasText: 'Copied' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Notifications', exact: true })).toBeVisible(); // (opened: read)
  await panel.getByRole('button', { name: 'Clear' }).click();
  await expect(panel).toHaveCount(0); // (cleared: the menu closes too)
  await page.getByRole('button', { name: 'Notifications', exact: true }).click();
  await expect(panel.getByRole('img', { name: 'No notifications' })).toBeVisible(); // (a quiet check)
});

test('the bell: files that got a blacklisted tag lead to Tags > Rules, Delete them in view and focused', async ({ page }) => {
  // (mocked: a notice of that kind, and files the blacklist matches - nothing is deleted)
  await page.route('**/api/notices', async (r) => {
    if (r.request().method() !== 'GET') return r.continue();
    const res = await r.fetch();
    const body = await res.json();
    body.notices = [...(body.notices ?? []), { id: 999999, at: Date.now(), kind: 'blacklisted', site: 'safebooru.org', tag: 'red' }];
    await r.fulfill({ response: res, json: body });
  });
  await page.route('**/api/blacklist', (r) => (r.request().method() === 'GET' ? r.fulfill({ json: { tags: ['red'] } }) : r.continue()));
  await page.route('**/api/blacklist/matches', (r) => r.fulfill({ json: { total: 2, size: 2000, tags: [{ tag: 'red', files: 2 }] } }));
  await page.goto('/');
  await page.getByRole('button', { name: /^Notifications/ }).click();
  const item = page.getByRole('dialog', { name: 'Notifications' }).locator('li', { hasText: 'blacklisted tag' }).first();
  await item.getByRole('button').click();
  await expect(page).toHaveURL(/\/tags\/rules$/);
  const del = page.getByRole('button', { name: /^Delete them/ });
  await expect(del).toBeFocused();
  await expect(del).toBeInViewport();
  // A tapped push notification (its address: ?focus=...) lands the same way; the address tidied.
  await page.goto('/tags/rules?focus=blacklist-delete');
  await expect(del).toBeFocused();
  await expect(page).toHaveURL(/\/tags\/rules$/);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

// 2026-11-12: every notification leads to the right context within the app.
test('the bell and push notifications lead to what they are about: a subscription\'s new files, a download finished', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-webkit', 'one run is enough');
  const base = { site: 'safebooru', max_posts: 500, site_total: 900, handled: 40, downloaded: 30, already: 2, deleted: 0, skipped: 0, blacklisted: 0, failed: 0, position: 1 };
  const done = { ...base, id: 99501, query: 'bell_done_search', state: 'done', created_at: Date.now() - 60_000, finished_at: Date.now() };
  await page.route('**/api/downloads', async (r) => {
    const res = await r.fetch();
    const body = await res.json();
    body.searches = [...body.searches, done];
    await r.fulfill({ response: res, json: body });
  });
  await page.route('**/api/notices', async (r) => {
    if (r.request().method() !== 'GET') return r.continue();
    const res = await r.fetch();
    const body = await res.json();
    body.notices = [
      ...(body.notices ?? []),
      { id: 999901, at: Date.now() - 2000, kind: 'new', site: 'safebooru.org', query: 'bell_new_sub', subscription: true, new: 3, sub_id: 4242, search_id: 99500 },
      { id: 999902, at: Date.now() - 1000, kind: 'done', site: 'safebooru.org', query: 'bell_done_search', new: 30, search_id: 99501 },
    ];
    await r.fulfill({ response: res, json: body });
  });
  await page.goto('/');
  const bell = page.getByRole('button', { name: /^Notifications/ });
  const panel = page.getByRole('dialog', { name: 'Notifications' });
  // A subscription's new files: on the results page, newest first (the library's own search stays).
  await bell.click();
  await panel.locator('li', { hasText: 'bell_new_sub' }).first().getByRole('button').click();
  await expect(page).toHaveURL(/\/view\?q=system(%3A|:)found_by(%3D|=)4242/);
  // A download finished: its card in History, in view and lit.
  await bell.click();
  await panel.locator('li', { hasText: 'bell_done_search' }).first().getByRole('button').click();
  await expect(page).toHaveURL(/\/downloads$/);
  await expect(page.getByRole('tab', { name: /History/ })).toHaveAttribute('aria-selected', 'true');
  const card = page.locator('[data-dl="99501"]');
  await expect(card).toHaveClass(/flash/);
  await expect(card).toBeInViewport();
  // A tapped push notification (its address) lands the same way, the address tidied.
  await page.goto('/settings');
  await page.goto('/downloads?focus=dl:99501');
  await expect(card).toHaveClass(/flash/);
  await expect(card).toBeInViewport();
  await expect(page).toHaveURL(/\/downloads$/);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

/** Empties the bell (it's the server's: shared by every device and so by the tests on one server). */
async function clearBell(page: Page) {
  await page.evaluate(async () => {
    const { notices } = await (await fetch('/api/notices')).json();
    const upTo = Math.max(0, ...notices.map((n: { id: number }) => n.id));
    if (upTo) await fetch('/api/notices/clear', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ up_to: upTo }) });
  });
}

test('the bell rings for what the downloader did: a subscription check that failed, worded here, leading to Downloads', async ({ page }, info) => {
  test.skip(info.project.name !== 'desktop-webkit', 'one run is enough: the server is shared');
  await page.goto('/');
  const sub = await page.evaluate(() =>
    fetch('/api/subscriptions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ site: 'test-down', query: 'bell_sub', interval: 86400, initial_max: 0 }) }).then((r) => r.json()),
  );
  // (live: the check fails - the test site is down - and the bell rings with it)
  const bell = page.getByRole('button', { name: /^Notifications, \d+ unread$/ });
  await expect(bell).toBeVisible({ timeout: 15000 });
  await bell.click();
  const item = page.getByRole('dialog', { name: 'Notifications' }).locator('.row.error', { hasText: 'bell_sub' }).first();
  await expect(item).toContainText('A subscription check failed');
  await expect(item).toContainText('test-down.invalid');
  await item.getByRole('button').click();
  await expect(page).toHaveURL(/\/downloads/);
  // (the subscription itself: its tab, in view, lit - 2026-11-12)
  await expect(page.getByRole('tab', { name: /Subscriptions/ })).toHaveAttribute('aria-selected', 'true');
  const row = page.locator(`li[data-sub="${sub.id}"]`);
  await expect(row).toHaveClass(/flash/);
  await expect(row).toBeInViewport();
  await page.evaluate((id) => fetch('/api/subscriptions/' + id + '/remove', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }), sub.id);
});

test('search chips have a menu like a tag in the details: edit, exclude, new search, copy, remove (phones: a sheet)', async ({ page }) => {
  await page.goto('/?q=blue_sky%20landscape');
  await expect(page.locator('.chip')).toHaveCount(2);
  const menu = page.getByRole('dialog', { name: 'Edit search chip' });
  await page.locator('.chip-main').nth(1).click();
  await expect(menu).toBeVisible();
  await expect(menu.locator('.head .name')).toHaveText('landscape');
  await expect(menu.getByRole('button', { name: /^Included: exclude it/ })).toHaveCount(0); // one tag: Exclude below does it
  await page.waitForTimeout(350); // it has risen / popped in
  if (isPhone(page)) {
    // Edge to edge along the bottom.
    const b = (await menu.boundingBox())!;
    expect(b.x).toBeLessThanOrEqual(0.5);
    expect(Math.abs(b.x + b.width - page.viewportSize()!.width)).toBeLessThan(1);
    expect(Math.abs(b.y + b.height - page.viewportSize()!.height)).toBeLessThan(1);
  } else {
    // Under its chip.
    const [m, c] = [(await menu.boundingBox())!, (await page.locator('.chip').nth(1).boundingBox())!];
    expect(m.y).toBeGreaterThan(c.y + c.height);
    expect(Math.abs(m.x - c.x)).toBeLessThan(2);
  }
  // Exclude: the chip becomes -landscape, and the menu says so.
  await menu.getByRole('button', { name: 'Exclude from search' }).click();
  await expect(page).toHaveURL(/q=blue_sky(\+|%20)-landscape/);
  await expect(menu.getByRole('button', { name: 'Include again' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  // New search: only this chip.
  await page.locator('.chip-main').nth(0).click();
  await menu.getByRole('button', { name: 'New search' }).click();
  await expect(menu).toHaveCount(0);
  await expect(page.locator('.chip')).toHaveCount(1);
  await expect(page).toHaveURL(/q=blue_sky$/);
  // Remove from search.
  await page.locator('.chip-main').nth(0).click();
  await menu.getByRole('button', { name: 'Remove from search' }).click();
  await expect(page.locator('.chip')).toHaveCount(0);
});

test('library: the downloads menu - a counter, New download, what is downloading now (running first), to the Downloads page', async ({ page }) => {
  const search = (id: number, state: string, extra = {}) => ({
    id, site: 'test-down', query: `menu_${id}`, state, max_posts: 10, site_total: 0, handled: 0, downloaded: 0, already: 0, deleted: 0, skipped: 0,
    blacklisted: 0, position: id, failed: 0, created_at: 0, ...extra,
  });
  let searches = [search(1, 'queued'), search(2, 'done'), search(3, 'paused'), search(4, 'running', { handled: 4, downloaded: 4, label: 'A running one' })];
  // (the menu reads only what's going on: /api/downloads?active=1)
  await page.route('**/api/downloads?active=1', (r) => r.fulfill({ json: { searches: searches.filter((x) => x.state !== 'done'), sites_paused: {} } }));
  await page.goto('/');
  const button = page.getByRole('button', { name: /^Downloads/ });
  await expect(button).toHaveAccessibleName('Downloads, 2 going on'); // running and waiting (not paused, not done)
  await expect(button.locator('.counter')).toHaveText('2');
  await button.click();
  const menu = page.getByRole('dialog', { name: 'Downloads' });
  // One site's downloads as one stack (running first, in front): its search, Sub or Initial, gone through / goal.
  await expect(menu.locator('li')).toHaveCount(1);
  const rows = menu.locator('button.item');
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText('A running one');
  await expect(rows.nth(0).locator('.kind')).toHaveText('Initial');
  await expect(rows.nth(0).locator('.count')).toHaveText('4/10');
  await expect(rows.nth(0).locator('.fill')).toHaveAttribute('style', /width: 40%/);
  await menu.getByRole('button', { name: /^Show all 3/ }).click();
  await expect(rows.nth(1)).toContainText('menu_1');
  await expect(rows.nth(1)).toContainText('Waiting');
  await expect(rows.nth(2)).toContainText('Paused');
  await rows.nth(0).click();
  await expect(page).toHaveURL(/\/downloads/);
  await expect(menu).toHaveCount(0);
  // Nothing going on: no counter, a quiet line.
  searches = [search(2, 'done')];
  await page.goto('/');
  await expect(button).toHaveAccessibleName('Downloads');
  await expect(button.locator('.counter')).toHaveCount(0);
  await button.click();
  await expect(menu.getByRole('img', { name: 'Nothing downloading' })).toBeVisible(); // (a quiet check, like the bell's)
  await expect(menu.getByRole('button', { name: 'New download' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('details: Imported and Uploaded sit next to each other', async ({ page }) => {
  await page.route('**/api/files?ids=*', async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    for (const f of body.files) f.posted_at = 1700000000000;
    await route.fulfill({ response: res, json: body });
  });
  await page.goto('/');
  await page.locator('.tile').first().click();
  const panel = page.locator('.viewer aside.panel');
  if (!(await panel.isVisible())) await page.getByRole('button', { name: 'Details', exact: true }).click();
  const fact = (name: string) => panel.locator('dl > div', { has: page.locator('dt', { hasText: new RegExp(`^${name}$`) }) });
  await expect(fact('Uploaded')).toBeVisible();
  await page.waitForTimeout(500); // (the panel coming in)
  const imported = (await fact('Imported').boundingBox())!;
  const uploaded = (await fact('Uploaded').boundingBox())!;
  expect(uploaded.y).toBe(imported.y);
  expect(uploaded.x).toBeGreaterThan(imported.x);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

// One gutter: the heading's title and All's chevron (its drawing) above, the cards' edges below.
test('library: the downloads menu: its cards line up with its heading', async ({ page }) => {
  const s = {
    id: 1, site: 'test-down', query: 'menu_1', state: 'queued', max_posts: 10, site_total: 0, handled: 0, downloaded: 0, already: 0, deleted: 0, skipped: 0,
    blacklisted: 0, position: 1, failed: 0, created_at: 0,
  };
  await page.route('**/api/downloads?active=1', (r) => r.fulfill({ json: { searches: [s], sites_paused: {} } }));
  await page.goto('/');
  await page.getByRole('button', { name: /^Downloads/ }).click();
  const menu = page.getByRole('dialog', { name: 'Downloads' });
  await expect(menu.locator('.solo')).toBeVisible();
  await page.waitForTimeout(400); // (its opening)
  const m = await menu.evaluate((p) => {
    const panel = p.getBoundingClientRect();
    const card = p.querySelector('.solo')!.getBoundingClientRect();
    const title = p.querySelector('h2')!.getBoundingClientRect();
    const chevron = p.querySelector('header button:last-child svg')!.getBoundingClientRect();
    return {
      left: card.left - title.left,
      right: panel.right - card.right,
      chevron: panel.right - (chevron.right - (chevron.width * 5.3) / 16), // (the drawing ends 5.3 px inside a 16 px icon)
      sides: card.left - panel.left - (panel.right - card.right),
    };
  });
  expect(m.left).toBe(0);
  expect(m.sides).toBe(0);
  expect(Math.abs(m.chevron - m.right)).toBeLessThan(1);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('the bell, fixes from updates and saved searches: their content lines up with their heading', async ({ page }) => {
  await page.route('**/api/notices', async (r) => {
    if (r.request().method() !== 'GET') return r.continue();
    const res = await r.fetch();
    await r.fulfill({ response: res, json: { ...(await res.json()), notices: [{ id: 999999, at: Date.now(), kind: 'blacklisted', site: 'safebooru.org', tag: 'red' }] } });
  });
  await page.route('**/api/repairs', (r) => r.fulfill({ json: { repairs: [{ id: 'video_shapes', state: 'offered', done: 0, total: 10, changed: 0, offered_at: 1 }] } }));
  await login(page);
  await page.goto('/');
  // The gutters of a panel: its title and its content's left edge, and the content's right edge and the panel's.
  const gutters = (panel: import('@playwright/test').Locator, content: string) =>
    panel.evaluate((p, content) => {
      const box = p.getBoundingClientRect();
      const card = p.querySelector(content)!.getBoundingClientRect();
      const title = p.querySelector('h2')!.getBoundingClientRect();
      return { left: card.left - title.left, sides: card.left - box.left - (box.right - card.right), right: box.right - card.right };
    }, content);
  /** Where a button's icon's drawing ends, from the panel's right edge (`inset`: of the icon's width, empty at its side). */
  const drawn = (panel: import('@playwright/test').Locator, svg: string, inset: number) =>
    panel.evaluate((p, [svg, inset]) => {
      const icon = p.querySelector(svg as string)!.getBoundingClientRect();
      return p.getBoundingClientRect().right - (icon.right - icon.width * (inset as number));
    }, [svg, inset] as const);

  await page.getByRole('button', { name: /^Notifications/ }).click();
  const bell = page.getByRole('dialog', { name: 'Notifications' });
  await expect(bell.locator('.solo')).toBeVisible();
  await page.waitForTimeout(400); // (its opening)
  const b = await gutters(bell, '.solo');
  expect(b.left).toBe(0);
  expect(b.sides).toBe(0);
  expect(Math.abs((await drawn(bell, 'header button svg', 2 / 24)) - b.right)).toBeLessThan(1);
  // (a notification of several lines: its icon in the middle of them)
  const off = await bell.evaluate((p) => {
    (p.querySelector('.text') as HTMLElement).style.maxWidth = '60px';
    const item = p.querySelector('.item')!.getBoundingClientRect();
    const badge = p.querySelector('.badge')!.getBoundingClientRect();
    return { off: badge.top + badge.height / 2 - (item.top + item.height / 2), taller: item.height - badge.height };
  });
  expect(off.taller).toBeGreaterThan(30);
  expect(Math.abs(off.off)).toBeLessThan(1);
  await page.keyboard.press('Escape');
  await expect(bell).toHaveCount(0);

  await page.getByRole('button', { name: 'Fixes from updates' }).click();
  const fixes = page.getByRole('dialog', { name: 'Fixes from updates' });
  await expect(fixes.locator('.fix')).toBeVisible();
  await page.waitForTimeout(400);
  const f = await gutters(fixes, '.fix');
  expect(f.left).toBe(0);
  expect(f.sides).toBe(0);
  await page.keyboard.press('Escape');
  await expect(fixes).toHaveCount(0);

  await page.getByRole('button', { name: /^Saved searches/ }).click();
  const saved = page.getByRole('dialog', { name: 'Saved searches' });
  await expect(saved.locator('.bar-row')).toBeVisible();
  await page.waitForTimeout(400);
  const s = await gutters(saved, '.bar-row');
  expect(Math.abs(s.left)).toBeLessThan(1);
  expect(Math.abs((await drawn(saved, '.head button svg', 5 / 24)) - s.right)).toBeLessThan(1);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

// A download coming in while the menu is open (a site's first, sliding in; one more on a site, making a stack): no
// scrollbar for a moment - it scrolls only when its rows don't fit.
test('library: the downloads menu shows no scrollbar as downloads come in, and scrolls once they fill it', async ({ page }) => {
  const search = (id: number, site: string) => ({
    id, site, query: `menu_${id}`, state: 'queued', max_posts: 10, site_total: 0, handled: 0, downloaded: 0, already: 0, deleted: 0, skipped: 0,
    blacklisted: 0, position: id, failed: 0, created_at: 0,
  });
  let searches = [search(1, 'test-down')];
  await page.route('**/api/events', (r) => r.abort()); // (no live line: the menu looks again every 5 s)
  await page.route('**/api/downloads?active=1', (r) => r.fulfill({ json: { searches, sites_paused: {} } }));
  await page.goto('/');
  await page.getByRole('button', { name: /^Downloads/ }).click();
  const menu = page.getByRole('dialog', { name: 'Downloads' });
  await expect(menu.locator('li')).toHaveCount(1);
  // Every frame from now on: could the list scroll (either way)?
  await page.evaluate(() => {
    const w = window as unknown as { scrolled: string[] };
    w.scrolled = [];
    const look = () => {
      const ul = document.querySelector<HTMLElement>('[role="dialog"] ul');
      if (ul) {
        const cs = getComputedStyle(ul);
        if (cs.overflowY !== 'hidden' && ul.scrollHeight > ul.clientHeight + 1) w.scrolled.push(`down ${ul.scrollHeight}/${ul.clientHeight}`);
        if (cs.overflowX !== 'hidden' && ul.scrollWidth > ul.clientWidth + 1) w.scrolled.push(`across ${ul.scrollWidth}/${ul.clientWidth}`);
      }
      requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  });
  searches = [search(1, 'test-down'), search(2, 'safebooru'), search(3, 'test-down')];
  await expect(menu.locator('li')).toHaveCount(2, { timeout: 8000 });
  await page.waitForTimeout(700); // (the slides and the stack growing)
  expect(await page.evaluate(() => (window as unknown as { scrolled: string[] }).scrolled)).toEqual([]);
  // Rows that don't fit: it scrolls.
  await page.setViewportSize({ width: 1000, height: 420 });
  searches = Array.from({ length: 6 }, (_, i) => search(10 + i, `site-${i}`));
  await expect(menu.locator('li')).toHaveCount(6, { timeout: 8000 });
  await expect(menu.locator('ul')).toHaveCSS('overflow-y', 'auto');
  const ul = menu.locator('ul');
  expect(await ul.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

// A long search scrolls to its end and back: soft edges only where text is out of view (fixed at both, they covered its
// first and last letters).
test('library: the downloads menu: a long search scrolling sideways keeps its first and last letters clear', async ({ page }, info) => {
  const s = {
    id: 1, site: 'test-down', query: 'menu_1', label: 'a_very_long_search_that_does_not_fit_its_line_at_all another_tag', state: 'queued', max_posts: 10,
    site_total: 0, handled: 0, downloaded: 0, already: 0, deleted: 0, skipped: 0, blacklisted: 0, position: 1, failed: 0, created_at: 0,
  };
  await page.route('**/api/downloads?active=1', (r) => r.fulfill({ json: { searches: [s], sites_paused: {} } }));
  await page.goto('/');
  await page.getByRole('button', { name: /^Downloads/ }).click();
  const name = page.getByRole('dialog', { name: 'Downloads' }).locator('.name');
  await expect(name).toHaveClass(/long/);
  await page.waitForTimeout(400);
  // (both animations - the text's and its edges' - paused at a point of the way there)
  const at = async (k: number) => {
    await name.evaluate((el, k) => {
      for (const a of [...el.getAnimations(), ...el.firstElementChild!.getAnimations()]) {
        a.pause();
        const t = a.effect!.getComputedTiming();
        a.currentTime = (t.delay ?? 0) + (t.duration as number) * k;
      }
    }, k);
    return name.evaluate((el) => [getComputedStyle(el).getPropertyValue('--edge-l'), getComputedStyle(el).getPropertyValue('--edge-r')]);
  };
  const shot = (n: string) => name.screenshot({ path: info.outputPath(`${n}.png`) });
  const x = () => name.evaluate((el) => new DOMMatrix(getComputedStyle(el.firstElementChild!).transform).e);
  expect(await at(0.05)).toEqual(['0px', '14px']); // at rest at the start: its first letters clear, a soft edge where it goes on
  await shot('start');
  expect(await at(0.4)).toEqual(['14px', '14px']); // on the way: both
  await shot('middle');
  expect(await at(0.78)).toEqual(['14px', '0px']); // at rest at the end: its last letters clear
  const end = await x();
  expect(end).toBeLessThan(-20);
  await shot('end');
  // Back quickly: at its start again by 93 %.
  expect(await at(0.95)).toEqual(['0px', '14px']);
  expect(await x()).toBe(0);
  await at(0.89);
  expect(await x()).toBeGreaterThan(end); // (on its way back)
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('library: the downloads menu counts a gallery by its pages, not as one file', async ({ page }) => {
  // (a made-up gallery site: the site list and the downloads mocked)
  await page.route('**/api/sites', async (r) => {
    const res = await r.fetch();
    const body = await res.json();
    body.sites.push({ ...body.sites[0], id: 'gallery-site', site: 'gallery.test', host: 'gallery.test', engine: 'ehentai', off: false });
    await r.fulfill({ response: res, json: body });
  });
  const search = (id: number, state: string, extra = {}) => ({
    id, site: 'gallery-site', query: `https://gallery.test/g/${id}/abcdef0123/`, label: `Comic ${id}`, state, max_posts: 1, site_total: 1, handled: 0, downloaded: 0,
    already: 0, deleted: 0, skipped: 0, blacklisted: 0, position: id, failed: 0, created_at: 0, ...extra,
  });
  const searches = [
    search(1, 'paused', { handled: 1, downloaded: 1, pages: 40 }),
    search(2, 'queued'),
    search(3, 'queued', { query: 'female:blue_sky', label: '', max_posts: 5, site_total: 5, handled: 2 }),
  ];
  await page.route('**/api/downloads?active=1', (r) => r.fulfill({ json: { searches, sites_paused: {} } }));
  await page.goto('/');
  await page.getByRole('button', { name: /^Downloads/ }).click();
  const menu = page.getByRole('dialog', { name: 'Downloads' });
  await menu.getByRole('button', { name: /^Show all 3/ }).click();
  // (each a small queue card: its state on the right, the count on the quiet line under the bar)
  const item = (name: string) => menu.locator('button.item', { hasText: name });
  await expect(item('Comic 1').locator('.count')).toHaveText('40 new pages'); // (was "1/1")
  await expect(item('Comic 1').locator('.state')).toHaveText('Paused');
  await expect(item('Comic 2').locator('.count')).toHaveCount(0); // (was "0/1")
  await expect(item('Comic 2').locator('.state')).toHaveText('Waiting');
  await expect(item('female:blue_sky').locator('.count')).toHaveText('2/5'); // many galleries: by gallery
  await expect(item('female:blue_sky').locator('.state')).toHaveText('Waiting');
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('library: the download button - this search or another, the site, the search written its way, once or a subscription', async ({ page }) => {
  const posted: { site: string; query: string; max_posts: number }[] = [];
  await page.route('**/api/downloads', (r) => (r.request().method() === 'POST' ? (posted.push(r.request().postDataJSON()), r.fulfill({ json: { id: 1 } })) : r.continue()));
  await page.goto('/?q=' + encodeURIComponent('blue_sky ( landscape ~ portrait ) system:type=image'));
  await openNewDownload(page);
  const dlg = page.getByRole('dialog');
  // The search in the bar (in its chips' words), on a site with an OR search: its tags that way, the filter left out.
  await expect(dlg.getByRole('button', { name: /This search/ })).toContainText('blue_sky · landscape or portrait · images');
  await dlg.getByRole('button', { name: /This search/ }).click();
  await dlg.getByRole('button', { name: 'test-down.invalid' }).click();
  await expect(dlg.getByRole('combobox', { name: 'Search on the site' })).toHaveValue('blue_sky ( landscape ~ portrait )');
  await expect(dlg).toContainText('left out (the site can’t search them): images'.replace(/^l/, 'L'));
  // Back, and another site: written that one's way - no OR search there: the group split, a search for each.
  await dlg.getByRole('button', { name: 'Back' }).click();
  await dlg.getByRole('button', { name: 'safebooru.org' }).click();
  await expect(dlg.getByRole('combobox', { name: 'Search on the site' })).toHaveValue('blue_sky');
  await expect(dlg).toContainText('safebooru.org has no OR search: 2 searches, one for each combination.');
  await dlg.getByRole('button', { name: /Next/ }).click();
  await expect(dlg.locator('.what')).toContainText('2 searches');
  await expect(dlg.locator('.split-list li')).toHaveText(['blue_sky landscape', 'blue_sky portrait']);
  // Once (the default), at most 50 files: both searches start.
  await expect(dlg.getByRole('tab', { name: /Once/ })).toHaveAttribute('aria-selected', 'true');
  await dlg.getByRole('spinbutton').fill('50');
  await dlg.getByRole('button', { name: 'Download 2 searches', exact: true }).click();
  await expect.poll(() => posted).toMatchObject([
    { site: 'safebooru', query: 'blue_sky landscape', max_posts: 50 },
    { site: 'safebooru', query: 'blue_sky portrait', max_posts: 50 },
  ]);
  await expect(dlg).toHaveCount(0);
  // No tags in the search: straight to the site, then a new search, as a subscription.
  let subscribed: { site: string; query: string; interval: number } | null = null;
  await page.route('**/api/subscriptions', (r) => (r.request().method() === 'POST' ? ((subscribed = r.request().postDataJSON()), r.fulfill({ json: { id: 1 } })) : r.continue()));
  await page.goto('/?q=system:type%3Dimage');
  await openNewDownload(page);
  await expect(dlg.getByRole('heading', { name: 'Which site?' })).toBeVisible();
  await dlg.getByRole('button', { name: 'safebooru.org' }).click();
  const box = dlg.getByRole('combobox', { name: 'Search on the site' });
  await expect(box).toHaveValue('');
  await expect(dlg.getByRole('button', { name: /Next/ })).toBeDisabled();
  await box.fill('landscape');
  await box.press('Enter');
  await dlg.getByRole('tab', { name: /Subscribe/ }).click();
  // How often: its list over the dialog, nothing of it cut off or under it.
  await dlg.getByRole('button', { name: 'Repeat' }).click();
  const list = page.getByRole('listbox', { name: 'Repeat' });
  const last = list.getByRole('option', { name: 'Every week' });
  await expect(last).toBeInViewport({ ratio: 1 }); // (phones: a sheet - once it has slid up)
  expect(await dlg.evaluate((el) => el.scrollTop)).toBe(0); // (the dialog made room for it by scrolling: its title went)
  await expect(dlg.getByRole('heading')).toBeInViewport();
  expect(await last.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
  })).toBe(true);
  await list.getByRole('option', { name: 'Every day' }).click();
  await expect(dlg).toBeVisible(); // (picking closes the list, not the dialog)
  await dlg.getByRole('button', { name: 'Subscribe', exact: true }).click();
  await expect.poll(() => subscribed).toMatchObject({ site: 'safebooru', query: 'landscape', interval: 86400 });
});

test('suggestions: found inside a name (not only its start), what was typed marked; in the download dialog too, over it', async ({ page }) => {
  await page.goto('/');
  const box = page.getByRole('combobox', { name: 'Search' });
  await box.fill('sky');
  const option = page.getByRole('option', { name: /blue_sky/ });
  await expect(option).toBeVisible();
  await expect(option.locator('mark')).toHaveText('sky');
  await box.fill('');
  await page.keyboard.press('Escape');
  // The dialog's search box: its list over the dialog, on screen whole; a pick goes in.
  await openNewDownload(page);
  const dlg = newDl(page);
  await dlg.getByRole('button', { name: 'safebooru.org' }).click();
  const sbox = dlg.getByRole('combobox', { name: 'Search on the site' });
  await sbox.click();
  await sbox.pressSequentially('sky');
  const pick = page.getByRole('option', { name: /blue_sky/ });
  await expect(pick).toBeVisible();
  const r = (await pick.boundingBox())!;
  expect(r.y).toBeGreaterThanOrEqual(0);
  expect(r.y + r.height).toBeLessThanOrEqual(page.viewportSize()!.height);
  expect(await pick.evaluate((el) => {
    const b = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2));
  })).toBe(true);
  await pick.click();
  await expect(sbox).toHaveValue('blue_sky ');
});

test('suggestions: for the whole word the caret is in - text typed at its start or in its middle too; a pick replaces all of it', async ({ page }) => {
  const asked: string[] = [];
  page.on('request', (r) => {
    const u = new URL(r.url());
    if (u.pathname === '/api/autocomplete') asked.push(u.searchParams.get('q') ?? '');
  });
  await page.goto('/');
  await openNewDownload(page);
  const dlg = newDl(page);
  await dlg.getByRole('button', { name: 'safebooru.org' }).click();
  const box = dlg.getByRole('combobox', { name: 'Search on the site' });
  // Another word, then "sky" with "blue_" typed at its start: the suggestions are for "blue_sky", not "blue_".
  await box.click();
  await box.pressSequentially('landscape sky');
  await box.evaluate((el: HTMLInputElement) => el.setSelectionRange(10, 10));
  await box.pressSequentially('blue_');
  await expect.poll(() => asked.at(-1)).toBe('blue_sky');
  const option = page.getByRole('option', { name: /blue_sky/ });
  await expect(option).toBeVisible();
  // Picked: the whole word replaced (it left "sky" behind: "landscape blue_sky sky").
  await option.click();
  await expect(box).toHaveValue('landscape blue_sky ');
  // In the middle of a word: "bl|_sky" + "ue" asks for "blue_sky".
  await box.fill('');
  await box.pressSequentially('bl_sky');
  await box.evaluate((el: HTMLInputElement) => el.setSelectionRange(2, 2));
  await box.pressSequentially('ue');
  await expect.poll(() => asked.at(-1)).toBe('blue_sky');
  await page.getByRole('option', { name: /blue_sky/ }).click();
  await expect(box).toHaveValue('blue_sky ');
});

test('search: a suggestion picked while the typed word is highlighted becomes a chip (it went in front of it)', async ({ page }) => {
  await page.goto('/');
  const box = page.getByRole('combobox', { name: 'Search' });
  await box.fill('blu');
  const option = page.getByRole('option', { name: /blue_sky/ });
  await expect(option).toBeVisible();
  await box.evaluate((el: HTMLInputElement) => el.setSelectionRange(0, el.value.length));
  await option.click();
  await expect(page.locator('.bar .chip-main', { hasText: 'blue_sky' })).toBeVisible();
  await expect(box).toHaveValue('');
  await expect.poll(() => new URL(page.url()).searchParams.get('q')).toBe('blue_sky');
});

// All the results show, in a list of the current height that scrolls (2026-11-12).
test('suggestions: all the matching tags, in a list of the usual height that scrolls (the arrow keys follow)', async ({ page }) => {
  test.skip(isPhone(page), 'the arrow keys: a keyboard');
  let asked = '';
  await page.route('**/api/autocomplete?*', (r) => {
    asked = new URL(r.request().url()).searchParams.get('limit') ?? '';
    return r.fulfill({ json: { suggestions: Array.from({ length: 40 }, (_, k) => ({ tag: `many_tag_${k}`, count: 100 - k })) } });
  });
  await page.goto('/');
  const box = page.getByRole('combobox', { name: 'Search' });
  await box.fill('many');
  const list = page.locator('.list:not([data-leaving])');
  await expect(list.getByRole('option')).toHaveCount(40);
  expect(asked).toBe('200');
  const scroller = list.locator('ul.scroll');
  expect((await scroller.boundingBox())!.height).toBeLessThanOrEqual(421);
  expect(await scroller.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
  await box.press('ArrowUp'); // (from none: the last one, scrolled into view)
  await expect(list.getByRole('option', { name: 'many_tag_39' })).toHaveAttribute('aria-selected', 'true');
  await expect(list.getByRole('option', { name: 'many_tag_39' })).toBeInViewport();
});

test('suggestions: a long list scrolls under the app\'s floating scrollbar (not the browser\'s)', async ({ page }, info) => {
  test.skip(isPhone(page) || info.project.name === 'desktop-webkit', 'the floating scrollbar: with a mouse');
  await page.route('**/api/autocomplete?*', (r) =>
    r.fulfill({ json: { suggestions: Array.from({ length: 12 }, (_, k) => ({ tag: `scroll_tag_${k}`, count: 100 - k })) } }),
  );
  await page.setViewportSize({ width: 1280, height: 420 }); // (short: the list has to scroll)
  await page.goto('/');
  await page.getByRole('combobox', { name: 'Search' }).fill('scroll');
  const list = page.locator('.list[data-floating]:not([data-leaving])');
  await expect(list.getByRole('option')).toHaveCount(12);
  const scroller = list.locator('ul.scroll');
  await expect(scroller).toHaveClass(/oscroll-host/);
  expect(await scroller.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
  await scroller.hover();
  await page.mouse.wheel(0, 120);
  await expect(list.locator('.oscroll.on')).toBeVisible();
  await page.waitForTimeout(300); // (its fade in)
  if (process.env.SHOTS) await page.screenshot({ path: process.env.SHOTS + '/sugg-scroll.png', clip: { x: 0, y: 0, width: 1280, height: 420 } });
});

// Tags added with the marks bring the end of the line into view (a strip that scrolls sideways).
test('suggestions: the strip of marked tags follows its end as tags are marked', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto('/');
  const box = page.getByRole('combobox', { name: 'Search' });
  // (more tags than fit: here their answers are set)
  await page.route('**/api/autocomplete*', (r) =>
    r.fulfill({ json: { took_ms: 1, suggestions: Array.from({ length: 8 }, (_, i) => ({ tag: `a_rather_long_marked_tag_${i}`, count: 8 - i })) } }),
  );
  await box.fill('rather');
  const options = page.getByRole('option');
  await expect(options.first()).toBeVisible();
  for (let i = 0; i < 6; i++) {
    await options.getByRole('checkbox').nth(i).click();
    await expect(page.locator('.mtag')).toHaveCount(i + 1);
    await expect
      .poll(() => page.locator('.mark-tags').evaluate((el) => el.scrollWidth - el.clientWidth - el.scrollLeft))
      .toBeLessThanOrEqual(1);
  }
  expect(await page.locator('.mark-tags').evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
});

test('suggestions: a tag already in the search isn\'t one; marked ones go in together - all of them, or any of them (keys: arrows, Space, Enter)', async ({ page }) => {
  await page.goto('/?q=blue_sky');
  const box = page.getByRole('combobox', { name: 'Search' });
  await box.fill('land');
  await expect(page.getByRole('option', { name: /landscape/ })).toBeVisible();
  await box.fill('sky');
  await page.waitForTimeout(400);
  await expect(page.getByRole('option', { name: /blue_sky/ })).toHaveCount(0);
  // Marked from two words typed one after another, then any of them: one OR chip.
  await page.goto('/');
  await box.fill('sky');
  await page.getByRole('option', { name: /blue_sky/ }).getByRole('checkbox').click();
  await expect(page.getByRole('option', { name: /blue_sky/ }).getByRole('checkbox')).toHaveAttribute('aria-checked', 'true');
  await box.fill('land');
  await page.getByRole('option', { name: /landscape/ }).getByRole('checkbox').click();
  await expect(page.locator('.mtag')).toHaveText(['blue_sky', 'landscape']);
  await page.getByRole('button', { name: 'Any of them' }).click();
  await expect.poll(() => new URL(page.url()).searchParams.get('q')).toBe('( blue_sky ~ landscape )');
  await expect(box).toHaveValue('');
  await expect(box).toBeFocused();
  // The keys: down to a suggestion, Space marks it, Enter puts the marked ones in (all of them).
  await page.goto('/');
  await box.fill('sky');
  await expect(page.getByRole('option', { name: /blue_sky/ })).toBeVisible();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Space');
  await expect(page.getByRole('option', { name: /blue_sky/ }).getByRole('checkbox')).toHaveAttribute('aria-checked', 'true');
  await expect(box).toHaveValue('sky'); // (no space typed)
  await box.fill('land');
  await expect(page.getByRole('option', { name: /landscape/ })).toBeVisible();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Space');
  await page.keyboard.press('Enter');
  await expect.poll(() => new URL(page.url()).searchParams.get('q')).toBe('blue_sky landscape');
});

test('library: the download dialog with a very long search never scrolls sideways', async ({ page }) => {
  const long = ['blue_sky', ...Array.from({ length: 14 }, (_, k) => `some_rather_long_tag_number_${k}`), 'a_single_tag_' + 'x'.repeat(120), 'system:type=image'].join(' ');
  await page.goto('/?q=' + encodeURIComponent(long));
  await openNewDownload(page);
  const dlg = page.getByRole('dialog');
  const sideways = () => dlg.evaluate((el) => el.scrollWidth - el.clientWidth);
  const pageSideways = () => page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  await page.waitForTimeout(400);
  expect(await sideways()).toBeLessThanOrEqual(0);
  await dlg.getByRole('button', { name: /This search/ }).click();
  await dlg.getByRole('button', { name: 'test-down.invalid' }).click();
  await page.waitForTimeout(400);
  expect(await sideways()).toBeLessThanOrEqual(0);
  await dlg.getByRole('combobox', { name: 'Search on the site' }).press('Enter');
  await page.waitForTimeout(400);
  expect(await sideways()).toBeLessThanOrEqual(0);
  expect(await pageSideways()).toBeLessThanOrEqual(0);
});

test('dialogs open above the on-screen keyboard (iOS: it covers the bottom of the page, the middle of the screen is under it)', async ({ page }) => {
  await page.goto('/?q=system:type%3Dimage');
  const kb = await safariKeyboard(page, Math.round(page.viewportSize()!.height * 0.5)); // (about half a phone's screen)
  const above = async (loc: ReturnType<typeof page.locator>) => {
    const box = (await loc.boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(page.viewportSize()!.height - kb + 1);
  };
  await openNewDownload(page);
  await page.waitForTimeout(400);
  await above(page.getByRole('dialog'));
  await page.keyboard.press('Escape');
  if (isPhone(page)) return;
  // The delete confirmation.
  await page.locator('.tile[data-i="0"]').click({ modifiers: ['Control'] });
  await page.getByRole('button', { name: 'Delete selected' }).click();
  await page.waitForTimeout(300);
  await above(page.getByRole('alertdialog'));
});

test('an OR chip\'s download: the site\'s OR search with its tags, or a search for each where it has none', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('vitrine.lastSite', 'test-down'));
  await page.goto('/?q=' + encodeURIComponent('( blue_sky ~ landscape ) system:type=image'));
  const menu = page.getByRole('dialog', { name: 'Edit search chip' });
  // A filter chip: nothing to download.
  await page.locator('.chip-main').nth(1).click();
  await expect(menu.getByRole('button', { name: /^Download/ })).toHaveCount(0);
  await page.keyboard.press('Escape');
  // The OR group: any of them, as the site's OR search.
  await page.locator('.chip-main').nth(0).click();
  await menu.getByRole('button', { name: 'Download any of them' }).click();
  // The New download dialog: what goes; a site with an OR search writes it that way.
  const dlg = newDl(page);
  await expect(dlg).toContainText('blue_sky or landscape');
  await dlg.getByRole('button', { name: 'test-down.invalid' }).click();
  await expect(dlg.getByRole('combobox', { name: 'Search on the site' })).toHaveValue('( blue_sky ~ landscape )');
  // One without: a search for each tag, as subscriptions together in a group named after the search.
  const subs: { query: string; group_name?: string }[] = [];
  await page.route('**/api/subscriptions', (r) => (r.request().method() === 'POST' ? (subs.push(r.request().postDataJSON()), r.fulfill({ json: { id: subs.length } })) : r.continue()));
  await dlg.getByRole('button', { name: 'Back' }).click();
  await dlg.getByRole('button', { name: 'safebooru.org' }).click();
  await expect(dlg.getByRole('combobox', { name: 'Search on the site' })).toHaveValue('');
  await dlg.getByRole('button', { name: /Next/ }).click();
  await expect(dlg.locator('.split-list li')).toHaveText(['blue_sky', 'landscape']);
  await dlg.getByRole('tab', { name: /Subscribe/ }).click();
  await expect(dlg.locator('.new-group')).toHaveValue('blue_sky or landscape');
  await dlg.getByRole('button', { name: 'Subscribe to 2 searches', exact: true }).click();
  await expect.poll(() => subs).toMatchObject([
    { query: 'blue_sky', group_name: 'blue_sky or landscape' },
    { query: 'landscape', group_name: 'blue_sky or landscape' },
  ]);
});

test('a chip\'s New download: the tag written the site\'s way (#tag, @creator on a Mastodon server), again when the site changes', async ({ page }) => {
  // The built-in test site searches like a Mastodon server here.
  await page.route('**/api/sites', async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    for (const s of body.sites) if (s.id === 'safebooru') s.tag_query = { creator: '@{tag}', '*': '#{tag}' };
    await route.fulfill({ response: res, json: body });
  });
  await page.goto('/?q=creator%3Asome_artist%20blue_sky');
  const menu = page.getByRole('dialog', { name: 'Edit search chip' });
  const dlg = newDl(page);
  const box = dlg.getByRole('combobox', { name: 'Search on the site' });
  await page.locator('.chip-main').nth(0).click();
  await menu.getByRole('button', { name: 'New download' }).click();
  await dlg.getByRole('button', { name: 'safebooru.org' }).click();
  await expect(box).toHaveValue('@some_artist');
  // Another site (a booru): the plain tag.
  await dlg.getByRole('button', { name: 'Back' }).click();
  await dlg.getByRole('button', { name: 'test-down.invalid' }).click();
  await expect(box).toHaveValue('some_artist');
  // A general tag: a hashtag.
  await page.keyboard.press('Escape');
  await expect(dlg).toHaveCount(0);
  await page.locator('.chip-main').nth(1).click();
  await menu.getByRole('button', { name: 'New download' }).click();
  await dlg.getByRole('button', { name: 'safebooru.org' }).click();
  await expect(box).toHaveValue('#blue_sky');
  await page.keyboard.press('Escape');
  // An excluded chip or a filter has no New download.
  await page.goto('/?q=-blue_sky');
  await page.locator('.chip-main').nth(0).click();
  await expect(menu.getByRole('button', { name: 'New download' })).toHaveCount(0);
});

test('phones: every sheet has the same maximum height, and slides away (from where a drag left it) when closed', async ({ page }) => {
  test.skip(test.info().project.name !== 'iphone', 'phone sheets');
  const vh = page.viewportSize()!.height;
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible();
  // The filter sheet (long: it scrolls inside) stops at 70 % of the screen.
  await page.getByRole('button', { name: 'Filters', exact: true }).click();
  const panel = page.locator('.panel[data-sheet]');
  await page.waitForTimeout(350);
  const b = (await panel.boundingBox())!;
  expect(b.height / vh).toBeLessThanOrEqual(0.701);
  expect(b.height / vh).toBeGreaterThan(0.69);
  expect(await panel.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
  // Dragged down and let go: it carries on down from there, then it's gone.
  const grab = panel.locator('.grab-zone');
  const g = (await grab.boundingBox())!;
  await page.mouse.move(g.x + g.width / 2, g.y + g.height / 2);
  await page.mouse.down();
  await page.mouse.move(g.x + g.width / 2, g.y + 150, { steps: 6 });
  await page.mouse.up();
  const tops: number[] = await page.evaluate(async () => {
    const out: number[] = [];
    for (let k = 0; k < 8; k++) {
      const el = document.querySelector('.panel[data-sheet]');
      if (!el) break;
      out.push(el.getBoundingClientRect().top);
      await new Promise(requestAnimationFrame);
    }
    return out;
  });
  expect(tops.length).toBeGreaterThan(2); // it slides (doesn't vanish at once)
  expect(tops[0]).toBeGreaterThan(b.y + 100); // starting where the finger left it
  for (let i = 1; i < tops.length; i++) expect(tops[i]).toBeGreaterThanOrEqual(tops[i - 1] - 0.5); // only ever down
  await expect(panel).toHaveCount(0);
});

test('deleting asks first (one dialog for every destructive action): Del in the viewer, Escape cancels, Enter deletes; phones: a sheet', async ({ page }) => {
  await page.goto('/?q=system:type%3Dimage');
  await expect(page.getByText(/^24 files/)).toBeVisible();
  await page.locator('.tile').nth(2).click();
  await expect(page.locator('.viewer')).toBeVisible();
  const dialog = page.getByRole('alertdialog', { name: 'Delete this file?' });
  if (isPhone(page)) {
    // No keyboard: from the details.
    await page.getByRole('button', { name: 'Details' }).click();
    await page.getByRole('button', { name: 'Delete file' }).click();
    await page.waitForTimeout(300);
    const b = (await dialog.boundingBox())!;
    expect(b.x).toBeLessThanOrEqual(0.5); // a sheet, edge to edge
    expect(Math.abs(b.y + b.height - page.viewportSize()!.height)).toBeLessThan(1);
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText(/^24 files/)).toBeVisible(); // nothing deleted
    return;
  }
  await page.keyboard.press('Delete');
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('You can still undo it.');
  // Escape: only the dialog closes (the viewer stays), nothing deleted.
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.viewer')).toBeVisible();
  // Keys don't reach the viewer while it's open (no move to the next file).
  await page.keyboard.press('Delete');
  await page.keyboard.press('ArrowRight');
  await expect(page.getByText(/^3 \/ 24/)).toBeVisible();
  // Enter: it can be undone, so the action has the focus.
  await page.keyboard.press('Enter');
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText(/^1 \/ 23|^3 \/ 23/)).toBeVisible();
  await page.locator('.toast.removed').getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByText(/ \/ 24$/)).toBeVisible();
});

test('search chips: pointing at a chip or its × colors the round pill, never a square inside it', async ({ page }) => {
  test.skip(isPhone(page), 'a mouse');
  await page.goto('/?q=blue_sky');
  const chip = page.locator('.bar .chip').first();
  const plain = await chip.evaluate((el) => getComputedStyle(el).backgroundColor);
  await chip.locator('.chip-x').hover();
  await page.waitForTimeout(250);
  expect(await chip.locator('.chip-x').evaluate((el) => getComputedStyle(el).backgroundImage)).toBe('none');
  const onX = await chip.evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(onX).not.toBe(plain); // the pill takes the red tint
  await chip.locator('.chip-main').hover();
  await page.waitForTimeout(250);
  expect(await chip.locator('.chip-main').evaluate((el) => getComputedStyle(el).backgroundImage)).toBe('none');
  expect(await chip.evaluate((el) => getComputedStyle(el).backgroundColor)).not.toBe(onX);
});

test('phones: a sheet drags down by its header (not only the grab bar); the details sheet slides away from where it was let go (no jump up)', async ({ page }) => {
  test.skip(test.info().project.name !== 'iphone', 'phone sheets');
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible();
  const drag = async (from: { x: number; y: number }, dy: number) => {
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(from.x, from.y + dy, { steps: 8 });
    await page.mouse.up();
  };
  // The filter sheet: dragged by its title.
  await page.getByRole('button', { name: 'Filters', exact: true }).click();
  const panel = page.locator('.panel[data-sheet]');
  await page.waitForTimeout(350);
  const h = (await panel.locator('.head h2').boundingBox())!;
  await drag({ x: h.x + h.width / 2, y: h.y + h.height / 2 }, 160);
  await expect(panel).toHaveCount(0);

  // The details sheet: every frame after letting go, it's only ever lower.
  await page.locator('.tile').nth(1).click();
  await page.getByRole('button', { name: 'Details' }).click();
  const details = page.locator('.viewer aside.panel');
  await page.waitForTimeout(400);
  const head = (await details.locator('.panel-head h2').boundingBox())!;
  const top0 = (await details.boundingBox())!.y;
  await page.mouse.move(head.x + 10, head.y + head.height / 2);
  await page.mouse.down();
  await page.mouse.move(head.x + 10, head.y + head.height / 2 + 150, { steps: 8 });
  const tops = await page.evaluate(async () => {
    const out: number[] = [];
    const el = document.querySelector('.viewer aside.panel')!;
    out.push(el.getBoundingClientRect().top); // held down
    return out;
  });
  await page.mouse.up();
  const after = await page.evaluate(async () => {
    const out: number[] = [];
    for (let k = 0; k < 10; k++) {
      const el = document.querySelector('.viewer aside.panel');
      if (!el) break;
      out.push(el.getBoundingClientRect().top);
      await new Promise(requestAnimationFrame);
    }
    return out;
  });
  expect(tops[0]).toBeGreaterThan(top0 + 100); // it followed the finger
  expect(after.length).toBeGreaterThan(1);
  expect(after[0]).toBeGreaterThanOrEqual(tops[0] - 1); // no jump back up
  for (let i = 1; i < after.length; i++) expect(after[i]).toBeGreaterThanOrEqual(after[i - 1] - 0.5);
  await expect(details).toHaveCount(0);
});

test('duplicates: switching flip / side by side after the videos started keeps them playing, at the same moment', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('vitrine.dupeLevel', '6')); // (Very similar: the test library has no exact copies)
  await page.goto('/');
  const vids = await page.evaluate(async () => {
    const ids = (await (await fetch('/api/search?limit=26&q=')).json()).ids as number[];
    const files = (await (await fetch('/api/files?ids=' + ids.join(','))).json()).files as { mime: string }[];
    return files.filter((f) => f.mime.startsWith('video/')).map((f) => ({ ...f, tags: 0, sites: null }));
  });
  await page.route('**/api/dupes?*', (route) =>
    route.fulfill({ json: { total: 1, pairs: [{ a: vids[0], b: vids[1], distance: 3 }], progress: { checked: 1, total: 1 } } }),
  );
  await page.goto('/duplicates');
  const playing = () => page.locator('.stage video').evaluateAll((vs) => vs.map((v) => !(v as HTMLVideoElement).paused && (v as HTMLVideoElement).currentTime));
  await expect.poll(async () => (await playing()).some((t) => t !== false && t > 0.8), { timeout: 10_000 }).toBe(true); // started
  await page.getByRole('tab', { name: 'Side by side' }).click();
  // The new videos join in: playing, not back at the start.
  await expect.poll(async () => { const p = await playing(); return p.length === 2 && p.every((t) => t !== false && t > 0.8); }, { timeout: 10_000 }).toBe(true);
});

test('a tag can be put in another namespace: from the details (its tag menu) and from All tags (on every file)', async ({ page }) => {
  await page.goto('/?q=blue_sky');
  await expect(page.getByText(/^4 files/)).toBeVisible();
  await page.locator('.tile').first().click();
  await page.getByRole('button', { name: 'Details' }).click();
  const panel = page.locator('.viewer aside.panel');
  await panel.getByRole('button', { name: 'blue_sky', exact: true }).click();
  const menu = page.getByRole('menu', { name: /^blue_sky/ });
  await menu.getByRole('menuitem', { name: /^Namespace/ }).click();
  await expect(menu.getByRole('menuitemradio', { name: 'General' })).toHaveAttribute('aria-checked', 'true');
  await menu.getByRole('menuitemradio', { name: 'Series' }).click();
  await expect(page.getByText('blue_sky is series now (4 files)')).toBeVisible();
  // The details show it as a series tag; every file has it there.
  await expect(panel.getByRole('listitem', { name: /^series:blue_sky/ })).toBeVisible(); // (it moves there: the old one fades out of General meanwhile)
  expect((await page.evaluate(() => fetch('/api/search?q=series:blue_sky&limit=10').then((r) => r.json()))).ids.length).toBe(4);
  await page.keyboard.press('Escape');

  // All tags: back to general from its ⋯ menu.
  await page.goto('/tags/all');
  await rowMenu(page, 'series:blue_sky', 'Namespace', 'General');
  await expect(page.getByText('blue_sky is general now (4 files)')).toBeVisible();
  await expect(page.getByRole('button', { name: 'More for blue_sky', exact: true })).toBeVisible();
  expect((await page.evaluate(() => fetch('/api/search?q=series:blue_sky&limit=10').then((r) => r.json()))).ids.length).toBe(0);
});

test('menus with pages all move between them the same way (a slide while the height follows): the tag menu too', async ({ page }) => {
  await page.goto('/?q=blue_sky');
  await page.locator('.tile').first().click();
  await page.getByRole('button', { name: 'Details' }).click();
  await page.locator('.viewer aside.panel').getByRole('button', { name: 'blue_sky', exact: true }).click();
  const menu = page.getByRole('menu', { name: /^blue_sky/ });
  await expect(menu.locator('.mpages .mpage')).toHaveCount(1);
  // Capture the overlap when the new page is inserted. Under load even two frames
  // can take longer than the outgoing page's 120 ms fade.
  const transition = await menu.locator('.mpages').evaluateHandle((box) => {
    const state = { overlap: false, reduced: matchMedia('(prefers-reduced-motion: reduce)').matches };
    const observer = new MutationObserver(() => {
      if (box.classList.contains('animating') && box.querySelectorAll('.mpage').length === 2) state.overlap = true;
    });
    observer.observe(box, { childList: true, attributes: true, attributeFilter: ['class'] });
    return () => {
      observer.disconnect();
      return state;
    };
  });
  await menu.getByRole('menuitem', { name: /Namespace/ }).click();
  await expect(menu.getByRole('menuitemradio', { name: 'General' })).toBeVisible();
  await expect(menu.locator('.mpage')).toHaveCount(1); // settled
  await expect(menu.locator('.mpages.animating')).toHaveCount(0);
  const { overlap, reduced } = await transition.evaluate((finish) => finish());
  await transition.dispose();
  if (!reduced) expect(overlap).toBe(true);
});

test('the viewer controls fade after a while untouched; the mouse moving or a tap brings them back; not while a video is paused or the pointer is on them', async ({ page }) => {
  test.setTimeout(45_000);
  await page.goto('/?q=system:type%3Dimage');
  await page.locator('.tile').first().click();
  const top = page.locator('.viewer .top');
  await expect(top).not.toHaveClass(/hide/);
  await expect(top).toHaveClass(/hide/, { timeout: 6000 }); // left alone: gone
  if (isPhone(page)) {
    const box = (await page.locator('.stage').boundingBox())!;
    await page.locator('.stage').tap({ position: { x: box.width / 2, y: box.height / 2 } });
    await expect(top).not.toHaveClass(/hide/);
    return;
  }
  await expect(page.locator('.viewer')).toHaveClass(/idle/); // the cursor hides too
  await page.mouse.move(300, 300);
  await page.mouse.move(320, 310);
  await expect(top).not.toHaveClass(/hide/);
  // The pointer on the controls: they stay.
  const close = (await page.locator('.viewer .top').getByRole('button', { name: 'Close' }).boundingBox())!;
  await page.mouse.move(close.x + close.width / 2, close.y + close.height / 2);
  await page.waitForTimeout(4000);
  await expect(top).not.toHaveClass(/hide/);
  // A paused video: they stay.
  await page.goto('/?q=system:type%3Dvideo');
  await page.locator('.tile').first().click();
  const video = page.locator('.viewer .slide[data-slot="1"] video');
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => !v.paused)).toBe(true);
  await page.keyboard.press(' '); // pause
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(true);
  await page.mouse.move(700, 450);
  await page.waitForTimeout(4000);
  await expect(page.locator('.viewer .top')).not.toHaveClass(/hide/);
});

test('full screen: our viewer, not the browser\'s player - a button in the video controls (and the top bar for a picture), F; it ends with the viewer', async ({ page }, info) => {
  test.skip(info.project.name !== 'desktop-chromium', 'the Fullscreen API: Chromium');
  await page.goto('/?q=system:type%3Dvideo');
  await page.locator('.tile').first().click();
  const fsEl = () => page.evaluate(() => document.fullscreenElement?.className ?? '');
  const btn = page.locator('.viewer .controls').getByRole('button', { name: 'Full screen' });
  await btn.click();
  await expect.poll(fsEl).toContain('viewer'); // the viewer (our player and controls), not the video element
  await expect(page.locator('.viewer .controls').getByRole('button', { name: 'Exit full screen' })).toBeVisible();
  await page.keyboard.press('f');
  await expect.poll(fsEl).toBe('');
  // A picture: the button is in the top bar; F too; closing the viewer ends it.
  await page.goto('/?q=system:type%3Dimage');
  await page.locator('.tile').first().click();
  await page.locator('.viewer .top').getByRole('button', { name: 'Full screen' }).click();
  await expect.poll(fsEl).toContain('viewer');
  await page.locator('.viewer .top').getByRole('button', { name: 'Close' }).click();
  await expect.poll(fsEl).toBe('');
});

test('the top bar stays as the page scrolls (it slid away until 2026-10-25)', async ({ page }) => {
  await page.setViewportSize({ width: 400, height: 700 }); // a long grid
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible();
  const bar = page.locator('header.topbar');
  const grid = page.locator('#grid-scroller');
  const at = async () => (await bar.boundingBox())!.y;
  const y0 = await at();
  await grid.evaluate((el) => el.scrollBy(0, 600));
  await page.waitForTimeout(400);
  expect(await at()).toBe(y0); // down: still there
  await grid.evaluate((el) => el.scrollBy(0, -300));
  await page.waitForTimeout(400);
  expect(await at()).toBe(y0); // up: the same
});

test('videos loop seamlessly: sent back to the start just before the end (never left to end and restart)', async ({ page }, info) => {
  test.skip(info.project.name !== 'desktop-chromium', 'frame timing: Chromium (requestVideoFrameCallback)');
  await page.goto('/?q=system:type%3Dvideo%20system:has_audio');
  await page.locator('.tile').first().click();
  const video = page.locator('.viewer .slide[data-slot="1"] video');
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.duration || 0)).toBeGreaterThan(1);
  const res = await video.evaluate(async (v: HTMLVideoElement) => {
    let last = 0;
    let atSeek = -1;
    let ended = false;
    const track = (_: number, m: { mediaTime: number }) => {
      last = m.mediaTime;
      (v as any).requestVideoFrameCallback(track);
    };
    (v as any).requestVideoFrameCallback(track);
    v.addEventListener('seeking', () => atSeek < 0 && last > 1 && (atSeek = last));
    v.addEventListener('ended', () => (ended = true));
    v.currentTime = v.duration - 0.6;
    await new Promise((r) => v.addEventListener('seeked', r, { once: true }));
    atSeek = -1;
    if (v.paused) await v.play();
    await new Promise((r) => setTimeout(r, 1500));
    return { atSeek, duration: v.duration, ended, now: v.currentTime };
  });
  expect(res.ended).toBe(false);
  expect(res.atSeek).toBeGreaterThan(res.duration - 0.3); // it got to the end...
  expect(res.atSeek).toBeLessThan(res.duration - 0.04); // ...and went back before its last frame (the browser's loop waits for that)
  expect(res.now).toBeLessThan(2); // playing from the start again
});

test('with a mouse, pages scroll with a thin floating bar: no room taken (the page never shifts), shown while scrolling, then gone', async ({ page }, info) => {
  test.skip(info.project.name === 'iphone', 'touch screens keep their own');
  await page.setViewportSize({ width: 1000, height: 420 }); // a page longer than the window
  await page.goto('/settings/library');
  const pageEl = page.locator('.page').first();
  await expect(pageEl).toHaveClass(/oscroll-host/);
  // The browser's bar takes no room.
  expect(await pageEl.evaluate((el) => el.offsetWidth - el.clientWidth)).toBe(0);
  const thumb = page.locator('.oscroll');
  await expect(thumb).not.toHaveClass(/\bon\b/);
  await pageEl.evaluate((el) => (el.scrollTop = 200));
  await expect(thumb).toHaveClass(/\bon\b/);
  const box = (await thumb.boundingBox())!;
  const pb = (await pageEl.boundingBox())!;
  expect(box.x + box.width).toBeGreaterThan(pb.x + pb.width - 6); // at the right edge, over the content
  expect(box.width).toBeLessThanOrEqual(10);
  await expect(thumb).not.toHaveClass(/\bon\b/, { timeout: 3000 }); // fades when idle
  // Dragging the thumb scrolls.
  await page.mouse.move(pb.x + pb.width - 4, pb.y + 40);
  await expect(thumb).toHaveClass(/\bon\b/);
  await pageEl.evaluate((el) => (el.scrollTop = 0));
  await page.waitForTimeout(50);
  const t = (await thumb.boundingBox())!;
  const before = await pageEl.evaluate((el) => el.scrollTop);
  await page.mouse.move(t.x + t.width / 2, t.y + 5);
  await page.mouse.down();
  await page.mouse.move(t.x + t.width / 2, t.y + 60, { steps: 4 });
  await page.mouse.up();
  expect(await pageEl.evaluate((el) => el.scrollTop)).toBeGreaterThan(before + 30);
});

test('the home-screen app has a launch screen for each iPhone size (the splash, drawn by the server), so a start is never blank', async ({ page }, info) => {
  test.skip(info.project.name !== 'desktop-chromium', 'a page and an image: one browser is enough');
  await page.goto('/');
  const links = page.locator('link[rel="apple-touch-startup-image"]');
  expect(await links.count()).toBeGreaterThan(10);
  const href = await page.locator('link[rel="apple-touch-startup-image"][media*="393px"]').getAttribute('href');
  expect(href).toBe('/startup.png?w=1179&h=2556&top=177&scale=3&v=4'); // (v: raised when the logo changes)
  const size = await page.evaluate(async (href) => {
    const r = await fetch(href!, { credentials: 'omit' }); // iOS asks without the login
    const b = new DataView(await r.arrayBuffer());
    return { type: r.headers.get('content-type'), w: b.getUint32(16), h: b.getUint32(20) }; // PNG header
  }, href);
  expect(size).toEqual({ type: 'image/png', w: 1179, h: 2556 });
  expect((await page.request.get('/startup.png?w=99999&h=1&top=0&scale=3')).status()).toBe(400);
});

test('grid: a change under the same search moves tiles by file - the deleted ones fade out where they were, the rest slide up into place', async ({ page }) => {
  test.skip(isPhone(page), 'desktop only');
  await page.goto('/?q=system:type%3Dimage');
  await expect(page.getByText(/^24 files/)).toBeVisible();
  const idAt = (i: number) => page.locator(`.tile[data-i="${i}"]`).getAttribute('data-id');
  const third = await idAt(2);
  // Watch the animations on the tiles.
  await page.evaluate(() => {
    const w = window as any;
    w.__slides = [];
    const orig = Element.prototype.animate;
    Element.prototype.animate = function (this: Element, k: any, o: any) {
      if (this.classList.contains('tile')) w.__slides.push({ id: (this as HTMLElement).dataset.id ?? null, ghost: this.classList.contains('ghost'), from: k?.[0]?.transform ?? '' });
      return orig.call(this, k, o);
    };
  });
  await page.locator('.tile[data-i="0"]').click({ modifiers: ['Control'] });
  await page.locator('.tile[data-i="1"]').click({ modifiers: ['Control'] });
  await page.getByRole('button', { name: 'Delete selected' }).click();
  await confirmIn(page, 'Delete 2');
  await expect(page.getByText(/^22 files/)).toBeVisible();
  await expect(page.locator('.sizer > .ghost')).toHaveCount(0); // faded out, and gone
  expect(await idAt(0)).toBe(third);
  const slides = await page.evaluate(() => (window as any).__slides as { id: string | null; ghost: boolean; from: string }[]);
  expect(slides.filter((s) => s.ghost)).toHaveLength(2);
  // The third file slid from its old place (third in the row) to the first.
  expect(slides.find((s) => s.id === third && !s.ghost)?.from).toMatch(/^translate\((?!0px)/);
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByText(/^24 files/)).toBeVisible();
  expect(await idAt(2)).toBe(third);
});

test('a click on a file with its hover card open: the viewer opens from the card (not from the small tile), and the card is gone', async ({ page }) => {
  test.skip(isPhone(page), 'mouse only');
  await page.goto('/?q=system:type%3Dimage');
  await expect(page.getByText(/^24 files/)).toBeVisible();
  await page.evaluate(() => {
    const w = window as any;
    const orig = Element.prototype.animate;
    Element.prototype.animate = function (this: Element, k: any, o: any) {
      if (this.classList.contains('hero-frame') && !w.__heroFrom) w.__heroFrom = k[0].transform;
      return orig.call(this, k, o);
    };
  });
  const tile = page.locator('.tile[aria-label="png 4000×500"]').first();
  await tile.scrollIntoViewIfNeeded();
  const b = (await tile.boundingBox())!;
  await page.mouse.move(b.x + b.width / 2 - 5, b.y + b.height / 2);
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
  const card = page.locator('.tile.zoomed');
  await expect(card).toHaveCount(1);
  await page.waitForTimeout(500); // fully open
  const cb = (await card.boundingBox())!;
  await page.mouse.down();
  await page.mouse.up();
  await expect(page.locator('.viewer')).toBeVisible();
  const from = await page.evaluate(() => (window as any).__heroFrom as string);
  const [x, y] = from.match(/translate\(([-\d.]+)px, ([-\d.]+)px\)/)!.slice(1).map(Number);
  expect(Math.abs(x - cb.x)).toBeLessThan(3); // the card's place...
  expect(Math.abs(y - cb.y)).toBeLessThan(3);
  expect(Math.abs(x - b.x)).toBeGreaterThan(20); // ...not the tile's
  await expect(card).toHaveCount(0);
});

test('Settings > Stats: the library, imports, downloads, storage and the server at a glance', async ({ page }) => {
  const stats = page.waitForResponse('**/api/stats?days=30&*');
  await page.goto('/settings/stats');
  const library = page.locator('section.card', { has: page.getByRole('heading', { name: 'Media' }) });
  await expect(library.locator('.tile').first()).toContainText('26');
  await expect(library.locator('.legend')).toContainText('Images');
  await expect(library.locator('.legend')).toContainText('Videos');
  // Under the bar: the last kind's numbers end at its right edge.
  const barBox = (await library.locator('.bar').first().boundingBox())!;
  const lastKind = (await library.locator('.legend li').last().locator('.num').boundingBox())!;
  expect(Math.abs(lastKind.x + lastKind.width - (barBox.x + barBox.width))).toBeLessThan(2);
  // The run can cross midnight between seeding the library and opening Stats.
  const days: number[] = (await (await stats).json()).imports;
  expect(days).toHaveLength(30);
  expect(days.reduce((sum, count) => sum + count, 0)).toBe(26);
  const imports = page.locator('section.card', { has: page.getByRole('heading', { name: 'Imports' }) });
  await expect(imports.locator('.col')).toHaveCount(30);
  for (const i of new Set([days.indexOf(Math.max(...days)), days.length - 1])) {
    await imports.locator('.col').nth(i).hover();
    await expect(imports.locator('.readout')).toHaveText(new RegExp(`^${days[i]} on .+`));
  }
  const storage = page.locator('section.card', { has: page.getByRole('heading', { name: 'Storage' }) });
  await expect(storage.getByRole('meter').first()).toBeVisible();
  await expect(storage).toContainText(/ free/);
  await expect(storage).toContainText(/of .+ · /);
  const server = page.locator('section.card', { has: page.getByRole('heading', { name: 'Server' }) });
  await expect(server).toContainText('uptime');
  await expect(server.locator('dd').filter({ hasText: 'Not found' })).toHaveCount(0); // ffmpeg and libvips are there (the tests need them)
  // Nothing wider than the screen, and nothing sticks out of its card.
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  const outside = await page.evaluate(() =>
    [...document.querySelectorAll('section.card')].flatMap((card) => {
      const c = card.getBoundingClientRect();
      return [...card.querySelectorAll('*')].filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && (r.right > c.right + 0.5 || r.left < c.left - 0.5);
      }).map((el) => el.textContent?.slice(0, 40));
    }),
  );
  expect(outside).toEqual([]);
});

test('problem report: errors in the app reach the server log; the report shows, copies and downloads it, without private values', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-chromium', 'one run is enough: the report is made on the server');
  await page.goto('/settings/about');
  await expect(page.getByRole('heading', { name: 'Problem report' })).toBeVisible();
  // An error in the app (as a bug would throw), and a private search in the address.
  await page.evaluate(() => setTimeout(() => { throw new Error('boom from the test'); }));
  await page.waitForTimeout(500);
  const card = page.locator('section.card', { has: page.getByRole('heading', { name: 'Problem report' }) });
  await card.getByRole('button', { name: 'Show' }).click();
  const pre = card.getByLabel('The problem report');
  await expect(pre).toContainText('Vitrine problem report');
  await expect(pre).toContainText('web app error');
  await expect(pre).toContainText('boom from the test');
  await expect(pre).toContainText('where=/settings/about');
  await expect(pre).not.toContainText('test-down'); // a site's name
  await card.getByRole('button', { name: 'Hide' }).click();
  await expect(pre).toHaveCount(0);
  const download = page.waitForEvent('download');
  await card.getByRole('button', { name: 'Download' }).click();
  expect((await download).suggestedFilename()).toMatch(/^vitrine-report-\d{4}-\d\d-\d\d\.txt$/);
});

// New tiles used to animate in different ways by situation, the first line unlike the rest. Now: every new tile a plain
// fade, all starting together, and no picture fading on its own over it.
test('grid: new tiles come in the same way in every situation - one fade, all at once, the first row like the rest', async ({ page }) => {
  test.skip(isPhone(page), 'desktop: the whole library fits on screen');
  await page.addInitScript(() => {
    const w = window as any;
    w.__anims = [];
    w.__fades = 0;
    const orig = Element.prototype.animate;
    Element.prototype.animate = function (this: Element, k: any, o: any) {
      const a = orig.call(this, k, o);
      if (this.classList.contains('tile') && !this.classList.contains('ghost')) w.__anims.push({ a, k, o });
      return a;
    };
    document.addEventListener('transitionrun', (e) => {
      if (e.propertyName === 'opacity' && (e.target as Element).matches?.('.tile .fit img') && (e.target as Element).closest('.tile')!.getAnimations().some((x) => x.id === 'enter')) w.__fades++;
    });
  });
  const check = async (what: string, atLeast: number) => {
    await expect.poll(() => page.evaluate(() => (window as any).__anims.filter((x: any) => x.a.id === 'enter').length), { message: what }).toBeGreaterThanOrEqual(atLeast);
    await page.waitForTimeout(800);
    const r = await page.evaluate(() => {
      const w = window as any;
      const enter = w.__anims.filter((x: any) => x.a.id === 'enter');
      const starts = enter.map((x: any) => x.a.startTime as number);
      const out = {
        spread: Math.max(...starts) - Math.min(...starts),
        delays: enter.filter((x: any) => x.o?.delay).length,
        lengths: [...new Set(enter.map((x: any) => x.o.duration))],
        scaled: enter.filter((x: any) => JSON.stringify(x.k).includes('scale') || JSON.stringify(x.k).includes('transform')).length,
        fades: w.__fades,
      };
      w.__anims = [];
      w.__fades = 0;
      return out;
    });
    expect(r, what).toEqual({ spread: expect.any(Number), delays: 0, lengths: [260], scaled: 0, fades: 0 });
    expect(r.spread, what).toBeLessThan(40);
  };
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible();
  await check('the first results', 20);
  await page.goto('/?q=red');
  await expect(page.getByText(/^2 files/)).toBeVisible();
  await check('another search, opened', 2);
  await page.getByRole('button', { name: 'Remove red from the search' }).click();
  await expect(page.getByText(/^26 files/)).toBeVisible();
  await check('a chip removed', 20);
  const box = page.getByRole('combobox', { name: 'Search' });
  await box.fill('landscape ');
  await expect(page.locator('.bar .chip', { hasText: 'landscape' })).toBeVisible();
  await page.getByRole('button', { name: 'Clear' }).first().click();
  await expect(page.getByText(/^26 files/)).toBeVisible();
  await check('a chip added, then the search cleared', 1);
});

test('grid: pictures slow to come never hold new tiles back for more than a moment; each then fades in over its tile', async ({ page }) => {
  test.skip(isPhone(page), 'desktop: the whole library fits on screen');
  await page.goto('/?q=red');
  await expect(page.getByText(/^2 files/)).toBeVisible();
  await page.waitForTimeout(800);
  await page.route('**/thumbs/**', async (route) => {
    await new Promise((r) => setTimeout(r, 1500));
    await route.fallback();
  });
  await page.getByRole('button', { name: 'Remove red from the search' }).click();
  await expect(page.getByText(/^26 files/)).toBeVisible();
  const sinceList = Date.now();
  await expect
    .poll(() => page.evaluate(() => document.getAnimations().some((a) => a.id === 'enter' && a.playState === 'running')), { intervals: [20] })
    .toBe(true);
  expect(Date.now() - sinceList).toBeLessThan(800);
  // And the pictures all get there.
  await expect.poll(() => page.locator('.sizer > .tile img:not(.in)').count(), { timeout: 8000 }).toBe(0);
});

test('grid: removing a chip from the search animates too - files in both lists slide from where they were, the others fade in', async ({ page }) => {
  test.skip(isPhone(page), 'desktop: the whole library fits on screen');
  await page.goto('/?q=red');
  await expect(page.getByText(/^2 files/)).toBeVisible();
  const first = await page.locator('.tile[data-i="0"]').getAttribute('data-id');
  await page.evaluate(() => {
    const w = window as any;
    w.__anims = [];
    const orig = Element.prototype.animate;
    Element.prototype.animate = function (this: Element, k: any, o: any) {
      if (this.classList.contains('tile')) w.__anims.push({ id: (this as HTMLElement).dataset.id ?? null, from: k?.[0]?.transform ?? '', fade: k?.[0]?.opacity === 0 });
      return orig.call(this, k, o);
    };
  });
  await page.getByRole('button', { name: 'Remove red from the search' }).click();
  await expect(page.getByText(/^26 files/)).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as any).__anims.length)).toBeGreaterThan(10);
  const anims = await page.evaluate(() => (window as any).__anims as { id: string | null; from: string; fade: boolean }[]);
  const at = Number(await page.locator(`.tile[data-id="${first}"]`).getAttribute('data-i'));
  expect(at).toBeGreaterThan(0); // it moved...
  expect(anims.find((a) => a.id === first)?.from).toBe('translate(0px, 0px)'); // ...sliding from its old place (the first)
  expect(anims.filter((a) => a.fade).length).toBeGreaterThan(10); // the newcomers fade in
});

test('hover backgrounds change at once everywhere (no fade: two neighbors crossfading flickered)', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-chromium', 'styles: one browser is enough');
  // Every clickable thing on each screen: its background must not be animated.
  const fading = () =>
    page.evaluate(() => {
      const out: string[] = [];
      for (const el of document.querySelectorAll<HTMLElement>('button, a, [role="option"], [role="menuitem"], [role="tab"], .tab, .chip, li')) {
        const cs = getComputedStyle(el);
        const props = cs.transitionProperty.split(',').map((p) => p.trim());
        const durs = cs.transitionDuration.split(',').map((d) => parseFloat(d));
        const bad = props.some((p, i) => (p === 'all' || p.startsWith('background')) && (durs[i] ?? durs[0]) > 0);
        if (bad) out.push(`${el.tagName.toLowerCase()}.${[...el.classList].join('.')} "${(el.textContent ?? '').trim().slice(0, 20)}"`);
      }
      return out;
    });
  for (const path of ['/?q=blue_sky', '/downloads', '/settings/library', '/settings/stats', '/tags/all', '/duplicates']) {
    await page.goto(path);
    await page.waitForTimeout(500);
    expect(await fading(), path).toEqual([]);
  }
  // The viewer, with its details open.
  await page.goto('/');
  await page.locator('.tile').first().click();
  await page.keyboard.press('i');
  await page.waitForTimeout(500);
  expect(await fading(), 'viewer').toEqual([]);
  // The search bar's buttons: moving from one to the next, only the second is lit a frame later.
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await page.goto('/?q=blue_sky');
  const filter = page.getByRole('button', { name: /Filters?/ }).first();
  const star = page.getByRole('button', { name: /Saved|star/i }).first();
  const a = (await filter.boundingBox())!;
  const b = (await star.boundingBox())!;
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.waitForTimeout(100);
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
  const bg = await page.evaluate(async ([f, s]) => {
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    const at = (x: number, y: number) => getComputedStyle(document.elementFromPoint(x, y)!.closest('button')!).backgroundColor;
    return [at(f[0], f[1]), at(s[0], s[1])];
  }, [[a.x + a.width / 2, a.y + a.height / 2], [b.x + b.width / 2, b.y + b.height / 2]]);
  expect(bg[0]).toBe('rgba(0, 0, 0, 0)');
  expect(bg[1]).not.toBe('rgba(0, 0, 0, 0)');
});

test('favorites: the heart in the viewer (and L), a heart on the tile, the file menu, the selection bar; the menu opens them, newest first', async ({ page }) => {
  test.skip(isPhone(page), 'mouse and keys (phones: the same heart in the viewer)');
  await page.goto('/?q=system:type%3Dimage');
  await expect(page.getByText(/^24 files/)).toBeVisible();
  const idOf = (i: number) => page.locator(`.tile[data-i="${i}"]`).getAttribute('data-id');
  const [first, third] = [await idOf(0), await idOf(2)];
  // The viewer's heart.
  await page.locator('.tile[data-i="2"]').click();
  const heart = page.locator('.viewer').getByRole('button', { name: 'Favorite' });
  await expect(heart).toHaveAttribute('aria-pressed', 'false');
  await heart.click();
  await expect(heart).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('l'); // the first file, by key
  await expect(heart).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Escape');
  await expect(page.locator(`.tile[data-id="${third}"] .fav-badge`)).toBeVisible();
  await expect(page.locator(`.tile[data-id="${first}"] .fav-badge`)).toBeVisible();
  // The menu's Favorites: both, the newest favorite first (the first file, by key).
  await page.getByRole('button', { name: 'Menu' }).click();
  await unfold(page, 'library');
  await page.locator('#nav-drawer').getByRole('button', { name: 'Favorites' }).click();
  await expect(page.getByText(/^2 files/)).toBeVisible();
  // A page of its own: no "favorite" chip in the search bar, its own placeholder,
  // its own default order (newest favorite first) - not marked as changed.
  await expect(page).toHaveURL(/\/favorites$/);
  await expect(page.locator('.library header .chip')).toHaveCount(0);
  await expect(page.getByPlaceholder('Favorites tag search')).toBeVisible();
  await expect(page.locator('.library header .changed')).toHaveCount(0);
  await expect(page.locator('.library header .filt .dot')).toHaveCount(0); // no "not the default order" dot
  expect(await idOf(0)).toBe(first);
  expect(await idOf(1)).toBe(third);
  await page.getByRole('button', { name: 'Menu' }).click();
  await expect(page.locator('#nav-drawer').getByRole('button', { name: 'Favorites' })).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('#nav-drawer').getByRole('button', { name: 'Everything' })).not.toHaveAttribute('aria-current', 'page');
  await page.keyboard.press('Escape');
  // A tag typed here searches within the favorites (the library has four blue_sky files; these two aren't).
  await page.getByPlaceholder('Favorites tag search').fill('blue_sky ');
  await expect(page.getByText('Nothing matches this search.')).toBeVisible();
  await page.getByRole('button', { name: 'Remove blue_sky from the search' }).click();
  await expect(page.getByText(/^2 files/)).toBeVisible();
  // The file menu: removed from favorites, the list follows.
  await page.locator('.tile[data-i="0"]').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Remove from favorites' }).click();
  await expect(page.getByText(/^1 file\b/)).toBeVisible();
  // The selection bar: back again (from the whole library).
  await page.goto('/?q=system:type%3Dimage');
  await page.locator(`.tile[data-id="${first}"]`).click({ modifiers: ['Control'] });
  await page.locator(`.tile[data-id="${third}"]`).click({ modifiers: ['Control'] });
  await page.getByRole('button', { name: 'Add selected to favorites' }).click();
  await expect(page.locator('.fav-badge')).toHaveCount(2);
  // Both favorites now: the selection's heart removes them.
  await page.getByRole('button', { name: 'Remove selected from favorites' }).click();
  await expect(page.locator('.fav-badge')).toHaveCount(0);
});

test('video controls: the volume sits beside play; its slider opens to the right, moving only the time (the buttons on the right stay put)', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-chromium', 'a mouse, and a browser that lets a page set the volume');
  await page.goto('/?q=system:type%3Dvideo%20system:has_audio');
  await page.locator('.tile').first().click();
  const bar = page.locator('.viewer .bottom');
  await expect(bar).toBeVisible();
  const play = bar.getByRole('button', { name: /^(Play|Pause)$/ });
  const speaker = bar.getByRole('button', { name: /^(Mute|Unmute)$/ });
  const loop = bar.getByRole('button', { name: 'Loop' });
  const time = bar.locator('.time');
  const [p, s, t] = [(await play.boundingBox())!, (await speaker.boundingBox())!, (await time.boundingBox())!];
  expect(s.x).toBeGreaterThan(p.x); // play, then the speaker, then the time
  expect(t.x).toBeGreaterThan(s.x);
  const loopBefore = (await loop.boundingBox())!.x;
  await speaker.hover();
  const slider = bar.getByRole('slider', { name: 'Volume' });
  await expect.poll(async () => (await slider.boundingBox())?.width ?? 0).toBeGreaterThan(60);
  await page.waitForTimeout(250); // the opening
  expect((await time.boundingBox())!.x).toBeGreaterThan(t.x + 50); // the time moved along...
  expect((await loop.boundingBox())!.x).toBe(loopBefore); // ...the loop button didn't
});

test('Favorites keeps its own search and order: its default order is a setting; switching to Everything and back keeps each page\'s search', async ({ page }) => {
  test.skip(isPhone(page), 'the menu is the same on phones; one run is enough');
  const ids: number[] = await page.evaluate(async () => (await (await fetch('/api/search?q=system:type%3Dimage&limit=2')).json()).ids);
  await page.evaluate(async (ids) => {
    for (const id of ids) {
      await fetch('/api/favorite', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: [id], on: true }) });
      await new Promise((r) => setTimeout(r, 20)); // (distinct times)
    }
  }, ids);
  // Settings > Library: Favorites sort, oldest favorite first.
  await page.goto('/settings/library');
  await page.getByRole('button', { name: 'Favorites sort' }).click();
  await expect(page.getByRole('button', { name: 'Favorites sort' })).toHaveText(/Favorited - newest first/); // the default
  await page.getByRole('menu', { name: 'Favorites sort' }).getByRole('menuitemradio', { name: /Favorited/ }).click();
  await page.getByRole('menu', { name: 'Favorited' }).getByRole('menuitemradio', { name: 'Oldest first' }).click();
  await expect(page.getByRole('button', { name: 'Favorites sort' })).toHaveText(/Favorited - oldest first/);
  await page.goto('/?q=red');
  await expect(page.getByText(/^2 files/)).toBeVisible();
  await page.getByRole('button', { name: 'Menu' }).click();
  await unfold(page, 'library');
  await page.locator('#nav-drawer').getByRole('button', { name: 'Favorites' }).click();
  await expect(page.getByText(/^2 files/)).toBeVisible();
  await expect(page.locator('.tile[data-i="0"]')).toHaveAttribute('data-id', String(ids[0])); // the oldest favorite first
  await expect(page.locator('.library header .changed')).toHaveCount(0); // that's this page's default
  await expect(page.locator('.library header .filt .dot')).toHaveCount(0);
  // The sort menu agrees: this page's order is its default (no Reset offered).
  await page.getByRole('button', { name: 'Filters' }).click();
  await expect(page.getByText(/^Favorited/).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Reset to default' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Filters' }).click(); // closed again
  await expect(page.getByRole('button', { name: 'Filters' })).toHaveAttribute('aria-expanded', 'false');
  // Everything comes back to its own search (red), Favorites to its own (none).
  await page.getByRole('button', { name: 'Menu' }).click();
  await page.locator('#nav-drawer').getByRole('button', { name: 'Everything' }).click();
  await expect(page.locator('.library header .chip', { hasText: 'red' })).toBeVisible();
  await expect(page.getByText(/^2 files/)).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/\/favorites/);
  await expect(page.locator('.library header .chip')).toHaveCount(0);
  await page.evaluate((ids) => fetch('/api/favorite', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids, on: false }) }), ids);
  await page.evaluate(() => fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ favoritesSort: 'favorite' }) }));
});

test('Favorites: unfavoriting in the viewer moves on to the next favorite; the last one closes the viewer; Undo brings it back', async ({ page }) => {
  test.skip(isPhone(page), 'keys; the same on phones with the heart');
  const ids: number[] = await page.evaluate(async () => (await (await fetch('/api/search?q=system:type%3Dimage&limit=2')).json()).ids);
  await page.evaluate((ids) => fetch('/api/favorite', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids, on: true }) }), ids);
  await page.goto('/favorites');
  await expect(page.getByText(/^2 files/)).toBeVisible();
  await page.locator('.tile[data-i="0"]').click();
  await expect(page.getByText(/^1 \/ 2/)).toBeVisible();
  await page.keyboard.press('l');
  await expect(page.getByText(/^1 \/ 1/)).toBeVisible(); // the other favorite now
  await expect(page.locator('.viewer').getByRole('button', { name: 'Favorite' })).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('l'); // the last one
  await expect(page.locator('.viewer')).toHaveCount(0);
  await expect(page.getByText('No favorites yet. Tap the heart on a file to add it.')).toBeVisible();
  await page.getByRole('button', { name: 'Undo' }).last().click();
  await expect(page.getByText(/^1 file\b/)).toBeVisible();
  await page.evaluate((ids) => fetch('/api/favorite', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids, on: false }) }), ids);
});

test('the viewer closed while a favorite change is on its way stays closed (it used to open again when the answer came)', async ({ page }) => {
  test.skip(isPhone(page), 'keys');
  await page.goto('/?q=system:type%3Dimage');
  await page.locator('.tile[data-i="0"]').click();
  await expect(page.locator('.viewer')).toBeVisible();
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  await page.route('**/api/favorite', async (route) => {
    await held;
    await route.continue();
  });
  await page.keyboard.press('l');
  await page.keyboard.press('Escape');
  await expect(page.locator('.viewer')).toHaveCount(0);
  release();
  await page.waitForResponse('**/api/favorite');
  await page.waitForTimeout(300);
  await expect(page.locator('.viewer')).toHaveCount(0);
  const id = Number(await page.locator('.tile[data-i="0"]').getAttribute('data-id'));
  await page.evaluate((id) => fetch('/api/favorite', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: [id], on: false }) }), id);
});

test('starting the app: the empty-library welcome (with its download form) never flashes before the first search has answered', async ({ page }) => {
  // A device that has synced before starts on its saved settings and waits up to 1.5 s for the
  // server's copy before the first search: a first visit, then a start with the settings slow to
  // come (held in the page itself - the service worker answers the page's requests on a reload).
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible();
  await page.addInitScript(() => {
    const orig = window.fetch;
    window.fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/api/settings') && (!init?.method || init.method === 'GET')) return new Promise((r) => setTimeout(r, 1200)).then(() => orig(input, init));
      return orig(input, init);
    };
  });
  // Anything that ever shows the welcome or a 0 count during the start is noted.
  await page.addInitScript(() => {
    new MutationObserver(() => {
      const w = window as any;
      if (document.body?.textContent?.includes('Welcome to Vitrine')) w.__welcome = true;
      if (/^0 files/.test(document.querySelector('.count')?.textContent ?? '')) w.__zero = true;
    }).observe(document, { childList: true, subtree: true, characterData: true });
  });
  await page.reload();
  await expect(page.getByText(/^26 files/)).toBeVisible();
  expect(await page.evaluate(() => [(window as any).__welcome ?? false, (window as any).__zero ?? false])).toEqual([false, false]);
});

test('saved searches menu: a tab\'s new-files dot sits close at the top right of its name', async ({ page }) => {
  await page.route('**/api/saved*', (r) => (r.request().method() === 'GET' ? r.fulfill({ json: { saved: [{ id: 999, name: 'Sky', query: 'blue_sky', sort: '' }] } }) : r.continue()));
  await page.route('**/api/news*', (r) => r.fulfill({ json: { saved: [{ id: 999, new: 3 }], groups: [{ tag: 'some_group', new: 2, tags: ['blue_sky'], preview: [] }] } }));
  await page.goto('/');
  await page.getByRole('button', { name: /^Saved searches/ }).click();
  const tabs = page.getByRole('dialog', { name: 'Saved searches' }).getByRole('tab');
  await expect(tabs.first().locator('.tab-dot')).toBeVisible();
  await page.waitForTimeout(500); // (its opening, the dot's pop)
  for (const tab of await tabs.all()) {
    const m = await tab.evaluate((b) => {
      const name = b.querySelector('.tab-name')!;
      const range = document.createRange();
      range.selectNodeContents(name.firstChild!);
      const word = range.getBoundingClientRect();
      const dot = name.querySelector('.tab-dot')!.getBoundingClientRect();
      const box = b.getBoundingClientRect();
      return { gap: dot.left - word.right, above: dot.top - word.top, inside: box.right - dot.right };
    });
    expect(m.gap).toBeGreaterThanOrEqual(0);
    expect(m.gap).toBeLessThanOrEqual(2);
    expect(m.above).toBeLessThanOrEqual(2);
    expect(m.inside).toBeGreaterThan(0);
  }
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('saved searches menu: NEW pills on saved searches and group (parent) tags with files since they were last opened; the star shows a dot; opening one marks its new files NEW', async ({ page }) => {
  // (one browser is enough; it cleans up after itself - the saved-searches test only looks at its own anyway)
  test.skip(test.info().project.name !== 'desktop-chromium', 'one run is enough (the same menu everywhere)');
  const post = (url: string, body: unknown) =>
    page.evaluate(async ([url, body]) => (await fetch(url as string, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json(), [url, body]);
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible();
  const { id } = await post('/api/saved', { name: 'Sky', query: 'blue_sky', sort: '' });
  await post('/api/relations', { kind: 'parent', action: 'add', from: 'landscape', to: 'favorite_artists' });
  // Last opened long ago: their files all count as new.
  await post('/api/seen', { key: 'saved:' + id, at: 1 });
  await post('/api/seen', { key: 'tag:favorite_artists', at: 1 });
  await page.reload();
  const star = page.getByRole('button', { name: /^Saved searches/ });
  await expect(star.locator('.dot')).toBeVisible();
  await star.click();
  const panel = page.getByRole('dialog', { name: 'Saved searches' });
  await expect(panel.getByRole('button', { name: /Sky/ }).locator('.new-pill')).toHaveText('4 new');
  // (the groups: a tab of their own)
  await panel.getByRole('tab', { name: 'Parents' }).click();
  const group = panel.getByRole('button', { name: /favorite artists|favorite_artists/ });
  await expect(group.locator('.new-pill')).toHaveText('4 new');
  await expect(group).toContainText('1 tag');
  await expect(group).toContainText('landscape'); // (its tags)
  await panel.getByRole('tab', { name: 'Saved' }).click();
  // Opening Sky: its four files are NEW in the grid; its pill is gone, the group's stays (the button's dot too).
  await panel.getByRole('button', { name: /Sky/ }).click();
  await expect(page.locator('.topbar .count')).toHaveText(/^4 files/);
  await expect(page.locator('.tile .new-badge')).toHaveCount(4);
  await star.click();
  await expect(panel.getByRole('button', { name: /Sky/ }).locator('.new-pill')).toHaveCount(0);
  await panel.getByRole('tab', { name: 'Parents' }).click();
  await expect(group.locator('.new-pill')).toHaveText('4 new');
  // The group: the same, then nothing new anywhere - no dot.
  await group.click();
  await expect(page.locator('.tile .new-badge')).toHaveCount(4);
  await expect(star.locator('.dot')).toHaveCount(0);
  // Another search: the usual NEW files again (none here).
  await page.getByRole('button', { name: 'Remove favorite_artists from the search' }).or(page.getByRole('button', { name: /^Remove .* from the search$/ })).first().click();
  await expect(page.locator('.tile .new-badge')).toHaveCount(0);
  await post('/api/relations', { kind: 'parent', action: 'remove', from: 'landscape', to: 'favorite_artists' });
  await post(`/api/saved/${id}/remove`, {});
});

test('desktop: the search bar is exactly as wide as the thumbnail grid', async ({ page }) => {
  test.skip(isPhone(page), 'desktop');
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible();
  const bar = (await page.getByRole('group', { name: 'Search' }).boundingBox())!;
  const tiles = await page.locator('.tile').evaluateAll((els) => els.map((e) => e.getBoundingClientRect()).map((r) => [r.left, r.right]));
  const left = Math.min(...tiles.map((t) => t[0]));
  const right = Math.max(...tiles.map((t) => t[1]));
  expect(Math.abs(bar.x - left)).toBeLessThan(1);
  expect(Math.abs(bar.x + bar.width - right)).toBeLessThan(1);
});

test('new download (wide screens): option labels above their fields; a long group name is cut short, never over the Subscribe button', async ({ page }) => {
  test.skip(isPhone(page), 'the wide layout (phones stack the options already)');
  await page.setViewportSize({ width: 900, height: 800 });
  const g = await page.evaluate(async () =>
    (await fetch('/api/sub-groups', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ site: 'safebooru', name: 'A very long group name that goes on and on and on' }) })).json(),
  );
  await page.goto('/downloads');
  const form = page.locator('form.add');
  // A schedule and the group (the site the form starts on: safebooru.org).
  await expect(form).toContainText('safebooru.org');
  await form.getByRole('button', { name: 'Repeat' }).click();
  await page.getByRole('option', { name: 'Every hour' }).click();
  await form.getByRole('button', { name: 'Group' }).click();
  await page.getByRole('option', { name: /A very long group name/ }).click();
  const groupBtn = (await form.getByRole('button', { name: 'Group' }).boundingBox())!;
  const go = (await form.getByRole('button', { name: /Subscribe/ }).boundingBox())!;
  expect(groupBtn.x + groupBtn.width).toBeLessThanOrEqual(go.x); // never over the button
  // The labels sit above their fields.
  const label = (await form.locator('.group-opt .opt-label').boundingBox())!;
  expect(label.y + label.height).toBeLessThanOrEqual(groupBtn.y + 1);
  await page.evaluate((id) => fetch(`/api/sub-groups/${id}/remove`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }), g.id);
});

test('downloads: failed files are listed (post, site, search, why); a retry runs in the queue of its site, then says how it went', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-chromium', 'one run is enough');
  let posts = [
    { site: 'safebooru', post: '111', url: 'https://safebooru.org/index.php?page=post&s=view&id=111', query: 'blue_sky', error: 'store: copy: unexpected EOF', at: Date.now() - 120_000, reason: 'connection' },
    { site: 'safebooru', post: '1152003385209828810', query: 'blue_sky', error: 'the post has no file URL', at: Date.now() - 7_200_000, reason: 'other' },
  ];
  type Job = { site: string; post: string; query: string; started: number; finished?: number; outcome?: string; error?: string; waiting?: boolean };
  // (one more behind the site's other retries, waiting its turn)
  let retries: Job[] = [{ site: 'safebooru', post: '222', query: 'blue_sky', started: Date.now() - 1000, waiting: true }];
  const retried: string[] = [];
  await page.route('**/api/failed-posts', (route) => route.fulfill({ json: { posts, reasons: Object.fromEntries(posts.map((p) => [p.reason, 1])) } }));
  await page.route('**/api/downloads', async (route) => {
    const json = await (await route.fetch()).json();
    route.fulfill({ json: { ...json, retries } });
  });
  // The server tries it in the background: here it has already finished by the next look.
  await page.route('**/api/failed-posts/retry', async (route) => {
    const { post } = route.request().postDataJSON();
    retried.push(post);
    const job: Job = { site: 'safebooru', post, query: 'blue_sky', started: Date.now(), finished: Date.now() };
    if (post === '111') {
      posts = posts.filter((p) => p.post !== '111');
      job.outcome = 'downloaded';
    } else {
      job.outcome = 'failed';
      job.error = 'still broken';
    }
    retries = [...retries.filter((r) => r.post !== post), job];
    return route.fulfill({ status: 202, json: { started: true } });
  });
  await page.goto('/downloads');
  const card = page.locator('section.card', { has: page.getByRole('heading', { name: 'Failed files' }) });
  const queue = page.locator('section.card', { has: page.getByRole('heading', { name: 'Queue' }) });
  await dlTab(page, 'History');
  // (grouped by why: a connection problem, and something else)
  await expect(card.locator('.reason-block')).toHaveCount(2);
  await expect(card.locator('.stack .item')).toHaveCount(2);
  await unfoldStacks(card);
  await expect(card.getByRole('link', { name: 'Post 111' })).toHaveAttribute('href', /id=111/);
  await expect(card).toContainText('blue_sky');
  await expect(card).toContainText('unexpected EOF');
  await card.getByRole('button', { name: 'Retry post 111' }).click();
  // In the queue with its result (Downloaded), gone from the failed files.
  await dlTab(page, 'Queue');
  await expect(queue.locator('.stack .item', { hasText: 'Post 111' }).locator('.state')).toHaveText('Downloaded');
  await expect(queue.locator('.stack .item', { hasText: 'Post 222' }).locator('.state')).toHaveText('Waiting');
  await dlTab(page, 'History');
  await expect(card.locator('.stack .item')).toHaveCount(1);
  await card.getByRole('button', { name: 'Retry post 1152003385209828810' }).click(); // a Mastodon-sized ID: sent back exactly (as text)
  await expect(page.getByText(/Post 1152003385209828810 failed again: still broken/)).toBeVisible(); // (an error: it pops up)
  await expect(card.locator('.stack .item')).toHaveCount(1);
  expect(retried).toEqual(['111', '1152003385209828810']);
});

test('downloads: more failed files than are listed - the real number, and Retry all and Dismiss all are for every one', async ({ page }) => {
  const now = Date.now();
  const posts = Array.from({ length: 100 }, (_, i) => ({ site: 'safebooru', post: String(900 - i), query: 'blue_sky', error: 'store: open /files/tmp/put-1: no space left on device', at: now - i * 1000, reason: 'space' }));
  let left = 3408;
  let more = 0;
  const asked: object[] = [];
  await page.route('**/api/failed-posts', (route) => route.fulfill({ json: { posts: left ? posts : [], reasons: left ? { space: left } : {} } }));
  await page.route('**/api/downloads', async (route) => {
    const json = await (await route.fetch()).json();
    const retries = more ? [{ site: 'safebooru', post: '900', query: 'blue_sky', started: now, waiting: true }] : [];
    route.fulfill({ json: { ...json, retries, retries_more: more ? { safebooru: more } : {} } });
  });
  for (const what of ['retry', 'dismiss'])
    await page.route('**/api/failed-posts/' + what, (route) => {
      asked.push({ what, ...route.request().postDataJSON() });
      const n = left;
      left = 0;
      if (what === 'retry') more = n - 1;
      return route.fulfill({ json: what === 'retry' ? { retrying: n } : { dismissed: n } });
    });
  await page.goto('/downloads');
  await dlTab(page, 'History');
  const block = page.locator('.reason-block', { hasText: 'The disk was full' });
  await expect(block.locator('.count')).toHaveText('3,408');
  await expect(block).toContainText('The newest 100 are listed');
  // Dismiss all of so many asks first.
  await block.getByRole('button', { name: 'Dismiss all' }).click();
  await expect(page.getByRole('alertdialog')).toContainText('Dismiss 3,408 failed files?');
  await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }).click();
  expect(asked).toEqual([]);
  // Retry all: one request for all of them (up to the newest shown), and the queue counts every one.
  await block.getByRole('button', { name: 'Retry all' }).click();
  await expect(block).toHaveCount(0);
  expect(asked).toEqual([{ what: 'retry', reason: 'space', until: now }]);
  await expect(page.locator('.summary').getByRole('button', { name: '3,408 running' })).toBeVisible();
});

test('downloads: a full disk says so at the top - every download waits for space, how much is free and needed', async ({ page }) => {
  let full: object | null = { since: Date.now() - 60_000, path: '/files/tmp', free: 12 * 1024 * 1024, need: 1024 * 1024 * 1024, reason: 'store: open /files/tmp/put-1: no space left on device' };
  await page.route('**/api/downloads', async (route) => {
    const json = await (await route.fetch()).json();
    route.fulfill({ json: { ...json, disk_full: full } });
  });
  await page.goto('/downloads');
  const line = page.locator('.page-inner > .paused-line', { hasText: 'The disk is full' });
  await expect(line).toContainText('every download waits until 1.0 GB is free (12 MB now)');
  await expect(line).toContainText('no space left on device');
  // Space again: gone (the page looks again as downloads change).
  full = null;
  await page.reload();
  await expect(page.getByText('The disk is full')).toHaveCount(0);
});

test('"I came" button (off by default): counted in the viewer with Undo; Rankings shows the total, days, files, tags; "See all" sorts the library by count', async ({ page }) => {
  test.skip(isPhone(page), 'keys; the same button on phones');
  const set = (v: boolean) =>
    page.evaluate((v) => fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cameButton: v }) }), v);
  // (nothing counted to start with: another test on this server may have pressed it - the video test does)
  await page.goto('/api/health');
  await page.evaluate(() => fetch('/api/climax/clear', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }));
  // Off: no button, no Rankings in the menu.
  await page.goto('/?q=blue_sky');
  await page.locator('.tile[data-i="0"]').click();
  await expect(page.locator('.viewer').getByRole('button', { name: /^I came/ })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Menu' }).click();
  await expect(page.locator('#nav-drawer').getByRole('button', { name: 'I came', exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');
  // On (Settings > Viewing, shared). Every press is noted, to take them back at the end.
  await set(true);
  const presses: number[] = [];
  page.on('response', async (res) => {
    if (res.url().endsWith('/api/climax') && res.request().method() === 'POST') presses.push((await res.json()).id);
  });
  await page.goto('/?q=blue_sky');
  const id = await page.locator('.tile[data-i="0"]').getAttribute('data-id');
  await page.locator('.tile[data-i="0"]').click();
  const came = page.locator('.viewer').getByRole('button', { name: /^I came/ });
  await came.click();
  await expect(came).toHaveAccessibleName('I came (1 so far)');
  await page.keyboard.press('c');
  await expect(came).toHaveAccessibleName('I came (2 so far)');
  await page.getByRole('button', { name: 'Undo' }).last().click();
  await expect(came).toHaveAccessibleName('I came (1 so far)');
  // The details: the count, with Remove one and Reset.
  await page.keyboard.press('c');
  await page.keyboard.press('i');
  const row = page.locator('.came-row');
  await expect(row).toContainText('2 times');
  await row.getByRole('button', { name: 'Remove one' }).click(); // (an icon button: its label for screen readers)
  await expect(row).toContainText('1 time');
  await expect(came).toHaveAccessibleName('I came (1 so far)');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  // Rankings.
  await page.getByRole('button', { name: 'Menu' }).click();
  await page.locator('#nav-drawer').getByRole('button', { name: 'I came', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'I came' })).toBeVisible();
  await expect(page.locator('.tiles .tile').first()).toContainText('1');
  await expect(page.locator('ol.files li')).toHaveCount(1);
  await expect(page.locator('ol.bars').first()).toContainText('blue sky');
  await page.getByRole('radio', { name: 'All time' }).click();
  await expect(page.getByRole('radio', { name: 'All time' })).toHaveAttribute('aria-checked', 'true');
  await page.getByRole('button', { name: 'See all' }).click();
  await expect(page.getByText(/^1 file\b/)).toBeVisible();
  await expect(page.locator('.tile[data-i="0"]')).toHaveAttribute('data-id', id!);
  // (a page of its own: the library's search untouched; Back is the I came page again)
  await expect(page).toHaveURL(/\/view\?/);
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'I came' })).toBeVisible();
  await page.getByRole('button', { name: 'Menu' }).click();
  await unfold(page, 'library');
  await page.locator('#nav-drawer').getByRole('button', { name: 'Everything', exact: true }).click();
  await expect(page.locator('.bar .chip')).toHaveText([/blue_sky/]); // (the library's own search, as it was)
  // A ranked file tapped: just the viewer, on it; closing it is the I came page again.
  await page.goto('/rankings?period=all');
  await page.locator('ol.files li button.file').first().click();
  await expect(page.locator('.viewer')).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/view\\?.*f=${id}`));
  await expect(page.locator('.library')).toBeHidden(); // (the results page out of sight under it)
  await page.keyboard.press('Escape');
  await expect(page.locator('.viewer')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'I came' })).toBeVisible();
  await expect(page).toHaveURL(/\/rankings/);
  // Clear all (the I came page): asks first, then nothing counted.
  await page.goto('/rankings');
  await page.getByRole('button', { name: 'Clear all' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Clear all' }).click();
  await expect(page.getByText('Nothing counted yet')).toBeVisible();
  // Clean up: the presses taken back, the button off again.
  for (const p of presses) await page.evaluate((id) => fetch('/api/climax/undo', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }) }), p);
  await set(false);
});

test('desktop: the fast scroller sits at the very right edge of the page (past the grid\'s side gap)', async ({ page }) => {
  test.skip(isPhone(page), 'desktop');
  await page.setViewportSize({ width: 1300, height: 300 }); // a grid over three screens tall: the fast scroller shows
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible();
  const fast = page.locator('.fast');
  await expect(fast).toHaveCount(1);
  const r = await fast.evaluate((el) => el.getBoundingClientRect().right);
  expect(Math.abs(r - 1300)).toBeLessThan(1);
});

test('live updates come back by themselves after a server restart (the stream refused for a while: opened again, the page catches up)', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-chromium', 'one browser is enough');
  let refused = 0;
  let opened = 0;
  await page.route('**/api/events', async (route) => {
    if (refused < 2) {
      refused++;
      return route.fulfill({ status: 502, body: 'Bad Gateway' }); // (the proxy while the server is down)
    }
    opened++;
    return route.continue();
  });
  await page.goto('/downloads');
  // Refused twice - the browser itself gives up after an error answer - then opened again (1 s, 2 s later).
  await expect.poll(() => opened, { timeout: 10_000 }).toBeGreaterThan(0);
  expect(refused).toBe(2);
  // And it works: a change on the server shows without polling's 20 s wait.
  await page.waitForTimeout(500);
  const d = await page.evaluate(async () => (await (await fetch('/api/downloads', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ site: 'test-slow', query: 'live_again', max_posts: 0 }) })).json()));
  await expect(page.locator('.stack .item', { hasText: 'live_again' }).first()).toBeVisible({ timeout: 3000 });
  await page.evaluate((id) => fetch(`/api/downloads/${id}/remove`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }), d.id);
});

test('the menu scrolls when it is taller than the window', async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 360 }); // too short for every item
  await page.goto('/');
  await page.getByRole('button', { name: 'Menu' }).click();
  const drawer = page.locator('#nav-drawer');
  await expect(drawer).toBeVisible();
  for (const s of ['library', 'tags', 'settings']) await unfold(page, s);
  await page.waitForTimeout(250); // (they slide open)
  expect(await drawer.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
  const last = drawer.getByRole('button', { name: 'Account' });
  if (isPhone(page)) await drawer.evaluate((el) => el.scrollBy(0, 2000)); // (a finger: no wheel here)
  else {
    await drawer.hover();
    await page.mouse.wheel(0, 2000);
  }
  await expect.poll(() => drawer.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  await expect(last).toBeInViewport();
  await last.click();
  await expect(page).toHaveURL(/\/settings\/account/);
});

function tagPicker(page: Page) {
  const openPanel = async (q: string) => {
    await page.goto('/?q=' + encodeURIComponent(q));
    await page.locator('.tile[data-i="0"]').click();
    await page.getByRole('button', { name: 'Details', exact: true }).click();
    return page.getByRole('region', { name: 'Tags' });
  };
  // Pressing and holding a tag starts picking with it; taps pick more.
  const hold = async (tag: ReturnType<typeof page.getByRole>) => {
    await tag.click({ delay: 650 });
    await expect(tag).toHaveAttribute('aria-pressed', 'true');
  };
  // While tags are picked, a round button with their count; it opens them and what to do with them, in cards.
  const fab = (n: number) => page.getByRole('button', { name: n === 1 ? 'Use the picked tag' : `Use the ${n} picked tags` });
  const pick = async (tags: ReturnType<typeof page.getByRole>) => {
    await hold(tags.getByRole('button', { name: 'blue_sky', exact: true }));
    await expect(page.getByRole('menu')).toHaveCount(0); // (the hold isn't also a tap: no tag menu)
    await tags.getByRole('button', { name: 'landscape', exact: true }).click();
    await expect(fab(2)).toBeVisible();
    await expect(tags.getByRole('button', { name: 'blue_sky', exact: true })).toHaveAttribute('aria-pressed', 'true');
  };
  const card = () => page.getByRole('dialog', { name: /tags? picked/ });
  const use = async (item: string) => {
    await fab(2).click();
    await card().getByRole('button', { name: item }).click();
  };
  return { openPanel, pick, fab, card, use };
}

test('details: pick several tags, clear the selection and search any or all of them', async ({ page }) => {
  const { openPanel, pick, fab, card, use } = tagPicker(page);
  // Unpicking the last one ends picking (the tags open their menus again); a right-click starts it too; the card's
  // Clear ends it, and a picked tag can be taken off there.
  let tags = await openPanel('blue_sky');
  await pick(tags);
  await tags.getByRole('button', { name: 'landscape', exact: true }).click();
  await tags.getByRole('button', { name: 'blue_sky', exact: true }).click();
  await expect(fab(1)).toHaveCount(0);
  await expect(fab(2)).toHaveCount(0);
  await tags.getByRole('button', { name: 'landscape', exact: true }).click({ button: 'right' });
  await expect(fab(1)).toBeVisible();
  await fab(1).click();
  await expect(card()).toHaveAccessibleName('1 tag picked');
  await card().getByRole('button', { name: 'Clear' }).click();
  await expect(fab(1)).toHaveCount(0);
  await pick(tags);
  await fab(2).click();
  await card().getByRole('button', { name: 'Unpick landscape' }).click();
  await expect(card()).toHaveAccessibleName('1 tag picked');
  await expect(card().getByRole('button', { name: /any of them/ })).toHaveCount(0); // (one tag: no "any")
  await card().getByRole('button', { name: 'Clear' }).click();
  await expect(card()).toHaveCount(0);
  await expect(tags.getByRole('button', { name: 'blue_sky', exact: true })).not.toHaveAttribute('aria-pressed');
  // Any of them: one OR group.
  await pick(tags);
  await use('Files with any of them');
  await expect.poll(() => new URL(page.url()).searchParams.get('q')).toBe('( blue_sky ~ landscape )');
  // All of them, as a new search.
  tags = await openPanel('blue_sky');
  await pick(tags);
  await use('Files with all of them');
  await expect.poll(() => new URL(page.url()).searchParams.get('q')).toBe('blue_sky landscape');
  // Added to the current search (blue_sky, already a chip there, is replaced - not doubled).
  tags = await openPanel('system:type=image blue_sky');
  await pick(tags);
  await use('Add to the current search');
  await expect.poll(() => new URL(page.url()).searchParams.get('q')).toBe('system:type=image blue_sky landscape');
});

test('details: download all or any of the picked tags', async ({ page }) => {
  const { openPanel, pick, use } = tagPicker(page);
  // A new download: both, written the site's way (the form is filled in; nothing starts).
  let tags = await openPanel('blue_sky');
  await pick(tags);
  await use('Download all of them');
  const dlg = newDl(page);
  await dlg.getByRole('button', { name: 'safebooru.org' }).click();
  await expect(dlg.getByRole('combobox', { name: 'Search on the site' })).toHaveValue('blue_sky landscape');
  await page.keyboard.press('Escape');
  // Any of them, as a download: the site's OR search (written its way) - a site without one: a search each.
  tags = await openPanel('blue_sky');
  await pick(tags);
  await use('Download any of them');
  await dlg.getByRole('button', { name: 'safebooru.org' }).click();
  await expect(dlg).toContainText('2 searches, one for each combination');
  await dlg.getByRole('button', { name: 'Back' }).click();
  await dlg.getByRole('button', { name: 'test-down.invalid' }).click();
  await expect(dlg.getByRole('combobox', { name: 'Search on the site' })).toHaveValue('( blue_sky ~ landscape )');
  await page.keyboard.press('Escape');
});

test('details: blacklist one tag, undo and blacklist the picked tags', async ({ page }) => {
  const { openPanel, pick, use } = tagPicker(page);
  // The blacklist in a tap (mocked: shared by every test): a tag's menu adds it (Undo takes it off), the picked ones too.
  let black: string[] = [];
  await page.route('**/api/blacklist', async (r) => {
    if (r.request().method() === 'POST') black = r.request().postDataJSON().tags;
    await r.fulfill({ json: { tags: black } });
  });
  const tags = await openPanel('blue_sky');
  await tags.getByRole('button', { name: 'blue_sky', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Add to blacklist' }).click();
  await expect(page.getByText("blue_sky won’t be downloaded any more")).toBeVisible();
  expect(black).toEqual(['blue_sky']);
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect.poll(() => black).toEqual([]);
  await pick(tags);
  await use('Add them to the blacklist');
  const notice = page.getByText("2 tags won’t be downloaded any more");
  await expect(notice).toBeVisible();
  await expect(notice).toHaveCSS('pointer-events', 'none');
  expect(black).toEqual(['blue_sky', 'landscape']);
  await expect(tags.getByRole('button', { name: 'landscape, on the download blacklist' })).toBeVisible(); // (marked: a crossed-out eye)
  await tags.getByRole('button', { name: 'landscape, on the download blacklist' }).click();
  await expect(page.getByRole('menuitem', { name: 'Remove from blacklist' })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('masonry grid: justified rows - tiles in their files\' shapes, the order reading left to right, row by row; opening one still works', async ({ page }) => {
  await page.goto('/settings/viewing');
  await page.getByRole('radio', { name: 'Rows' }).click();
  await expect(page.getByRole('radio', { name: 'Rows' })).toBeChecked();
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible();
  // Varied widths (the files' shapes); each row one height.
  await expect
    .poll(async () => new Set(await page.locator('.tile').evaluateAll((ts) => ts.map((t) => Math.round(t.getBoundingClientRect().width)))).size)
    .toBeGreaterThan(2);
  const tiles = await page.locator('.library .tile').evaluateAll((ts) =>
    ts
      .map((t) => {
        const r = t.getBoundingClientRect();
        return { i: Number((t as HTMLElement).dataset.i), x: r.left, y: Math.round(r.top), w: r.width, h: Math.round(r.height), right: r.right };
      })
      .sort((a, b) => a.i - b.i),
  );
  const rows = new Map<number, typeof tiles>();
  for (const t of tiles) rows.set(t.y, [...(rows.get(t.y) ?? []), t]);
  expect(rows.size).toBeGreaterThan(1);
  for (const row of rows.values()) expect(new Set(row.map((t) => t.h)).size).toBe(1);
  // In order: each next file to the right in the same row, or in the row below.
  for (let k = 1; k < tiles.length; k++) {
    const a = tiles[k - 1];
    const b = tiles[k];
    expect(b.y > a.y || (b.y === a.y && b.x > a.x), `file ${b.i} after file ${a.i}`).toBe(true);
  }
  // Full rows reach the same right edge (the last row may stop short).
  const ys = [...rows.keys()].sort((a, b) => a - b);
  const edges = ys.slice(0, -1).map((y) => Math.round(Math.max(...rows.get(y)!.map((t) => t.right))));
  expect(Math.max(...edges) - Math.min(...edges)).toBeLessThanOrEqual(1);
  // Scrolled down, a tile opens the file it shows.
  await page.locator('#grid-scroller').evaluate((el) => el.scrollBy(0, 400));
  const id = await page.locator('.tile').nth(10).getAttribute('data-i');
  await page.locator(`.library .tile[data-i="${id}"]`).click(); // (by its position: the grid re-renders as it scrolls)
  await expect(page.getByText(`${Number(id) + 1} / 26`)).toBeVisible();
});

test('passkeys: added in Settings > Account, then logging in with one; passkey only hides the password and the server refuses it; the last one removed brings the password back', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-chromium', "Chromium's virtual authenticator");
  // (passkeys need a host name: the test server as localhost - its own cookies, so logged in there first)
  const origin = `http://localhost:${PORT0 + test.info().parallelIndex}`;
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  await page.addInitScript(() => localStorage.setItem('vitrine.whatsNew', 'false'));
  await page.goto(origin + '/api/health');
  expect(await page.evaluate(async ([name, password]) => (await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, password }) })).status, [USER, PASSWORD])).toBe(200);
  const cleanUp = () =>
    page.evaluate(async () => {
      const post = (p: string) => fetch(p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      const { passkeys } = await (await fetch('/api/passkeys')).json();
      for (const k of passkeys) await post(`/api/passkeys/${k.id}/remove`);
    });
  try {
    await page.goto(origin + '/settings/account');
    const card = page.locator('[data-card="passkeys"]');
    await expect(card).toContainText('No passkeys yet.');
    await expect(card.getByRole('checkbox', { name: /passkey only/ })).toBeDisabled(); // (none to log in with)
    await card.getByRole('button', { name: 'Add a passkey' }).click();
    await expect(card.locator('.keys li')).toHaveCount(1);
    await card.getByRole('checkbox', { name: /passkey only/ }).check();
    await expect.poll(async () => (await page.evaluate(() => fetch('/api/session').then((r) => r.json()))).passkey_only).toBe(true);
    // The server: every password refused now.
    expect(await page.evaluate(async ([name, password]) => (await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, password }) })).status, [USER, PASSWORD])).toBe(403);
    // Logged out: the passkey alone.
    await page.getByRole('button', { name: 'Log out', exact: true }).click();
    await expect(page.getByText('This account logs in with a passkey.')).toBeVisible();
    await expect(page.getByLabel('Password')).toHaveCount(0);
    await page.getByRole('button', { name: 'Log in with a passkey' }).click();
    await expect(page.getByText('This account logs in with a passkey.')).toHaveCount(0);
    await expect.poll(async () => (await page.evaluate(() => fetch('/api/session').then((r) => r.json()))).logged_in).toBe(true);
    // The last passkey removed (asked first): the password again.
    await page.goto(origin + '/settings/account');
    await card.getByRole('button', { name: /^Remove: / }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Remove' }).click();
    await expect(card).toContainText('No passkeys yet.');
    await expect(card.getByRole('checkbox', { name: /passkey only/ })).not.toBeChecked();
    expect(await page.evaluate(async ([name, password]) => (await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, password }) })).status, [USER, PASSWORD])).toBe(200);
  } finally {
    await cleanUp(); // (the test server is shared: never left passkey-only)
  }
});

test('account: the name and the password change in Settings > Account (the current password first; a wrong one says so)', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-webkit', 'one run is enough: the account is shared');
  await page.goto('/settings/account');
  const changes: { path: string; body: Record<string, string> }[] = [];
  // (answered here: the shared test account keeps its name and password)
  await page.route('**/api/account/*', (r) => {
    const body = r.request().postDataJSON();
    changes.push({ path: new URL(r.request().url()).pathname, body });
    if (body.current !== PASSWORD) return r.fulfill({ status: 403, json: { error: 'the current password is wrong' } });
    return r.fulfill({ json: { user: body.name ?? USER } });
  });
  await page.getByRole('button', { name: 'Change password' }).click();
  await page.getByLabel('New password', { exact: true }).fill('a new password');
  await page.getByLabel('New password again').fill('a different one');
  const save = page.getByRole('button', { name: 'Save', exact: true });
  await page.getByLabel('Current password').fill(PASSWORD);
  await save.click();
  await expect(page.getByText("The new passwords don't match")).toBeVisible();
  expect(changes).toHaveLength(0);
  await page.getByLabel('New password again').fill('a new password');
  await page.getByLabel('Current password').fill('not it');
  await save.click();
  await expect(page.getByText('the current password is wrong')).toBeVisible();
  await page.getByLabel('Current password').fill(PASSWORD);
  await save.click();
  await expect(page.getByText('Password changed')).toBeVisible();
  expect(changes.at(-1)).toEqual({ path: '/api/account/password', body: { current: PASSWORD, password: 'a new password' } });
  // The name: the new one shows at once.
  await page.getByRole('button', { name: 'Change name' }).click();
  await page.getByLabel('New name').fill('someone_else');
  await page.getByLabel('Current password').fill(PASSWORD);
  await save.click();
  await expect(page.getByText('Name changed')).toBeVisible();
  await expect(page.getByRole('paragraph').filter({ hasText: /Logged in as\s*someone_else/ })).toBeVisible(); // (the section list says it too)
});

test('downloads page: while its answer is slow it says Loading (never "nothing" first); opened again, the last answer shows at once while the next comes', async ({ page }) => {
  //
  let slow = 1500;
  let answers = 0;
  await page.route('**/api/downloads', async (r) => {
    if (r.request().method() !== 'GET' || new URL(r.request().url()).search) return r.continue();
    const res = await r.fetch();
    await new Promise((done) => setTimeout(done, slow));
    answers++;
    await r.fulfill({ response: res });
  });
  await page.goto('/downloads');
  await expect(page.getByText('Loading…').first()).toBeVisible();
  await expect(page.getByText('No subscriptions yet')).toHaveCount(0);
  await expect(page.getByText(/Nothing (is )?waiting/)).toHaveCount(0);
  await expect.poll(() => answers, { timeout: 10_000 }).toBeGreaterThan(0);
  await expect(page.getByText('Loading…')).toHaveCount(0);
  // Away and back (in the app): the last answer at once, though the next takes long.
  slow = 8000;
  await page.getByRole('button', { name: 'Media' }).click();
  await expect(page).not.toHaveURL(/downloads/);
  await page.goBack();
  await expect(page).toHaveURL(/downloads/);
  await expect(page.getByText('Loading…')).toHaveCount(0, { timeout: 1000 });
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('a new download from a tag: the sites it came from first (most files first), then the others', async ({ page }) => {
  // blue_sky came from two sites (test-slow more often); red from one.
  await page.route('**/api/tags/sites?*', (route) => {
    const tags = new URL(route.request().url()).searchParams.getAll('t');
    const from: Record<string, { site: string; count: number }[]> = {
      blue_sky: [{ site: 'test-slow', count: 3 }, { site: 'test-down', count: 1 }],
      red: [{ site: 'test-down', count: 2 }],
    };
    route.fulfill({ json: { tags: Object.fromEntries(tags.map((t) => [t, from[t] ?? []])) } });
  });
  await page.goto('/?q=blue_sky%20red');
  const chipMenu = page.getByRole('dialog', { name: 'Edit search chip' });
  const dlg = newDl(page);
  await page.locator('.chip-main').nth(0).click();
  await chipMenu.getByRole('button', { name: 'New download' }).click();
  await expect(dlg.getByRole('heading', { name: 'Which site?' })).toBeVisible(); // (straight to the site: the tag is chosen)
  const rows = dlg.locator('.item.site');
  await expect(rows.nth(0)).toContainText('test-slow.invalid');
  await expect(rows.nth(0)).toContainText('3 files');
  await expect(rows.nth(1)).toContainText('test-down.invalid');
  await expect(dlg.getByRole('heading', { name: 'Other sites' })).toBeVisible(); // (safebooru, ...)
  if (!isPhone(page)) await expect(rows.nth(0)).toBeFocused(); // Enter takes the first
  await rows.nth(1).click();
  await expect(dlg.getByRole('combobox', { name: 'Search on the site' })).toHaveValue('blue_sky');
  // Canceled: nothing happens.
  await page.keyboard.press('Escape');
  await expect(dlg).toHaveCount(0);
  await expect(page).not.toHaveURL(/\/downloads/);
});

test('first steps: what you\'ll use (and safe for work), storage, sites (adult ones behind a switch), how it looks, the app, notifications, what never to download, a first download, then the good-to-knows; each skippable', async ({ page }, info) => {
  const shot = async (name: string) => {
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/fs-${info.project.name}-${name}.png` });
  };
  try {
    await page.goto('/settings/about');
    await page.getByRole('button', { name: 'Show them again' }).click();
    const next = page.getByRole('button', { name: 'Continue' });
    // What you'll use: Media and Comics, both on to start with.
    await expect(page.getByRole('heading', { name: 'What will you use?', level: 1 })).toBeVisible();
    await expect(page.getByText('Step 1 of 9')).toBeVisible();
    await expect(page.getByRole('checkbox', { name: /^Media/ })).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByRole('checkbox', { name: /^Comics/ })).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByRole('checkbox', { name: /^Safe for work/ })).not.toBeChecked();
    await shot('0-sections');
    await next.click();
    // Storage: the folders and the tools.
    await expect(page.getByRole('heading', { name: 'Storage', level: 1 })).toBeVisible();
    await expect(page.getByText('Step 2 of 9')).toBeVisible();
    await expect(page.getByText('Your files')).toBeVisible();
    await expect(page.getByText('Video tool (ffmpeg)')).toBeVisible();
    await shot('1-storage');
    // Carries on where it was left (a reload, another device).
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Storage', level: 1 })).toBeVisible();
    await expect(page.locator('#splash')).toHaveCount(0); // (the start-up splash goes for it too)
    await next.click();
    // Sites: the plugin list to install from; adult sites only when asked for.
    await expect(page.getByRole('heading', { name: 'Sites', level: 1 })).toBeVisible();
    const extra = page.getByRole('button', { name: 'Install test-extra.invalid' });
    await expect(extra).toHaveCount(0);
    await page.getByRole('checkbox', { name: 'Adult (18+)' }).check();
    await expect(extra).toBeVisible();
    await shot('2-sites');
    await expect(page.getByText('Cloudflare')).toHaveCount(0);
    await next.click();
    // How it looks: square tiles or masonry (this device), and videos' sound.
    await expect(page.getByRole('heading', { name: 'How it looks', level: 1 })).toBeVisible();
    await page.getByRole('radio', { name: /^Rows/ }).click();
    await expect(page.getByRole('radio', { name: /^Rows/ })).toHaveAttribute('aria-checked', 'true');
    await page.getByRole('radio', { name: /^Squares/ }).click();
    await shot('2b-look');
    await next.click();
    await expect(page.getByRole('heading', { name: 'Install the app', level: 1 })).toBeVisible();
    await shot('3-app');
    await next.click();
    await expect(page.getByRole('heading', { name: 'Notifications', level: 1 })).toBeVisible();
    await shot('4-notify');
    // Back goes back.
    await page.getByRole('button', { name: 'Back' }).click();
    await expect(page.getByRole('heading', { name: 'Install the app', level: 1 })).toBeVisible();
    await next.click();
    await next.click();
    // Before downloading: the blacklist (common tags a tap away) and the size limits.
    await expect(page.getByRole('heading', { name: 'Before downloading', level: 1 })).toBeVisible();
    await expect(page.getByRole('button', { name: /watermark/ })).toBeVisible();
    await expect(page.getByRole('spinbutton', { name: 'Skip videos larger than (MB)' })).toBeVisible();
    await shot('4b-rules');
    await next.click();
    await expect(page.getByRole('heading', { name: 'Start your library', level: 1 })).toBeVisible();
    // The heading is visible while the step is still sliding into place.
    const startDownload = page.getByRole('button', { name: 'Start a download' });
    await expect.poll(() => startDownload.evaluate((b) => b.closest('.step')!.getAnimations().filter((a) => a.playState === 'running').length)).toBe(0);
    await shot('5-library');
    // The first download: the New download dialog itself (its site, search and every option); closed, the step stays.
    await startDownload.click();
    const dlg = newDl(page);
    await expect(dlg.getByRole('button', { name: 'test-down.invalid' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dlg).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Start your library', level: 1 })).toBeVisible();
    // Done in it: the steps go on (once, the newest 25 - answered here: nothing is downloaded).
    let added: { query: string; max_posts: number } | null = null;
    await page.route('**/api/downloads', (r) => (r.request().method() === 'POST' ? ((added = r.request().postDataJSON()), r.fulfill({ json: { id: 1 } })) : r.continue()));
    await startDownload.click();
    await dlg.getByRole('button', { name: 'test-down.invalid' }).click();
    const search = dlg.getByRole('combobox', { name: 'Search on the site' });
    await search.fill('landscape');
    await search.press('Enter');
    await dlg.getByRole('button', { name: 'Download', exact: true }).click();
    await expect.poll(() => added).toMatchObject({ query: 'landscape' });
    await expect(page.getByRole('heading', { name: "You're all set", level: 1 })).toBeVisible();
    await page.unroute('**/api/downloads');
    await expect(page.getByText('Your first download is running')).toBeVisible();
    await expect(page.getByText('Daily backups')).toBeVisible();
    await shot('6-done');
    await page.getByRole('button', { name: 'See the download' }).click();
    await expect(page).toHaveURL(/\/downloads/);
    await expect.poll(async () => (await page.evaluate(async () => (await fetch('/api/settings')).json())).welcome).toBe('finished'); // (saved a moment later)
  } finally {
    await page.evaluate(() => fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ welcome: 'finished' }) }));
  }
});

test('the tour after the first steps: hints on the library, one at a time, the thing lit up; Skip ends it for good on this device', async ({ page }) => {
  await page.addInitScript(() => {
    if (!sessionStorage.getItem('toured')) localStorage.setItem('vitrine.tour', 'pending'); // (as the first steps leave it)
  });
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible();
  const card = page.locator('.hint-card');
  await expect(card).toBeVisible();
  await expect(card.getByRole('heading', { name: 'Search' })).toBeVisible();
  await expect(card).toContainText(/1 of [45]/);
  await expect(page.locator('.spot')).toBeVisible();
  await card.getByRole('button', { name: 'Next' }).click();
  await expect(card.getByRole('heading', { name: 'Downloads' })).toBeVisible();
  // Skip: gone, and not again after a reload.
  await card.getByRole('button', { name: 'Skip tour' }).click();
  await expect(card).toHaveCount(0);
  await page.evaluate(() => sessionStorage.setItem('toured', '1'));
  await page.reload();
  await expect(page.getByText(/^26 files/)).toBeVisible();
  await page.waitForTimeout(900);
  await expect(card).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('vitrine.tour'))).toBe('done');
});

test('phones: Back closes what is open on top (the menu, a chip, the details) and stays on the page; closed by a tap, Back leaves as usual', async ({ page }) => {
  test.skip(!isPhone(page), 'touch screens (Android back button / gesture)');
  await page.goto('/settings/appearance');
  await page.goto('/?q=blue_sky');
  await expect(page.getByText(/^4 files/)).toBeVisible();
  // The menu.
  await page.getByRole('button', { name: 'Menu' }).click();
  const drawer = page.locator('#nav-drawer');
  await expect(drawer).toBeVisible();
  await page.goBack();
  await expect(drawer).toHaveCount(0);
  await expect(page).toHaveURL(/q=blue_sky/);
  // A chip's editor.
  await page.locator('.chip-main').first().click();
  const chip = page.getByRole('dialog', { name: 'Edit search chip' });
  await expect(chip).toBeVisible();
  await page.goBack();
  await expect(chip).toHaveCount(0);
  await expect(page).toHaveURL(/q=blue_sky/);
  // The viewer's details over the viewer: Back closes the details, then the viewer.
  await page.locator('.tile').first().click();
  await expect(page.locator('.viewer')).toBeVisible();
  await page.getByRole('button', { name: 'Details', exact: true }).click();
  await expect(page.getByRole('complementary', { name: 'Details' })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole('complementary', { name: 'Details' })).toHaveCount(0);
  await expect(page.locator('.viewer')).toBeVisible();
  await page.goBack();
  await expect(page.locator('.viewer')).toHaveCount(0);
  // Closed by a tap (no entry left behind): Back goes to the page before.
  await page.getByRole('button', { name: 'Menu' }).click();
  await expect(drawer).toBeVisible();
  await page.locator('.backdrop').click({ position: { x: 380, y: 400 } });
  await expect(drawer).toHaveCount(0);
  await page.waitForTimeout(100);
  await page.goBack();
  await expect(page).toHaveURL(/\/settings\/appearance/);
});

test('menu: items with sub-pages fold (folded to begin with); the arrow unfolds them, and it is remembered', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Menu' }).click();
  const nav = page.locator('#nav-drawer');
  const arrow = nav.locator('.fold[aria-describedby="menu-settings"]');
  await expect(arrow).toHaveAttribute('aria-expanded', 'false');
  await expect(nav.getByRole('button', { name: 'Backups' })).toHaveCount(0);
  await arrow.click();
  await expect(arrow).toHaveAttribute('aria-expanded', 'true');
  await expect(nav.getByRole('button', { name: 'Backups' })).toBeVisible();
  await expect(page).not.toHaveURL(/settings/); // the arrow only unfolds
  await page.reload();
  await page.getByRole('button', { name: 'Menu' }).click();
  await expect(nav.getByRole('button', { name: 'Backups' })).toBeVisible(); // remembered on this device
  await arrow.click();
  await expect(nav.getByRole('button', { name: 'Backups' })).toHaveCount(0);
});

test('new download: My favorites (a heart in the search box) fills in fav:me where the login says who you are', async ({ page }) => {
  await page.route('**/api/sites', async (route) => {
    const r = await route.fetch();
    const b = await r.json();
    for (const s of b.sites) if (s.id === 'test-down') s.fav_me = true;
    await route.fulfill({ response: r, json: b });
  });
  await page.goto('/downloads');
  const site = page.getByRole('button', { name: 'Site', exact: true });
  await site.click();
  await page.getByRole('menuitemradio', { name: 'test-slow.invalid' }).click();
  await expect(page.getByRole('button', { name: 'My favorites' })).toHaveCount(0); // no user ID saved
  await site.click();
  await page.getByRole('menuitemradio', { name: 'test-down.invalid' }).click();
  await expect(page.getByRole('checkbox', { name: 'Add to my favorites' })).toHaveCount(0); // (only for your own favorites)
  await page.getByRole('button', { name: 'My favorites' }).click();
  await expect(page.getByRole('combobox', { name: 'Search on the site' })).toHaveValue('fav:me');
  // They can become favorites here too (on to begin with), sent with the download.
  const add = page.getByRole('checkbox', { name: 'Add to my favorites' });
  await expect(add).toBeChecked();
  const sent = page.waitForRequest((r) => r.url().endsWith('/api/downloads') && r.method() === 'POST');
  await page.getByRole('button', { name: 'Download', exact: true }).click();
  const request = await sent;
  expect(request.postDataJSON()).toMatchObject({ query: 'fav:me', favorite: true });
  // A subscription to favorites goes in the site's own Favorites group: no group to pick.
  await expect(page.getByRole('combobox', { name: 'Search on the site' })).toHaveValue(''); // (the download went: the box empties)
  // The worker's next test shares this server, including its failed downloads.
  const { id } = await (await request.response())!.json();
  expect((await page.request.post(`/api/downloads/${id}/remove`, { data: {} })).ok()).toBe(true);
  await page.getByRole('combobox', { name: 'Search on the site' }).fill('fav:me');
  await page.getByRole('button', { name: 'Repeat' }).click();
  await page.getByRole('option', { name: 'Every day' }).click();
  await expect(page.getByRole('button', { name: 'Group', exact: true })).toHaveCount(0);
  await page.getByRole('combobox', { name: 'Search on the site' }).fill('blue_sky');
  await expect(page.getByRole('button', { name: 'Group', exact: true })).toBeVisible();
});

test('languages: Settings > Viewing picks one for every device; English (UK) spells it the British way', async ({ page }) => {
  await page.goto('/settings/viewing');
  const picker = page.getByRole('button', { name: 'Language', exact: true });
  await expect(picker).toContainText('Automatic: English (US)'); // the browser's language
  try {
    await picker.click();
    await page.getByRole('menuitemradio', { name: 'English (UK)' }).click();
    await expect(page.locator('html')).toHaveAttribute('lang', 'en-GB');
    await page.goto('/');
    await page.getByRole('button', { name: 'Menu' }).click();
    await unfold(page, 'library');
    await expect(page.locator('#nav-drawer').getByRole('button', { name: 'Favourites' })).toBeVisible();
    await page.keyboard.press('Escape');
    // Shared: kept on the server (another device gets it too).
    const shared = await page.evaluate(async () => (await (await fetch('/api/settings')).json()).language);
    expect(shared).toBe('en-GB');
  } finally {
    // Back to Automatic for the other tests (the setting is shared).
    await page.evaluate(() =>
      fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ language: 'auto' }) }),
    );
  }
  await page.goto('/settings/viewing');
  await expect(page.locator('html')).toHaveAttribute('lang', 'en-US');
});

test('hover zoom: resting again on a tile still shrinking back opens the card in the same place (no jump to the side)', async ({ page }) => {
  test.skip(isPhone(page), 'mouse only');
  await page.goto('/');
  const tile = page.locator('.tile').first(); // at the edge: its card is pushed inside the grid
  await expect(tile).toBeVisible();
  const tb = (await tile.boundingBox())!;
  const card = page.locator('.tile.zoomed');
  // Grown: until the card stops moving (a fixed wait measured it mid-grow on a busy machine).
  const settled = async () => {
    await expect(card).toHaveCount(1);
    let last = '';
    await expect
      .poll(async () => {
        const b = await card.boundingBox();
        const now = b ? [b.x, b.y, b.width, b.height].map(Math.round).join(',') : '';
        const still = now !== '' && now === last;
        last = now;
        return still;
      }, { intervals: [120] })
      .toBe(true);
    return (await card.boundingBox())!;
  };
  await page.mouse.move(tb.x + tb.width / 2, tb.y + tb.height / 2);
  const first = await settled();
  // Off it and straight back: the tile is mid-way through shrinking when the next card opens.
  // (off the grid - up in the top bar: "off" on the tile below opened that tile's card when a busy machine stretched the
  // moment out)
  await page.mouse.move(tb.x + tb.width / 2, 4);
  await page.waitForTimeout(60);
  await page.mouse.move(tb.x + tb.width / 2, tb.y + tb.height / 2);
  const again = await settled();
  expect(Math.abs(again.x - first.x)).toBeLessThan(2);
  expect(Math.abs(again.y - first.y)).toBeLessThan(2);
});

test('hover zoom: the card never gets smaller than its tile either way while it grows (a wide picture\'s card came out shorter: the picture shrank inside a growing card - a wobble)', async ({ page }) => {
  test.skip(isPhone(page), 'mouse only');
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible();
  // The widest picture among the first tiles (its card is wide).
  const tiles = page.locator('.tile:not(:has(.badge))');
  await expect(tiles.first()).toBeVisible();
  const n = Math.min(8, await tiles.count());
  let pick = 0;
  let widest = 0;
  for (let k = 0; k < n; k++) {
    const label = (await tiles.nth(k).getAttribute('aria-label')) ?? '';
    const m = label.match(/(\d+)×(\d+)/);
    if (m && +m[1] / +m[2] > widest) {
      widest = +m[1] / +m[2];
      pick = k;
    }
  }
  expect(widest).toBeGreaterThan(1.5);
  const tile = tiles.nth(pick);
  const tb = (await tile.boundingBox())!;
  await page.evaluate(() => {
    const w = window as any;
    w.sizes = [];
    const tick = () => {
      const z = document.querySelector('.tile.zoomed');
      if (z) {
        const r = z.getBoundingClientRect();
        w.sizes.push([r.width, r.height]);
      }
      if (w.sizes.length < 40) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await page.mouse.move(tb.x + tb.width / 2, tb.y + tb.height / 2);
  await expect(page.locator('.tile.zoomed')).toHaveCount(1);
  // Capture the full run of frames, even when the browser is busy.
  await expect.poll(() => page.evaluate(() => (window as any).sizes.length)).toBe(40);
  const sizes: [number, number][] = await page.evaluate(() => (window as any).sizes);
  expect(sizes.some(([w, h]) => w > tb.width || h > tb.height)).toBe(true);
  for (const [w, h] of sizes) {
    expect(w).toBeGreaterThanOrEqual(tb.width - 1);
    expect(h).toBeGreaterThanOrEqual(tb.height - 1);
  }
});

test('grid: switching between Comics and the library, the tiles appear (the same motion as any new tiles), not just show', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible();
  await expect(page.locator('.library .tile img.in').first()).toBeVisible();
  const appearing = (scope: string) =>
    page.evaluate(
      (scope) =>
        document.getAnimations().filter((a) => {
          const t = (a.effect as KeyframeEffect | null)?.target as Element | null;
          return !!t?.matches?.(`${scope} .tile`) && a.playState === 'running';
        }).length,
      scope,
    );
  const go = async (name: string) => {
    await page.getByRole('button', { name: 'Menu' }).click();
    await page.locator('#nav-drawer').getByRole('button', { name, exact: true }).click();
  };
  await page.waitForTimeout(700); // (the app's first results came in the same way)
  // Comics, opened for the first time: its tiles appear.
  await go('Comics');
  await expect(page.locator('.comics .tile').first()).toBeVisible();
  await expect.poll(() => appearing('.comics'), { intervals: [20] }).toBeGreaterThan(0);
  // Back to the library: its tiles appear again.
  await page.waitForTimeout(700);
  await go('Media');
  await expect.poll(() => appearing('.library'), { intervals: [20] }).toBeGreaterThan(0);
});

test('hover zoom: a video opened from its playing card carries on in the viewer from where the card was; the card\'s copy is let go of at once', async ({ page }) => {
  test.skip(isPhone(page), 'mouse only');
  await page.goto('/');
  const tile = page.locator('.tile[aria-label$="1280×720"]').first(); // the landscape video (15 s)
  await expect(tile).toBeVisible();
  const tb = (await tile.boundingBox())!;
  await page.mouse.move(tb.x + tb.width / 2, tb.y + tb.height / 2);
  const card = page.locator('.tile.zoomed');
  await expect(card.locator('.zoom-media')).toHaveClass(/\bready\b/);
  await page.waitForTimeout(1500); // (playing a while)
  const at = await card.locator('video').evaluate((v: HTMLVideoElement) => v.currentTime);
  expect(at).toBeGreaterThan(0.5);
  const cardVideo = await card.locator('video').elementHandle();
  await card.click();
  // The card's copy: let go of (no file, paused) - not decoding beside the viewer's.
  expect(await cardVideo!.evaluate((v: HTMLVideoElement) => v.paused && !v.getAttribute('src'))).toBe(true);
  // The viewer's: from about where the card was (not from the start).
  const viewerVideo = page.locator('.viewer video.shown').first();
  await expect(viewerVideo).toHaveCount(1);
  await expect.poll(() => viewerVideo.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(at - 0.3);
});

test('hover zoom: a mouse sweeping across tiles opens no card on the way, only on the tile it arrives at (no cards popping out and back)', async ({ page }, info) => {
  test.skip(info.project.name !== 'desktop-chromium', 'mouse; timing-sensitive (a busy machine spreads the moves out: a sweep looks slow) - one engine is enough');
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible();
  const a = (await page.locator('.library .tile[data-i="0"]').boundingBox())!;
  const c = (await page.locator('.library .tile[data-i="2"]').boundingBox())!;
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2 + 200); // (below the first row: nothing open)
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.evaluate(() => {
    const w = window as any;
    w.opened = new Set();
    const tick = () => {
      for (const z of document.querySelectorAll<HTMLElement>('.tile.zoomed')) w.opened.add(z.dataset.i);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await page.mouse.move(c.x + c.width / 2, c.y + c.height / 2, { steps: 20 }); // a quick sweep over tile 1
  await expect(page.locator('.tile.zoomed[data-i="2"]')).toHaveCount(1); // arrived: open
  expect(await page.evaluate(() => [...(window as any).opened])).not.toContain('1'); // passed over: never
});

test('hover zoom: while the grid still scrolls (a wheel\'s glide) no card opens; once it\'s still, the tile under the mouse opens - never opened and closed in the glide', async ({ page }) => {
  test.skip(isPhone(page), 'mouse only');
  await page.setViewportSize({ width: 1000, height: 450 }); // (it scrolls)
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible();
  await page.mouse.move(2, 2); // (off the grid: nothing open)
  await page.evaluate(() => {
    const w = window as any;
    w.seen = { zoomedWhileScrolling: false, shrank: false };
    w.scrolling = true;
    const sc = document.getElementById('grid-scroller')!;
    const t0 = performance.now();
    const step = () => {
      if (performance.now() - t0 < 400) {
        sc.scrollTop += 3; // (a glide: small steps every frame)
        if (document.querySelector('.tile.zoomed')) w.seen.zoomedWhileScrolling = true;
        requestAnimationFrame(step);
      } else w.scrolling = false;
    };
    requestAnimationFrame(step);
    const watch = () => {
      if (document.querySelector('.tile.shrinking')) w.seen.shrank = true;
      requestAnimationFrame(watch);
    };
    requestAnimationFrame(watch);
  });
  await page.waitForTimeout(80);
  await page.mouse.move(520, 310, { steps: 3 }); // onto a tile, mid-glide
  await expect.poll(() => page.evaluate(() => (window as any).scrolling)).toBe(false);
  const card = page.locator('.tile.zoomed');
  await expect(card).toHaveCount(1); // once still: the tile under the mouse
  const cb = (await card.boundingBox())!;
  expect(520 >= cb.x && 520 <= cb.x + cb.width && 310 >= cb.y && 310 <= cb.y + cb.height).toBe(true);
  expect(await page.evaluate(() => (window as any).seen)).toEqual({ zoomedWhileScrolling: false, shrank: false });
});

test('hover zoom: files arriving while a card is open leave the card alone - they wait (it grew by card/tile more, then back)', async ({ page }) => {
  test.skip(isPhone(page), 'mouse only');
  let changed = false;
  await page.route('**/api/search?*', async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    if (changed) body.ids = [...body.ids.slice(0, -2), body.ids.at(-1), body.ids.at(-2)]; // (the last two swap)
    await route.fulfill({ response: res, json: body });
  });
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible();
  const tb = (await page.locator('.library .tile[data-i="3"]').boundingBox())!;
  await page.mouse.move(tb.x + tb.width / 2, tb.y + tb.height / 2);
  const card = page.locator('.tile.zoomed[data-i="3"]');
  await expect(card).toHaveCount(1);
  await page.waitForTimeout(500); // (grown)
  const open = (await card.boundingBox())!;
  await page.evaluate(() => {
    const w = window as any;
    w.widest = 0;
    const tick = () => {
      const z = document.querySelector('.tile.zoomed');
      if (z) w.widest = Math.max(w.widest, z.getBoundingClientRect().width);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  // Files arriving (the check) - a change away from the card: it waits while the card is open (2026-10-28).
  changed = true;
  let searches = 0;
  page.on('request', (r) => {
    if (r.url().includes('/api/search?')) searches++;
  });
  await page.route('**/api/new?*', (route) => route.fulfill({ json: { new: 2 } }));
  const asked = page.waitForResponse((r) => r.url().includes('/api/new?'));
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await asked;
  await page.waitForTimeout(1500);
  expect(searches).toBe(0); // (not taken in under the card)
  await expect(card).toHaveCount(1); // (still open: its file didn't move)
  expect(await page.evaluate(() => (window as any).widest)).toBeLessThanOrEqual(open.width + 1);
});

test('grid: the width stays the same whether the list scrolls or not - no browser scrollbar coming and going (the tiles shifted sideways after a long list gave way to a short one)', async ({ page }) => {
  test.skip(isPhone(page), 'desktop scrollbars (phones overlay theirs)');
  await page.setViewportSize({ width: 1100, height: 520 }); // (26 files scroll a little)
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible();
  const grid = page.locator('#grid-scroller');
  const scrolls = () => grid.evaluate((el) => el.scrollHeight > el.clientHeight + 1);
  // (headless browsers overlay their scrollbars - no width to lose - so: the browser's own is off, both ways)
  const at = async () => ({
    w: await grid.evaluate((el) => el.clientWidth),
    x: Math.round((await page.locator('.library .tile[data-i="0"]').boundingBox())!.x),
    bar: await grid.evaluate((el) => getComputedStyle(el).scrollbarWidth),
  });
  expect(await scrolls()).toBe(true);
  const long = await at();
  expect(long.bar).toBe('none');
  await page.goto('/?q=system:type%3Dvideo'); // (a short list: no scrolling)
  await expect(page.locator('.library .tile').first()).toBeVisible();
  expect(await scrolls()).toBe(false);
  await page.waitForTimeout(500);
  expect(await at()).toEqual(long);
});

test('hover zoom: a hand drifting a few px while the card grows doesn\'t close it (it used to shrink and grow again: a wobble)', async ({ page }) => {
  test.skip(isPhone(page), 'mouse only');
  await page.goto('/');
  const tile = page.locator('.tile').first();
  await expect(tile).toBeVisible();
  const tb = (await tile.boundingBox())!;
  const cx = tb.x + tb.width / 2;
  const cy = tb.y + tb.height / 2;
  await page.mouse.move(cx, cy);
  await expect(page.locator('.tile.zoomed')).toHaveCount(1); // (growing)
  await page.evaluate(() => {
    (window as any).shrank = false;
    const watch = () => {
      if (document.querySelector('.tile.shrinking')) (window as any).shrank = true;
      if (document.querySelector('.tile.zoomed')) requestAnimationFrame(watch);
    };
    requestAnimationFrame(watch);
  });
  await page.mouse.move(cx + 5, cy, { steps: 2 });
  await page.waitForTimeout(500);
  expect(await page.evaluate(() => (window as any).shrank)).toBe(false);
  await expect(page.locator('.tile.zoomed')).toHaveCount(1);
});

test('hover zoom: with "Play videos on hover" off the cards still open - a video\'s just doesn\'t play (the setting once turned every card off)', async ({ page }) => {
  test.skip(isPhone(page), 'mouse only');
  const set = (v: boolean) => page.evaluate((v) => fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ hoverPreview: v }) }), v);
  await page.goto('/');
  await set(false);
  try {
    await page.reload();
    for (const sel of ['.tile:has(.badge)', '.tile:not(:has(.badge))']) {
      const tile = page.locator(sel).first();
      await expect(tile).toBeVisible();
      await page.mouse.move(2, 2);
      await expect(page.locator('.tile.zoomed')).toHaveCount(0);
      const tb = (await tile.boundingBox())!;
      await page.mouse.move(tb.x + tb.width / 2, tb.y + tb.height / 2);
      await expect(page.locator('.tile.zoomed')).toHaveCount(1);
    }
    await page.mouse.move(2, 2);
    const video = page.locator('.tile:has(.badge)').first();
    const vb = (await video.boundingBox())!;
    await page.mouse.move(vb.x + vb.width / 2, vb.y + vb.height / 2);
    await expect(page.locator('.tile.zoomed')).toHaveCount(1);
    await page.waitForTimeout(800);
    await expect(page.locator('.tile.zoomed video')).toHaveCount(0);
  } finally {
    await set(true);
  }
});

test('hover zoom: a card waits while the tiles slide (files coming in at the top once it\'s quiet) - it never jumps to the side, then grows', async ({ page }, info) => {
  test.skip(info.project.name !== 'desktop-chromium', 'mouse; slowed down through Chromium (CDP)');
  await page.setViewportSize({ width: 1000, height: 450 }); // (it scrolls)
  const arrive = await arriveTwo(page);
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible();
  const grid = page.locator('#grid-scroller');
  await grid.evaluate((el) => (el.scrollTop = 400));
  await page.waitForTimeout(300);
  await arrive(false); // (scrolled down: they wait until the grid is back at the top and quiet)
  await page.mouse.move(400, 250);
  await page.evaluate(() => {
    const w = window as any;
    w.zoomedWhileSliding = false;
    const tick = () => {
      // (the tiles' own slides - not the card's motion, which is the tile too)
      const sliding = document.getAnimations().some((a) => a.playState === 'running' && a.id !== 'card' && !(a instanceof CSSTransition) && ((a.effect as KeyframeEffect)?.target as Element)?.classList.contains('tile'));
      if (sliding && document.querySelector('.tile.zoomed')) w.zoomedWhileSliding = true;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  // (animations at a quarter speed: the slide outlasts the card's wait, as it can with a slow machine or scroll)
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Animation.enable');
  await cdp.send('Animation.setPlaybackRate', { playbackRate: 0.25 });
  await page.mouse.wheel(0, -500); // (to the top...)
  await page.mouse.move(2, 2); // (...the mouse away: a second later the files come in, the tiles slide along)
  await expect
    .poll(() => page.evaluate(() => document.getAnimations().some((a) => a.playState === 'running' && a.id !== 'card' && !(a instanceof CSSTransition) && ((a.effect as KeyframeEffect)?.target as Element)?.classList.contains('tile'))), { timeout: 5000, intervals: [20] })
    .toBe(true);
  await page.mouse.move(400, 250);
  await page.mouse.move(406, 250, { steps: 2 }); // onto a tile mid-slide
  const card = page.locator('.tile.zoomed');
  await expect(card).toHaveCount(1); // (once the tiles are in place)
  // Grown around the tile now under the mouse (where it's drawn), not elsewhere.
  const id = await card.getAttribute('data-id');
  const cb = (await card.boundingBox())!;
  await page.waitForTimeout(500);
  expect(await page.evaluate(() => (window as any).zoomedWhileSliding)).toBe(false);
  expect(Math.abs(cb.x + cb.width / 2 - 406)).toBeLessThan(120);
  // (back to full speed: the slowed clock also slows the frames' timestamps, which the card's shrink measures against
  // the page's own clock - a shrink long after the slow-down began took seconds)
  await cdp.send('Animation.setPlaybackRate', { playbackRate: 1 });
  await page.mouse.move(2, 2);
  await expect(card).toHaveCount(0);
  await expect(page.locator('.tile.shrinking')).toHaveCount(0);
  const under = await page.evaluate(() => document.elementFromPoint(406, 250)?.closest<HTMLElement>('.tile')?.dataset.id);
  expect(under).toBe(id);
});

test('hover zoom: files arriving under a resting mouse never set a hidden copy of the card\'s video playing with sound (the grid\'s move animation copies the tiles)', async ({ page }) => {
  test.skip(isPhone(page), 'mouse only');
  // Every video the page copies, and whether one ever plays (off the page: sound with nothing to see or stop).
  await page.addInitScript(() => {
    const w = window as any;
    w.copied = [];
    w.copyPlayed = false;
    const clone = Node.prototype.cloneNode;
    Node.prototype.cloneNode = function (deep?: boolean) {
      const c = clone.call(this, deep) as Element;
      if (c.querySelectorAll) w.copied.push(...c.querySelectorAll('video'));
      return c;
    };
    setInterval(() => {
      for (const v of w.copied) if (!v.paused) w.copyPlayed = true;
    }, 50);
  });
  const arrive = await arriveTwo(page);
  await page.goto('/');
  await page.evaluate(() => localStorage.setItem('vitrine.gridLayout', JSON.stringify('masonry'))); // (its arrivals animate by copies)
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible();
  const tile = page.locator('.tile:has(.badge)').first();
  const b = (await tile.boundingBox())!;
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
  await expect(page.locator('.tile.zoomed video')).toHaveCount(1);
  await page.waitForTimeout(600); // (playing, muted)
  await arrive(false); // (they wait while the card is open - and come in once the mouse has left and the grid is still)
  await page.mouse.move(2, 2);
  await page.waitForTimeout(2500);
  expect(await page.evaluate(() => (window as any).copyPlayed)).toBe(false);
  // (and nothing on the page plays with sound)
  expect(await page.evaluate(() => [...document.querySelectorAll('video')].some((v) => !v.paused && !v.muted))).toBe(false);
  await page.evaluate(() => localStorage.removeItem('vitrine.gridLayout'));
});

test('hover zoom: files arriving while a card is open wait - it never slides off with the tiles or shows another file', async ({ page }) => {
  test.skip(isPhone(page), 'mouse only');
  const arrive = await arriveTwo(page);
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible();
  const tile = page.locator('.tile[data-i="3"]');
  const id = await tile.getAttribute('data-id');
  const tb = (await tile.boundingBox())!;
  await page.mouse.move(tb.x + tb.width / 2, tb.y + tb.height / 2);
  const card = page.locator('.tile.zoomed');
  await expect(card).toHaveCount(1);
  expect(await card.getAttribute('data-id')).toBe(id);
  const first = await page.locator('.tile[data-i="0"]').getAttribute('data-id');
  await arrive(false);
  await page.waitForTimeout(1500);
  await expect(card).toHaveCount(1); // still open, on its file...
  expect(await card.getAttribute('data-id')).toBe(id);
  await expect(page.locator('.tile[data-i="0"]')).toHaveAttribute('data-id', first!); // ...nothing moved
  // The mouse gone (and the grid still a second): they come in.
  await page.mouse.move(2, 2);
  await expect(card).toHaveCount(0);
  await expect(page.locator(`.tile[data-id="${id}"]`)).toHaveAttribute('data-i', '5', { timeout: 5000 });
});

// Subscriptions on the test site: its section unfolded (sites start folded). With one site its header shows only
// while the site is paused - the test site never answers, so that comes and goes: tried until the cards show.
async function unfoldTestSite(page: Page) {
  await expect(async () => {
    const unfold = page.getByRole('button', { name: 'Unfold test-down.invalid' });
    if (await unfold.count()) await unfold.click({ timeout: 1000 });
    await expect(page.locator('li[data-sub]').first()).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 15000 });
}

test('downloads: a subscription to an OR search shows the group as one chip - "( a ~ b )" and "~a ~b" both', async ({ page }) => {
  await page.goto('/');
  const p = test.info().project.name.replace(/\W/g, '_');
  const make = (q: string) =>
    page.evaluate(
      (q) => fetch('/api/subscriptions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ site: 'test-down', query: q, interval: 86400, initial_max: 0 }) }).then((r) => r.json()),
      q,
    ) as Promise<{ id: number }>;
  const bracket = await make(`( or_a_${p} ~ or_b_${p} ) or_c_${p}`);
  const tilde = await make(`~or_x_${p} or_z_${p} ~or_y_${p}`);
  await page.goto('/downloads');
  await page.getByRole('tab', { name: /Subscriptions/ }).click();
  await unfoldTestSite(page);
  const chips = (id: number) => page.locator(`li[data-sub="${id}"] .qchip`);
  await expect(chips(bracket.id)).toHaveText([`or_a_${p}ORor_b_${p}`, `or_c_${p}`]);
  await expect(chips(bracket.id).first().locator('.or')).toHaveCount(1);
  await expect(chips(tilde.id)).toHaveText([`or_x_${p}ORor_y_${p}`, `or_z_${p}`]);
  // (the subscriptions go again: the test server is shared - another test counts the ungrouped ones)
  for (const s of [bracket, tilde]) await page.evaluate((id) => fetch(`/api/subscriptions/${id}/remove`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }), s.id);
});

// A group's cover never shows a file twice: subscriptions whose searches overlap often have the same newest file, and the
// repeated one broke the page's list - the Subscriptions tab laggy, sites opening with nothing in them (2026-10-29).
test('downloads: a group whose subscriptions share their newest file - its cover takes each file once, the page keeps working', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/');
  const name = 'Mosaic ' + test.info().project.name;
  const subs = await page.evaluate(async (name) => {
    const out: { id: number }[] = [];
    for (const q of ['mosaic_a', 'mosaic_b', 'mosaic_c'])
      out.push(await (await fetch('/api/subscriptions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ site: 'test-down', query: q + '_' + name.replace(/\W/g, ''), interval: 86400, initial_max: 0, group_name: name }) })).json());
    return out;
  }, name);
  try {
    const files = await page.evaluate(async () => {
      const ids = (await (await fetch('/api/search?q=system:type%3Dimage&limit=3')).json()).ids as number[];
      return (await (await fetch('/api/files?ids=' + ids.join(','))).json()).files as { id: number; thumb: string; width: number; height: number }[];
    });
    const pic = (i: number) => ({ id: files[i].id, thumb: files[i].thumb, w: files[i].width, h: files[i].height });
    // the same newest file for all three; two also have another (whatever order the group lists them in)
    await page.route('**/api/subscriptions/looks?*', (r) =>
      r.fulfill({ json: { looks: { [subs[0].id]: { recent: [pic(0), pic(1)] }, [subs[1].id]: { recent: [pic(0), pic(2)] }, [subs[2].id]: { recent: [pic(0)] } } } }),
    );
    await page.goto('/downloads');
    await page.getByRole('tab', { name: /Subscriptions/ }).click();
    const group = page.getByRole('region', { name: 'Group ' + name, exact: true });
    await expect(async () => {
      // (its site opened - the helper waits for a loose subscription; these are in their group)
      const unfold = page.getByRole('button', { name: 'Unfold test-down.invalid' });
      if (await unfold.count()) await unfold.click({ timeout: 1000 });
      await expect(group).toBeVisible({ timeout: 1000 });
    }).toPass({ timeout: 15000 });
    const imgs = group.locator('.mosaic img');
    await expect.poll(() => imgs.count()).toBeGreaterThanOrEqual(2); // the shared file once, then the others' next ones
    const srcs = await imgs.evaluateAll((els) => els.map((e) => (e as HTMLImageElement).src));
    expect(new Set(srcs).size).toBe(srcs.length); // never one twice
    // still working: the group opens to its subscriptions
    await group.getByRole('button', { name: new RegExp('^Unfold ' + name) }).click();
    await expect(group.locator('li[data-sub]')).toHaveCount(3);
    expect(errors.filter((e) => /each_key_duplicate/.test(e))).toEqual([]);
  } finally {
    await page.evaluate(async ({ ids, name }) => {
      for (const id of ids) await fetch('/api/subscriptions/' + id + '/remove', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      // Empty groups persist after the last subscription is removed.
      const { groups } = await (await fetch('/api/downloads')).json();
      for (const g of groups ?? []) {
        if (g.name === name && g.site === 'test-down') {
          const res = await fetch('/api/sub-groups/' + g.id + '/remove', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
          if (!res.ok) throw new Error('Could not remove the test group');
        }
      }
    }, { ids: subs.map((x) => x.id), name });
  }
});

test('downloads: subscriptions as cards - health, the search as chips, the next check, the newest files, "+N" new opens them; phones swipe for actions', async ({ page }) => {
  await page.goto('/');
  const q = `cards_sky_${test.info().project.name} -cards_cloud`;
  const sub = await page.evaluate(
    (q) => fetch('/api/subscriptions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ site: 'test-down', query: q, interval: 86400, initial_max: 0 }) }).then((r) => r.json()),
    q,
  );
  const files = await page.evaluate(async () => {
    const ids = (await (await fetch('/api/search?q=system:type%3Dimage&limit=4')).json()).ids as number[];
    return (await (await fetch('/api/files?ids=' + ids.join(','))).json()).files as { id: number; thumb: string; width: number; height: number }[];
  });
  await page.route('**/api/subscriptions/looks?*', (r) =>
    r.fulfill({ json: { looks: { [sub.id]: { recent: files.map((f) => ({ id: f.id, thumb: f.thumb, w: f.width, h: f.height })), fresh: 3 } } } }),
  );
  let checked = false;
  await page.route(`**/api/subscriptions/${sub.id}/check`, (r) => ((checked = true), r.fulfill({ json: { ok: true } })));
  await page.goto('/downloads');
  await page.getByRole('tab', { name: /Subscriptions/ }).click();
  await unfoldTestSite(page);
  const card = page.locator(`li[data-sub="${sub.id}"]`);
  await expect(card.locator('.health')).toBeVisible();
  await expect(card.locator('.qchip').first()).toHaveText(`cards_sky_${test.info().project.name}`);
  await expect(card.locator('.qchip.neg')).toHaveText('cards_cloud'); // (excluded: struck through)
  await expect(card.locator('.ring')).toBeVisible();
  // The health dot in the very middle of the ring.
  const off = await card.locator('.status').evaluate((el) => {
    const d = el.querySelector('.health')!.getBoundingClientRect(); // (both at once: the tab may still be sliding in)
    const r = el.querySelector('.ring svg')!.getBoundingClientRect();
    return Math.max(Math.abs(d.x + d.width / 2 - (r.x + r.width / 2)), Math.abs(d.y + d.height / 2 - (r.y + r.height / 2)));
  });
  expect(off).toBeLessThanOrEqual(0.5);
  await expect(card.locator('.pics img')).toHaveCount(4); // its newest files
  await expect(card.locator('.facts')).toContainText('Every day');
  // Phones: a swipe to the left shows Check now (and Pause).
  if (isPhone(page)) {
    const body = card.locator('.card-body');
    const box = (await body.boundingBox())!;
    await body.evaluate((el, b) => {
      const fire = (type: string, x: number) =>
        el.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 7, pointerType: 'touch', clientX: x, clientY: b.y + b.height / 2 }));
      fire('pointerdown', b.x + b.width - 20);
      for (let k = 1; k <= 8; k++) fire('pointermove', b.x + b.width - 20 - k * 25);
      fire('pointerup', b.x + b.width - 220);
    }, box);
    await card.getByRole('button', { name: 'Check now' }).click();
    await expect.poll(() => checked).toBe(true);
  }
  // "+3": those files, as a library search (found by this subscription).
  await card.getByRole('button', { name: /3 new files since you last looked/ }).click();
  await expect(page).toHaveURL(new RegExp(`/view\\?.*found_by(%3D|=)${sub.id}`)); // (the results page: the library's search stays)
  await expect(page.locator('.bar .chip').first()).toContainText('found by “cards_sky'); // (named by its search)
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(page).toHaveURL(/\/downloads/);
  await page.evaluate((id) => fetch(`/api/subscriptions/${id}/remove`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }), sub.id);
});

test('downloads: a gallery subscription shows its title, not its link (the link on hover)', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-chromium', 'one run is enough: it subscribes on the server');
  await page.goto('/');
  const link = 'gallery_777_abcdef0123'; // (test-down isn't a gallery site: a real link there is refused as not a post)
  const res = await page.evaluate(
    (link) => fetch('/api/subscriptions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ site: 'test-down', query: link, interval: 86400, initial_max: 0, label: 'A Labeled Comic' }) }).then(async (r) => ({ status: r.status, id: (await r.json()).id as number })),
    link,
  );
  expect(res.status).toBe(200);
  await page.goto('/downloads');
  await page.getByRole('tab', { name: /Subscriptions/ }).click();
  const row = page.locator('li[data-sub] .query', { hasText: 'A Labeled Comic' }).first();
  await expect(row).toBeVisible();
  await expect(row).toHaveAttribute('title', link);
  await expect(page.getByText(link, { exact: true })).toHaveCount(0);
  // (gone again: a later test on this server - or this one run again - subscribes from scratch)
  await page.evaluate((id) => fetch('/api/subscriptions/' + id + '/remove', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }), res.id);
});

test('comics: Browse - a new search calls off the one on its way (its request ends; the new one doesn\'t wait for it)', async ({ page }) => {
  const gallery = (id: number, title: string) => ({ id, token: 'abcdef0123', url: `https://g.test/g/${id}/abcdef0123/`, title, category: 'Manga', pages: 10, tags: [] });
  await page.route('**/api/browse/sites', (r) => r.fulfill({ json: { sites: ['gallery-site'], sorts: { 'gallery-site': [] } } }));
  await page.route('**/api/browse?*', async (r) => {
    const q = new URL(r.request().url()).searchParams.get('q') ?? '';
    const quick = q.includes('quick'); // (the second search adds its tag to the first's)
    if (!quick) await new Promise((res) => setTimeout(res, 4000)); // (a site taking its time)
    await r.fulfill({ json: { galleries: [gallery(quick ? 1 : 2, quick ? 'Quick result' : 'Slow result')], total: 1, next: 0 } }).catch(() => {});
  });
  const failed: string[] = [];
  page.on('requestfailed', (req) => req.url().includes('/api/browse?') && failed.push(new URL(req.url()).searchParams.get('q') ?? ''));
  await page.addInitScript(() => localStorage.removeItem('vitrine.browseSite'));
  await page.goto('/browse');
  const box = page.locator('.browse').getByRole('combobox', { name: 'Search' });
  await box.fill('slow_tag');
  await box.press('Enter');
  await page.waitForTimeout(300);
  const t0 = Date.now();
  await box.fill('quick_tag');
  await box.press('Enter');
  await expect(page.locator('.browse .tile', { hasText: 'Quick result' })).toBeVisible();
  expect(Date.now() - t0).toBeLessThan(2500); // (not after the slow one's 4 s)
  await expect.poll(() => failed.some((q) => q.includes('slow') && !q.includes('quick'))).toBe(true); // its request called off
  await page.waitForTimeout(4200);
  await expect(page.locator('.browse .tile', { hasText: 'Slow result' })).toHaveCount(0); // and never shown
});

// A comic downloading shows on the all comics page from the beginning, without a refresh, with a downloading indicator
// and how many pages. (An empty page never took it in at all: no grid, never "quiet".)
test('comics: a comic downloading comes onto the page without a reload, marked as downloading, its pages counting up', async ({ page }) => {
  const comic = { id: 7, title: 'Some comic', pages: 10, have: 0, created_at: 1, updated_at: 1, read_page: 0, tags: [] };
  let started = false;
  await page.route('**/api/search?*scope=comics*', (r) => {
    const n = started ? 1 : 0;
    r.fulfill({ json: { result: 'r' + n, total: n, comics: n, ids: n ? [7] : [], took_ms: 1, now: 1, unknown: [], seed: 0, shapes: '' } });
  });
  await page.route('**/api/comics/info?*', (r) => r.fulfill({ json: { comics: [comic] } }));
  let opened = 0;
  await page.route('**/api/events', (r) => {
    opened++;
    const progress = (done: number) => `event: progress\ndata: ${JSON.stringify([{ search: 1, post: 1, read: 0, total: -1, comic: 7, pages: 10, done }])}\n\n`;
    const body = opened === 1 ? 'retry: 300\n\n' : opened === 2 ? `retry: 300\n\n${progress(0)}event: downloads\ndata: {}\n\n` : `retry: 300\n\n${progress(3)}`;
    if (opened === 2) started = true;
    return r.fulfill({ status: 200, headers: { 'content-type': 'text/event-stream' }, body });
  });
  await page.goto('/comics');
  const tile = page.locator('.comics .tile');
  // Nothing yet; then the stream says it has begun: there, with no reload.
  await expect(tile).toHaveCount(1, { timeout: 15000 });
  await expect(tile.getByRole('img', { name: 'Downloading' })).toBeVisible({ timeout: 15000 });
  await expect(tile.locator('.comic-chip')).toHaveText(/^\d+\/10$/);
  await expect(tile.locator('.comic-chip')).toHaveText('3/10', { timeout: 15000 });
});

// Browse keeps its search and place, has saved searches, and a right-click menu with a download.
test('comics: Browse - its search and place stay, saved searches keep their site, a tile\'s menu downloads', async ({ page }) => {
  test.skip(isPhone(page), 'right-click');
  const gallery = (id: number) => ({ id, token: 'abcdef0123', url: `https://g.test/g/${id}/abcdef0123/`, title: `Gallery ${id}`, category: 'Manga', pages: 10, tags: [], cover: '' });
  let asked = 0;
  await page.route('**/api/browse/sites', (r) => r.fulfill({ json: { sites: ['gallery-site'], sorts: { 'gallery-site': [] } } }));
  await page.route('**/api/browse?*', (r) => {
    asked++;
    return r.fulfill({ json: { galleries: Array.from({ length: 80 }, (_, i) => gallery(i + 1)), total: 80, next: 0 } });
  });
  let list: { id: number; name: string; query: string; sort: string; count: number }[] = [];
  await page.route('**/api/saved?*scope=browse*', async (r) => {
    if (r.request().method() === 'POST') {
      const b = r.request().postDataJSON();
      list = [...list, { id: 1, name: b.name, query: b.query, sort: b.sort, count: 0 }];
      return r.fulfill({ json: { id: 1, saved: list } });
    }
    return r.fulfill({ json: { saved: list } });
  });
  await page.goto('/browse');
  await page.locator('.browse .bar input').fill('blue_sky ');
  await expect(page).toHaveURL(/q=blue_sky/);
  const scroller = page.locator('#browse-scroller');
  await expect(page.locator('.browse .tile').first()).toBeVisible();
  await scroller.evaluate((el) => (el.scrollTop = 600));
  await page.waitForTimeout(200);
  // Away and back: the same search (not asked again), the same place.
  const before = asked;
  await page.getByRole('button', { name: 'Menu' }).click();
  await page.locator('#nav-drawer').getByRole('button', { name: 'Media', exact: true }).click();
  await expect(page.locator('.browse')).toBeHidden();
  await page.getByRole('button', { name: 'Menu' }).click();
  await unfold(page, 'comics');
  await page.locator('#nav-drawer').getByRole('button', { name: 'Browse' }).click();
  await expect.poll(() => new URL(page.url()).pathname).toBe('/browse'); // (it was /browse/browse)
  await expect(page).toHaveURL(/q=blue_sky/);
  await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBeGreaterThan(500);
  expect(asked).toBe(before);
  // A reload: the search again.
  await page.reload();
  await expect(page.locator('.browse .chip', { hasText: 'blue_sky' })).toBeVisible();
  // Saved, with its site.
  await page.locator('.browse .icon.star').click();
  await page.locator('.small-btn.add').first().click();
  await page.keyboard.press('Enter');
  await expect.poll(() => list.length).toBe(1);
  expect(list[0]).toMatchObject({ query: 'blue_sky', sort: 'gallery-site:newest' });
  await page.keyboard.press('Escape');
  // A tile's menu: Download, the usual dialog.
  await page.locator('.browse .tile').first().click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Download' }).click();
  await expect(page.locator('[role="dialog"][aria-modal="true"]')).toBeVisible();
});

// The icon changes once a download finishes; the tiles already downloaded are greyed out.
test('comics: Browse - a download ending turns its mark into a tick and the tile grey; one failing goes back', async ({ page }) => {
  const gallery = (id: number, extra = {}) => ({ id, token: 'abcdef0123', url: `https://g.test/g/${id}/abcdef0123/`, title: `Gallery ${id}`, category: 'Manga', pages: 10, tags: [], cover: '', ...extra });
  let ended = false;
  await page.route('**/api/browse/sites', (r) => r.fulfill({ json: { sites: ['gallery-site'], sorts: { 'gallery-site': [] } } }));
  await page.route('**/api/browse?*', (r) => {
    const q = new URL(r.request().url()).searchParams.get('q') ?? '';
    if (q.includes('/g/1/')) return r.fulfill({ json: { galleries: [gallery(1, { comic: 77 })], total: 1, next: 0 } });
    return r.fulfill({ json: { galleries: [gallery(1, { queued: true }), gallery(2, { queued: true }), gallery(3, { comic: 5 }), gallery(4)], total: 4, next: 0 } });
  });
  await page.route('**/api/downloads?active=1', (r) =>
    r.fulfill({
      json: {
        searches: ended
          ? [{ id: 2, site: 'gallery-site', query: gallery(2).url, state: 'failed' }]
          : [{ id: 1, site: 'gallery-site', query: gallery(1).url, state: 'running' }, { id: 2, site: 'gallery-site', query: gallery(2).url, state: 'running' }],
        sites_paused: {},
      },
    }),
  );
  await page.route('**/api/events', (r) => r.fulfill({ status: 200, headers: { 'content-type': 'text/event-stream' }, body: 'retry: 300\n\nevent: downloads\ndata: {}\n\n' }));
  await page.goto('/browse');
  const tile = (name: string) => page.locator('.browse .tile', { hasText: name }).first();
  await expect(tile('Gallery 1').getByRole('img', { name: 'Downloading' })).toBeVisible();
  // One the library has: grey from the start; one it doesn't: not. (A veil: no filter on the picture, which flickered.)
  await expect(tile('Gallery 3').locator('.had-veil')).toHaveCount(1);
  await expect(tile('Gallery 4').locator('.had-veil')).toHaveCount(0);
  expect(await tile('Gallery 3').locator('.fit').evaluate((el) => getComputedStyle(el).filter)).toBe('none');
  expect(await tile('Gallery 3').locator('.had-veil').evaluate((el) => getComputedStyle(el).transitionProperty)).toBe('opacity');
  ended = true;
  await expect(tile('Gallery 1').getByRole('img', { name: 'Downloaded' })).toBeVisible({ timeout: 10000 });
  await expect(tile('Gallery 1').getByRole('img', { name: 'In library' })).toBeVisible({ timeout: 10000 });
  await expect(tile('Gallery 1').locator('.had-veil')).toHaveCount(1);
  await expect(tile('Gallery 2').locator('.comic-status')).toHaveCount(0);
});

// A click off the panel closes it instead of opening the comic under the cursor, as on the media page.
test('details panels on Comics and Browse: a click off closes them and does nothing else', async ({ page }) => {
  test.skip(isPhone(page), 'a column beside the grid');
  const gallery = (id: number) => ({ id, token: 'abcdef0123', url: `https://g.test/g/${id}/abcdef0123/`, title: `Gallery ${id}`, category: 'Manga', pages: 10, tags: [], cover: '' });
  await page.route('**/api/browse/sites', (r) => r.fulfill({ json: { sites: ['gallery-site'], sorts: { 'gallery-site': [] } } }));
  await page.route('**/api/browse?*', (r) => r.fulfill({ json: { galleries: [1, 2, 3, 4].map(gallery), total: 4, next: 0 } }));
  await page.goto('/browse');
  const cards = page.locator('.browse .tile');
  await expect(cards).toHaveCount(4);
  const panel = page.getByRole('complementary', { name: 'Details' });
  await cards.nth(0).click();
  await expect(panel).toBeVisible();
  await expect(panel).toContainText('Gallery 1');
  await page.waitForTimeout(350);
  await cards.nth(1).click();
  await expect(panel).toHaveCount(0); // (not Gallery 2's)
  await page.waitForTimeout(300);
  // And the next click is a click again.
  await cards.nth(1).click();
  await expect(panel).toContainText('Gallery 2');
  // Inside it: it stays.
  await panel.getByRole('heading', { name: 'Details' }).click();
  await expect(panel).toBeVisible();
});

// Right-click rename; click and hold: the same tilted effect with a border; a finished download animates into a tick.
test('comics: a menu renames; held, a comic drops on a collection; a finished download turns into a tick and goes', async ({ page }) => {
  test.skip(isPhone(page), 'a mouse');
  const comic = (id: number, title: string, extra = {}) => ({ id, title, pages: 10, have: 10, created_at: 1, updated_at: 1, read_page: 0, tags: [], cover_w: 700, cover_h: 1000, ...extra });
  const stack = 2 ** 31 + 5;
  let have = 3;
  let seven = 'Comic 7';
  const info = (id: number) =>
    id === stack ? comic(stack, 'A series', { stack: { id: 5, name: 'A series', count: 2, read: 0, cover: 8 } }) : comic(id, id === 7 ? seven : 'Comic ' + id, { have: id === 9 ? have : 10 });
  await page.route('**/api/search?*scope=comics*', (r) => r.fulfill({ json: { result: 'r', total: 3, comics: 3, ids: [7, stack, 9], took_ms: 1, now: 1, unknown: [], seed: 0, shapes: '' } }));
  await page.route('**/api/comics/info?*', (r) => {
    const ids = new URL(r.request().url()).searchParams.get('ids')!.split(',').map(Number);
    return r.fulfill({ json: { comics: ids.map(info) } });
  });
  await page.route('**/api/comics/collections', (r) => r.fulfill({ json: { collections: [{ id: 5, name: 'A series', count: 2, read: 0, cover: 8 }] } }));
  const put: unknown[] = [];
  await page.route('**/api/comics/do/collection', (r) => {
    put.push(r.request().postDataJSON());
    return r.fulfill({ json: { changed: 1 } });
  });
  const titled: unknown[] = [];
  await page.route(/\/api\/comics\/7(\?|$)/, (r) => {
    titled.push(r.request().postDataJSON());
    seven = 'A better name';
    return r.fulfill({ json: { ok: true } });
  });
  let opened = 0;
  await page.route('**/api/events', (r) => {
    opened++;
    const running = `event: progress\ndata: ${JSON.stringify([{ search: 1, post: 1, read: 0, total: -1, comic: 9, pages: 10, done: 3 }])}\n\n`;
    if (opened >= 3) have = 10;
    return r.fulfill({ status: 200, headers: { 'content-type': 'text/event-stream' }, body: 'retry: 400\n\n' + (opened < 3 ? running : 'event: progress\ndata: []\n\n') });
  });
  await page.goto('/comics');
  const tile = (name: string) => page.locator('.comics .tile', { hasText: name }).first();
  await expect(tile('Comic 7')).toBeVisible();
  // The mark while it comes, then a tick, then nothing.
  await expect(tile('Comic 9').getByRole('img', { name: 'Downloading' })).toBeVisible({ timeout: 10000 });
  expect(await tile('Comic 9').getByRole('img', { name: 'Downloading' }).evaluate((el) => getComputedStyle(el).backgroundColor)).not.toBe('rgba(0, 0, 0, 0)'); // (its round background)
  await expect(tile('Comic 9').getByRole('img', { name: 'Downloaded' })).toBeVisible({ timeout: 10000 });
  await expect(tile('Comic 9').getByRole('img', { name: 'Downloaded' })).toHaveCount(0, { timeout: 5000 });
  // Right-click: Rename.
  await tile('Comic 7').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Rename' }).click();
  const title = page.getByRole('textbox', { name: /title/i });
  await title.fill('A better name');
  await title.press('Enter');
  await expect.poll(() => titled).toEqual([{ title: 'A better name' }]);
  await expect(tile('A better name')).toBeVisible();
  await page.mouse.move(2, 2); // (no card open)
  await page.waitForTimeout(300);
  // Through a hover card and back: the title's width follows the card as it's drawn, no jump as it lands.
  const before = await tile('A better name').evaluate((el) => (el.querySelector('.comic-foot') as HTMLElement).getBoundingClientRect().width);
  const widths = page.evaluate(
    () =>
      new Promise<number[]>((done) => {
        const out: number[] = [];
        const start = performance.now();
        const look = () => {
          const f = document.querySelector<HTMLElement>('.tile.zoomed .comic-foot, .tile.shrinking .comic-foot');
          if (f) out.push(f.getBoundingClientRect().width);
          if (performance.now() - start < 1500) requestAnimationFrame(look);
          else done(out);
        };
        look();
      }),
  );
  const near = (await tile('A better name').boundingBox())!;
  await page.mouse.move(near.x + near.width / 2 - 4, near.y + near.height / 2);
  await page.mouse.move(near.x + near.width / 2, near.y + near.height / 2);
  await page.waitForTimeout(600);
  await page.mouse.move(2, 2);
  const seen = await widths;
  expect(seen.length).toBeGreaterThan(5);
  const last = seen[seen.length - 1];
  expect(Math.abs(last - before)).toBeLessThan(6); // (shrunk back to the tile's width with the card, not at the end)
  await page.waitForTimeout(300);
  const t = (await tile('A better name').boundingBox())!;
  const k = (await tile('A series').boundingBox())!;
  // Moved at once: selecting, as ever - not picked up.
  await page.mouse.move(t.x + t.width / 2, t.y + t.height / 2);
  await page.mouse.down();
  await page.mouse.move(t.x + t.width / 2 + 30, t.y + t.height / 2);
  await page.waitForTimeout(400);
  await expect(page.locator('.lift-ghost')).toHaveCount(0);
  await page.mouse.up();
  await expect(page.getByRole('toolbar')).toBeVisible();
  await page.getByRole('button', { name: 'Clear selection' }).click();
  await expect(page.getByRole('toolbar')).toHaveCount(0);
  // Let go where it started: never two of it at once - the tile itself back only as its copy has gone.
  await page.mouse.move(2, 2);
  await page.waitForTimeout(300);
  await page.mouse.move(t.x + t.width / 2, t.y + t.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(450);
  await expect(page.locator('.lift-ghost')).toHaveCount(1);
  const both = page.evaluate(
    () =>
      new Promise<number>((done) => {
        let seen = 0;
        const look = () => {
          const ghost = document.querySelector('.lift-ghost');
          if (!ghost) return done(seen);
          const home = document.querySelector<HTMLElement>('.tile[aria-label="A better name"]');
          if (home && !document.querySelector('.tile.lift-source') && getComputedStyle(home).visibility !== 'hidden') seen++;
          requestAnimationFrame(look);
        };
        look();
      }),
  );
  await page.mouse.up();
  expect(await both).toBe(0);
  // Held: picked up, tilted; over the collection it lights; let go, it goes in.
  await page.mouse.move(2, 2);
  await page.waitForTimeout(300);
  await page.mouse.move(t.x + t.width / 2, t.y + t.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(450);
  await expect(page.locator('.lift-ghost')).toHaveCount(1);
  await page.mouse.move(k.x + k.width / 2, k.y + k.height / 2, { steps: 4 });
  await expect(page.locator('.tile.drop-target')).toHaveCount(1);
  await page.mouse.up();
  await expect.poll(() => put).toEqual([{ ids: [7], collection: 5 }]);
  await expect(page.locator('.lift-ghost')).toHaveCount(0);
});

// A collection clicked didn't unstack (with a mouse its tile is a hover card, which the motion left out), and going
// back switched abruptly from the top comic's picture to the collection's.
test('comics: a collection clicked with a mouse unstacks; going back, its tile fades in over the pile', async ({ page }) => {
  test.skip(isPhone(page), 'a mouse');
  const comic = (id: number, title: string, extra = {}) => ({ id, title, pages: 10, have: 10, created_at: 1, updated_at: 1, read_page: 0, tags: [], cover_w: 700, cover_h: 1000, ...extra });
  const stack = 2 ** 31 + 5;
  await page.addInitScript(() => {
    const w = window as any;
    w.__tiles = [];
    const orig = Element.prototype.animate;
    Element.prototype.animate = function (this: Element, k: any, o: any) {
      if (this.classList.contains('tile')) w.__tiles.push({ id: (this as HTMLElement).dataset.id ?? 'ghost', turns: JSON.stringify(k).includes('scale'), tilts: JSON.stringify(k).includes('rotate'), fades: k?.[0]?.opacity === 0, leaves: k?.[0]?.opacity === 1 && k?.[k.length - 1]?.opacity === 0, delay: o?.delay ?? 0 });
      return orig.call(this, k, o);
    };
  });
  await page.route('**/api/search?*scope=comics*', (r) => {
    const inside = new URL(r.request().url()).searchParams.get('collection') === '5';
    const ids = inside ? [7, 8] : [stack, 9];
    r.fulfill({ json: { result: inside ? 'in' : 'out', total: 2, comics: 2, ids, took_ms: 1, now: 1, unknown: [], seed: 0, shapes: '' } });
  });
  await page.route('**/api/comics/info?*', (r) => {
    const ids = new URL(r.request().url()).searchParams.get('ids')!.split(',').map(Number);
    r.fulfill({ json: { comics: ids.map((id) => (id === stack ? comic(stack, 'A series', { stack: { id: 5, name: 'A series', count: 2, read: 0, cover: 7 } }) : comic(id, 'Comic ' + id))) } });
  });
  await page.route('**/api/comics/collections', (r) => r.fulfill({ json: { collections: [{ id: 5, name: 'A series', count: 2, read: 0, cover: 7 }] } }));
  await page.goto('/comics');
  const series = page.locator('.comics .tile', { hasText: 'A series' }).first();
  await expect(series).toBeVisible();
  await page.waitForTimeout(600);
  const barBefore = await page.locator('.comics header').evaluate((el) => (el as HTMLElement).offsetHeight);
  const b = (await series.boundingBox())!;
  await page.mouse.move(b.x + b.width / 2 - 4, b.y + b.height / 2);
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
  await expect(page.locator('.tile.zoomed')).toHaveCount(1); // (its hover card)
  await page.waitForTimeout(400);
  await page.evaluate(() => ((window as any).__tiles = []));
  await page.mouse.down();
  await page.mouse.up();
  await expect(page.locator('.comics .tile', { hasText: 'Comic 8' })).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => (window as any).__tiles.filter((x: any) => x.turns && (x.id === '7' || x.id === '8')).length))
    .toBe(2);
  const dealt = await page.evaluate(() => (window as any).__tiles.filter((x: any) => x.turns) as { id: string; delay: number }[]);
  expect(dealt[1].delay).toBeGreaterThan(dealt[0].delay); // (one after another)
  // The collection's tile goes as they start, not after them.
  const leaving = await page.evaluate(() => (window as any).__tiles.filter((x: any) => x.leaves) as { delay: number }[]);
  expect(leaving.length).toBeGreaterThan(0);
  for (const l of leaving) expect(l.delay).toBeLessThan(100);
  expect(await page.evaluate(() => (window as any).__tiles.filter((x: any) => x.turns && x.tilts).length)).toBe(0);
  await page.waitForTimeout(600);
  // The bar with its name is as tall as the search bar: the page doesn't shift.
  expect(await page.locator('.comics header').evaluate((el) => (el as HTMLElement).offsetHeight)).toBe(barBefore);
  // Back: they go in under the collection's tile, in front all along; its edges slide out once they're in.
  await page.mouse.move(2, 2);
  await page.evaluate(() => ((window as any).__tiles = []));
  const order = page.evaluate(
    () =>
      new Promise<{ behind: number; front: number; edges: number }>((done) => {
        const out = { behind: 0, front: 0, edges: 0 };
        const start = performance.now();
        const look = () => {
          const tile = [...document.querySelectorAll<HTMLElement>('.comics .sizer > .tile:not(.ghost)')].find((t) => t.textContent?.includes('A series'));
          const ghosts = document.querySelectorAll<HTMLElement>('.sizer > .ghost');
          if (tile && ghosts.length) {
            for (const g of ghosts) {
              if (Number(getComputedStyle(tile).zIndex) > Number(getComputedStyle(g).zIndex)) out.front++;
              else out.behind++;
            }
          }
          if (tile?.querySelector('.deck > span')?.getAnimations().length) out.edges++;
          if (performance.now() - start < 900) requestAnimationFrame(look);
          else done(out);
        };
        look();
      }),
  );
  await page.getByRole('button', { name: 'Back to all comics' }).click();
  await expect(page.locator('.comics .tile', { hasText: 'A series' })).toBeVisible();
  const seen = await order;
  expect(seen.behind).toBe(0);
  expect(seen.front).toBeGreaterThan(0);
  expect(seen.edges).toBeGreaterThan(0);
  await expect(page.locator('.sizer > .ghost')).toHaveCount(0, { timeout: 3000 });
});

test('comics: a comic card keeps its title, chips and mark as they are while it grows and shrinks (held, not scaled with it)', async ({ page }) => {
  test.skip(isPhone(page), 'a hover: a mouse');
  const ids = (await page.request.get('/api/search?q=system:type%3Dimage&limit=1').then((r) => r.json())).ids as number[];
  const thumb = ((await page.request.get('/api/files?ids=' + ids[0]).then((r) => r.json())).files as { thumb: string }[])[0].thumb;
  const gallery = (id: number) => ({ id, token: 'abcdef0123', url: `https://g.test/g/${id}/abcdef0123/`, title: `Gallery ${id}`, category: 'Manga', pages: 10, tags: [], cover: `https://img.g.test/c/${id}.webp`, queued: true });
  await page.route('**/api/browse/sites', (r) => r.fulfill({ json: { sites: ['gallery-site'], sorts: { 'gallery-site': [] } } }));
  await page.route('**/api/browse?*', (r) => r.fulfill({ json: { galleries: [1, 2, 3, 4, 5].map(gallery), total: 5, next: 0 } }));
  await page.route('**/api/browse/image?*', async (r) => r.fulfill({ response: await page.request.get(thumb) }));
  await page.goto('/browse');
  const tile = page.locator('.browse .tile').nth(1);
  await expect(tile.locator('.fit > img.in')).toHaveCount(1);
  await page.waitForTimeout(400);
  // Every frame while it moves: the pages chip's place against the title, its height, the mark's size.
  const watch = () =>
    page.evaluate(
      () =>
        new Promise<number[][]>((done) => {
          const out: number[][] = [];
          const t0 = performance.now();
          const step = () => {
            const t = document.querySelectorAll('.browse .tile')[1];
            const chip = t.querySelector('.comic-chip')!.getBoundingClientRect();
            const title = t.querySelector('.comic-title')!.getBoundingClientRect();
            const r = t.getBoundingClientRect();
            out.push([title.top - chip.top, chip.left - title.left, chip.height, t.querySelector('.comic-status')!.getBoundingClientRect().width, chip.left - r.left, r.bottom - chip.bottom]); // (and its place from the tile's corner: no nudge as it lands)
            if (performance.now() - t0 < 500) requestAnimationFrame(step);
            else done(out);
          };
          requestAnimationFrame(step);
        }),
    );
  const spread = (frames: number[][]) => [0, 1, 2, 3, 4, 5].map((k) => Math.max(...frames.map((f) => f[k])) - Math.min(...frames.map((f) => f[k])));
  const growing = watch();
  await tile.hover();
  for (const [k, d] of spread(await growing).entries()) expect(d).toBeLessThan(k >= 4 ? 0.1 : 0.5);
  const shrinking = watch();
  await page.mouse.move(5, 400);
  for (const [k, d] of spread(await shrinking).entries()) expect(d).toBeLessThan(k >= 4 ? 0.1 : 0.5);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('comics: Browse - the details panel\'s pages show as each sheet of them comes (a pulse in their places meanwhile)', async ({ page }) => {
  const ids = (await page.request.get('/api/search?q=system:type%3Dimage&limit=2').then((r) => r.json())).ids as number[];
  const thumb = ((await page.request.get('/api/files?ids=' + ids[0]).then((r) => r.json())).files as { thumb: string }[])[0].thumb;
  const gallery = (id: number) => ({ id, token: 'abcdef0123', url: `https://g.test/g/${id}/abcdef0123/`, title: `Gallery ${id}`, category: 'Manga', pages: 10, tags: [{ ns: 'female', name: 'blue_sky' }], cover: `https://img.g.test/c/${id}.webp` });
  await page.route('**/api/browse/sites', (r) => r.fulfill({ json: { sites: ['gallery-site'], sorts: { 'gallery-site': [] } } }));
  await page.route('**/api/browse?*', (r) => r.fulfill({ json: { galleries: [1, 2, 3].map(gallery), total: 3, next: 0 } }));
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  await page.route('**/api/browse/image?*', async (r) => {
    if (r.request().url().includes('sheet')) await held;
    await r.fulfill({ response: await page.request.get(thumb) });
  });
  await page.route('**/api/browse/gallery?*', (r) =>
    r.fulfill({ json: { thumbs: Array.from({ length: 6 }, (_, i) => ({ page: i, url: `https://img.g.test/sheet${i < 3 ? 1 : 2}.webp`, x: 0, y: 0, w: 100, h: 140 })), pages: 1 } }));
  await page.goto('/browse');
  await page.locator('.browse .tile').nth(0).click();
  await expect(page.getByRole('button', { name: 'Download', exact: true })).toHaveCSS('background-color', 'rgb(203, 166, 247)'); // (purple)
  await expect(page.locator('.pages .thumb')).toHaveCount(6); // (all there at once, with their numbers)
  await expect(page.locator('.pages .thumb.waiting')).toHaveCount(6);
  release();
  await expect(page.locator('.thumb.waiting')).toHaveCount(0);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('comics: Browse - a page whose galleries are all blacklisted (hidden by the server) goes on to the next', async ({ page }) => {
  const gallery = (id: number) => ({ id, token: 'abcdef0123', url: `https://gallery.test/g/${id}/abcdef0123/`, title: `Some Comic ${id}`, category: 'Manga', pages: 24, tags: [] });
  await page.route('**/api/browse/sites', (r) => r.fulfill({ json: { sites: ['gallery-site'], sorts: { 'gallery-site': [] } } }));
  await page.route('**/api/browse?*', (r) => {
    const before = Number(new URL(r.request().url()).searchParams.get('before'));
    // (the first page: every gallery hidden - none sent, the cursor past them)
    return r.fulfill({ json: before === 0 ? { galleries: [], total: 40, next: 21, hidden: 20 } : { galleries: [gallery(20), gallery(19)], total: 40, next: 0, hidden: 0 } });
  });
  await page.goto('/browse');
  await expect(page.locator('.browse .tile')).toHaveCount(2);
  await expect(page.getByText('No galleries')).toHaveCount(0);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('comics: Browse opens with its default search (Settings > Library, Browse search)', async ({ page }) => {
  // (settings are shared: put back at the end)
  const set = (v: string) => page.evaluate((v) => fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ browseSearch: v }) }), v);
  await page.route('**/api/browse/sites', (r) => r.fulfill({ json: { sites: ['gallery-site'], sorts: { 'gallery-site': [] } } }));
  const asked: string[] = [];
  await page.route('**/api/browse?*', (r) => {
    asked.push(new URL(r.request().url()).searchParams.get('q') ?? '');
    return r.fulfill({ json: { galleries: [], total: 0, next: 0 } });
  });
  await page.goto('/');
  await set('blue_sky');
  try {
    await page.goto('/browse');
    await expect.poll(() => asked[0]).toContain('blue_sky');
    await expect(page.locator('.browse .bar .chip')).toHaveText(['blue_sky']);
  } finally {
    await set('');
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  }
});

test('settings: Comics and Browse each have a default search and sort - Comics opens with its search, Browse\'s sort is a field too', async ({ page }) => {
  // (settings are shared: put back at the end)
  const put = (v: object) => page.evaluate((v) => fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(v) }), v);
  const get = () => page.evaluate(() => fetch('/api/settings').then((r) => r.json()));
  await page.route('**/api/browse/sites', (r) => r.fulfill({ json: { sites: ['gallery-site'], sorts: { 'gallery-site': ['popular', 'top-day'] } } }));
  await page.goto('/');
  await put({ comicsSearch: 'system:pages>5' });
  try {
    // Comics opens with its default search: only the 12-page comic.
    await page.goto('/comics');
    await expect(page.locator('.comics .bar .chip')).toHaveText(['more than 5 pages']);
    await expect(page.locator('.comics .tile .comic-title')).toHaveText(['Blue Sky Comic']);
    // Settings: a Comics card and a Browse card, each its default search and sort.
    await page.goto('/settings/library');
    await expect(page.getByRole('group', { name: 'Comics default search' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Comics default sort' })).toBeVisible();
    await expect(page.getByRole('group', { name: 'Browse default search' })).toBeVisible();
    await page.getByRole('button', { name: 'Browse default sort' }).click();
    await page.getByRole('menuitem', { name: 'Top yesterday' }).or(page.getByRole('menuitemradio', { name: 'Top yesterday' })).click();
    await expect.poll(async () => (await get()).browseSort).toBe('top-day');
    await expect(page.getByRole('button', { name: 'Browse default sort' })).toContainText('Top yesterday');
  } finally {
    await put({ comicsSearch: '', browseSort: 'newest', browseSearch: '' });
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  }
});

test('settings: Browse search has Browse\'s own filter menu (as on the page)', async ({ page }) => {
  await page.route('**/api/browse/sites', (r) => r.fulfill({ json: { sites: ['gallery-site'], sorts: { 'gallery-site': [] } } }));
  await page.goto('/settings/library');
  const field = page.getByRole('group', { name: 'Browse default search' });
  await field.getByRole('button', { name: 'Filters', exact: true }).click();
  const menu = page.getByRole('dialog', { name: /filter/i });
  await expect(menu.getByRole('button', { name: /^Rating/ })).toBeVisible(); // (the gallery site's filters: its stars)
  await expect(menu.getByRole('button', { name: /^Has a torrent/ })).toBeVisible();
  await expect(menu.getByRole('button', { name: /^Category/ })).toBeVisible();
  await expect(menu.getByRole('button', { name: /^Length/ })).toHaveCount(0); // (not the library's)
  await expect(menu.getByText('From', { exact: true })).toHaveCount(0); // (no site: the setting is for all of them)
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('settings: Browse search has Browse\'s orders too - a site\'s list (no search then), and Browse opens in it', async ({ page }) => {
  // (settings are shared: put back at the end)
  const put = (v: object) => page.evaluate((v) => fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(v) }), v);
  const get = () => page.evaluate(() => fetch('/api/settings').then((r) => r.json()));
  await page.route('**/api/browse/sites', (r) => r.fulfill({ json: { sites: ['gallery-site'], sorts: { 'gallery-site': ['popular', 'top-day'] } } }));
  const asked: string[] = [];
  await page.route('**/api/browse?*', (r) => {
    const u = new URL(r.request().url());
    asked.push(`${u.searchParams.get('sort') ?? ''}|${u.searchParams.get('q') ?? ''}`);
    return r.fulfill({ json: { galleries: [], total: 0, next: 0 } });
  });
  await page.goto('/');
  await put({ browseSearch: 'blue_sky', browseSort: 'newest' });
  try {
    await page.goto('/settings/library');
    const field = page.getByRole('group', { name: 'Browse default search' });
    await field.getByRole('button', { name: 'Filters', exact: true }).click();
    await page.getByRole('button', { name: /^Sort by/ }).click();
    await page.getByRole('button', { name: /^Popular now/ }).click();
    await expect.poll(async () => { const s = await get(); return `${s.browseSort}|${s.browseSearch}`; }).toBe('popular|'); // (a list has no search)
    // (no "not the default order" dot: here the order picked is the default)
    await page.keyboard.press('Escape');
    await expect(field.locator('.filt .dot')).toHaveCount(0);
    await expect(field.getByRole('button', { name: 'Filters', exact: true })).not.toHaveClass(/changed/);
    await page.goto('/browse');
    await expect.poll(() => asked[0]).toBe('popular|');
    // (opened in its default order: no "not the default order" dot)
    await expect(page.locator('.browse .filt')).toBeVisible();
    await expect(page.locator('.browse .filt .dot')).toHaveCount(0);
  } finally {
    await put({ browseSearch: '', browseSort: 'newest' });
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  }
});

test('comics: Browse - a new search clears the last one\'s galleries at once (a spinner until the new ones come)', async ({ page }) => {
  const gallery = (id: number) => ({ id, token: 'abcdef0123', url: `https://gallery.test/g/${id}/abcdef0123/`, title: `Some Comic ${id}`, category: 'Manga', pages: 24, tags: [] });
  await page.route('**/api/browse/sites', (r) => r.fulfill({ json: { sites: ['gallery-site'], sorts: { 'gallery-site': [] } } }));
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  await page.route('**/api/browse?*', async (r) => {
    const q = new URL(r.request().url()).searchParams.get('q');
    if (q) await held; // (the site slow to answer the new tag)
    await r.fulfill({ json: { galleries: q ? [gallery(7)] : [1, 2, 3].map(gallery), total: q ? 1 : 3, next: 0 } });
  });
  await page.goto('/browse');
  const tiles = page.locator('.browse .tile');
  await expect(tiles).toHaveCount(3);
  const box = page.locator('.browse').getByRole('combobox', { name: 'Search' });
  await box.fill('blue_sky');
  await box.press('Enter');
  await expect(tiles).toHaveCount(0);
  await expect(page.locator('.browse .first-load')).toBeVisible();
  release();
  await expect(tiles).toHaveCount(1);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('comics: Browse - a gallery site\'s galleries as covers (marked when in the library or downloading), more as it scrolls; a preview with tags and page thumbnails; Download, a tag\'s search or subscription', async ({ page }) => {
  // A made-up site (the test server has no gallery site): its answers mocked.
  const now = Date.now();
  const gallery = (id: number, extra: object = {}) => ({
    id, token: 'abcdef0123', url: `https://gallery.test/g/${id}/abcdef0123/`, title: `Some Comic ${id}`, category: 'Manga', pages: 24, posted: now - id * 3600_000,
    cover: `https://img.gallery.test/c/${id}.webp`, rating: 4.5, uploader: 'someone', tags: [{ ns: 'creator', name: 'some_artist' }, { ns: 'female', name: 'blue_sky' }, { name: 'landscape' }, { ns: 'female', name: 'blue_sky' }], ...extra, // (a tag twice: the panel still opens)
  });
  const thumb = await page.evaluate(async () => {
    const ids = (await (await fetch('/api/search?q=system:type%3Dimage&limit=1')).json()).ids;
    return (await (await fetch('/api/files?ids=' + ids[0])).json()).files[0].thumb as string;
  }).catch(() => '');
  await page.route('**/api/browse/sites', (r) => r.fulfill({ json: { sites: ['gallery-site', 'other-site'], sorts: { 'gallery-site': ['popular', 'top-day'], 'other-site': [] } } }));
  await page.route('**/api/browse/tags?*', (r) => r.fulfill({ json: { suggestions: [{ tag: 'female:blue_sky', count: 0 }] } }));
  const pages: string[] = [];
  const sorts: string[] = [];
  const siteOf: string[] = [];
  await page.route('**/api/browse?*', (r) => {
    const u = new URL(r.request().url());
    pages.push(`${u.searchParams.get('q')}|${u.searchParams.get('before')}`);
    sorts.push(u.searchParams.get('sort') ?? '');
    siteOf.push(u.searchParams.get('site') ?? '');
    const before = Number(u.searchParams.get('before'));
    if (before === 0) return r.fulfill({ json: { galleries: [gallery(30, { comic: 7 }), gallery(29, { queued: true }), ...Array.from({ length: 18 }, (_, k) => gallery(28 - k))], total: 23, next: u.searchParams.get('q') ? 5 : 11 } });
    return r.fulfill({ json: { galleries: [gallery(10), gallery(9), gallery(8)], total: 23, next: 0 } });
  });
  await page.route('**/api/browse/gallery?*', (r) => {
    const p = Number(new URL(r.request().url()).searchParams.get('p'));
    const thumbs = Array.from({ length: 4 }, (_, k) => ({ page: p * 4 + k, url: 'https://img.gallery.test/t/sprite.webp', x: k * 200, y: 0, w: 200, h: 280 }));
    return r.fulfill({ json: { thumbs, pages: 2 } });
  });
  await page.route('**/api/browse/image?*', async (r) => (thumb ? r.fulfill({ response: await page.request.get(thumb) }) : r.fulfill({ status: 404 })));
  let subscribed: { query: string; label: string } | null = null;
  await page.route('**/api/subscriptions', async (r) => {
    if (r.request().method() !== 'POST') return r.continue();
    subscribed = r.request().postDataJSON();
    return r.fulfill({ json: { id: 999 } });
  });
  // Comics > Browse in the menu: a page of its own.
  await page.goto('/');
  await page.getByRole('button', { name: 'Menu' }).click();
  const drawer = page.locator('#nav-drawer');
  if (!(await drawer.getByRole('button', { name: 'Browse' }).isVisible())) await drawer.locator('.tab-row', { hasText: 'Comics' }).getByRole('button', { name: 'Unfold' }).click();
  await drawer.getByRole('button', { name: 'Browse' }).click();
  await expect(page).toHaveURL(/\/browse(\?site=[^&]*)?$/);
  // The library's own search bar and grid (the same tiles), the count in the top bar.
  await expect(page.locator('.browse').getByRole('combobox', { name: 'Search' })).toBeVisible();
  const cards = page.locator('.browse .tile');
  await expect(cards.nth(19)).toBeVisible(); // (the first page; the next may come at once, near its end)
  await expect(page.getByText('23 galleries')).toBeVisible();
  await expect(cards.nth(0).getByRole('img', { name: 'In library' })).toBeVisible(); // (icons, no words)
  await expect(cards.nth(1).getByRole('img', { name: 'Downloading' })).toBeVisible();
  // More as it scrolls (the next page, from where the last ended).
  await page.locator('#browse-scroller').evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
  // (the next page asked for from where the first ended; the grid draws only the rows near the screen - its last
  // gallery, not a count of tiles)
  await expect.poll(() => pages, { timeout: 10000 }).toContain('|11');
  await page.locator('#browse-scroller').evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
  await expect(cards.filter({ hasText: 'Some Comic 8' })).toBeVisible({ timeout: 10000 });
  // A gallery's details: the app's details panel, laid out like a comic's - facts, its gallery page, its tags (the
  // same Tags section, nothing to edit), its pages' thumbnails (more of them on request).
  await page.locator('#browse-scroller').evaluate((el) => el.scrollTo({ top: 0 }));
  await page.waitForTimeout(500); // (a touch right after scrolling only stops it, as on iOS)
  await cards.nth(2).click();
  const panel = page.getByRole('complementary', { name: 'Details' });
  await expect(panel.getByRole('heading', { name: 'Some Comic 28' })).toBeVisible();
  await expect(panel.locator('.facts')).toContainText('24');
  await expect(panel.getByRole('button', { name: 'some_artist', exact: true })).toBeVisible(); // (as the library keeps tags)
  await expect(panel.getByRole('button', { name: 'blue_sky', exact: true })).toBeVisible();
  await expect(panel.getByRole('heading', { name: /^Female/ })).toBeVisible(); // (the site's own namespaces, as a download keeps them)
  await expect(panel.getByRole('button', { name: 'Edit tags' })).toHaveCount(0);
  // Its pages: one row to swipe through (a carousel), the next ones loading as its end comes near.
  const strip = panel.locator('.thumbs');
  await expect(panel.locator('.thumb:not(.placeholder)').first()).toBeVisible();
  await strip.evaluate((el) => el.scrollTo({ left: el.scrollWidth }));
  await expect(panel.locator('.thumb:not(.placeholder)')).toHaveCount(8);
  expect(await panel.locator('.thumb').evaluateAll((ts) => new Set(ts.map((t) => Math.round(t.getBoundingClientRect().top))).size)).toBe(1);
  expect(await strip.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  if (!isPhone(page)) {
    // With a mouse: arrows at its ends.
    await strip.evaluate((el) => el.scrollTo({ left: 0 }));
    await expect(panel.getByRole('button', { name: 'Earlier pages' })).toHaveCount(0);
    await panel.getByRole('button', { name: 'Later pages' }).click();
    await expect.poll(() => strip.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
  }
  // Download (an icon in the panel's header): once or a subscription (an ongoing gallery's newer versions come in) -
  // the New download dialog, named by the gallery's title (in the lists too); then it says so.
  await page.getByRole('button', { name: 'Download', exact: true }).click();
  const dl = newDl(page);
  await expect(dl.getByRole('heading', { name: 'Download once or subscribe?' })).toBeVisible();
  await expect(dl).toContainText('Some Comic 28');
  await dl.getByRole('tab', { name: /Subscribe/ }).click();
  await dl.getByRole('button', { name: 'Subscribe', exact: true }).click();
  await expect.poll(() => subscribed).toMatchObject({ query: 'https://gallery.test/g/28/abcdef0123/', label: 'Some Comic 28' });
  await expect(page.getByRole('img', { name: 'Downloading' }).first()).toBeVisible();
  // A tag: a new search for it here (the tag's menu), in the site's own syntax.
  await panel.getByRole('button', { name: 'landscape', exact: true }).click();
  await page.getByRole('menuitem', { name: /^New search/ }).click();
  await expect.poll(() => pages.some((p) => p.startsWith('"landscape$"|0') || p.startsWith('landscape|0'))).toBe(true);
  await page.waitForTimeout(300);
  expect(pages.filter((p) => p.endsWith('|11') && !p.startsWith('|'))).toEqual([]); // (never the first search's cursor)
  // Its category: a search of that category.
  await cards.nth(0).click();
  await panel.getByRole('button', { name: 'Manga' }).click();
  await expect.poll(() => pages).toContain('category:manga|0');
  // The filter menu: the site's own filters (chips, sent in the site's terms)...
  const bar = page.locator('.browse .bar');
  await bar.getByRole('button', { name: 'Filters' }).click();
  const menu = page.getByRole('dialog', { name: 'Filters' });
  await menu.getByRole('button', { name: 'Has a torrent' }).click();
  await expect.poll(() => pages).toContain('category:manga filter:torrent|0');
  await expect(bar.getByText('has a torrent').first()).toBeVisible();
  await bar.getByRole('button', { name: 'Filters' }).click();
  await menu.getByRole('button', { name: 'Number of pages' }).click();
  await page.getByRole('dialog').getByRole('spinbutton').fill('20');
  await page.getByRole('dialog').getByRole('button', { name: 'Add filter' }).click();
  await expect.poll(() => pages).toContain('category:manga filter:torrent pages:21-|0');
  // ... and its orders: one of its own lists clears the search (it has none).
  await bar.getByRole('button', { name: 'Filters' }).click();
  await page.getByRole('dialog').locator('.sort-pick').first().click();
  await page.getByRole('dialog').getByRole('button', { name: /Popular now/ }).click();
  await expect.poll(() => sorts.at(-1)).toBe('popular');
  expect(pages).toContain('|0');
  // A title search ("/words"), as plain words; a search goes back to the newest first.
  await page.keyboard.press('Escape');
  const box = page.locator('.browse').getByRole('combobox', { name: 'Search' });
  await box.fill('/some words');
  await box.press('Enter');
  await expect.poll(() => pages).toContain('some words|0');
  expect(sorts.at(-1)).toBe('');
  // The site's own tags as suggestions (not only the library's).
  await box.fill('blu');
  await page.getByRole('option', { name: /blue/ }).click();
  await expect.poll(() => pages.at(-1)).toMatch(/blue.sky/);
  // The site: picked in the filter menu too.
  await bar.getByRole('button', { name: 'Filters' }).click();
  await page.getByRole('dialog').getByRole('button', { name: /^Site:/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'other-site' }).click();
  await expect.poll(() => siteOf.at(-1)).toBe('other-site');
});

test('comics: resuming from the tile menu keeps Details above the reader while the saved page loads', async ({ page }) => {
  test.skip(!isPhone(page), 'touch menus add a history entry');
  await page.goto('/');
  const id = await page.evaluate(async () => {
    const { comics } = await (await fetch('/api/comics?q=')).json();
    const { id } = comics.find((c: { title: string }) => c.title === 'Blue Sky Comic');
    await fetch(`/api/comics/${id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ read_page: 1 }) });
    return id;
  });
  await page.goto('/comics');
  const tile = page.getByRole('button', { name: 'Blue Sky Comic', exact: true });
  await expect(tile.getByRole('img', { name: 'Reading' })).toBeVisible();
  await tile.click({ button: 'right' });
  // A slow lookup used to let the menu start a Back that could land over the reader.
  await page.route(`**/api/comics/${id}`, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 250));
    await route.continue();
  }, { times: 1 });
  const pops = await page.evaluateHandle(() => {
    const paths: string[] = [];
    addEventListener('popstate', () => paths.push(location.pathname));
    return paths;
  });
  await page.getByRole('menuitem', { name: 'Details' }).click();
  const panel = page.getByRole('complementary', { name: 'Details' });
  await expect(panel.getByRole('button', { name: 'Continue at page 2' })).toBeVisible();
  await expect(page.getByText('2 of 12', { exact: true })).toBeVisible();
  expect(await pops.jsonValue()).toEqual([]);
  await page.goBack();
  await expect(panel).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`/comics/${id}$`));
  await page.goBack();
  await expect(page).toHaveURL(/\/comics$/);
  await page.goBack();
  await expect(page).toHaveURL('/');
});

test('comics: their own page, never in the library; the reader turns pages, remembers the place, two pages and right to left', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible(); // (the comics' 15 pages aren't in the library)
  // (from the first page: the test library is shared by the tests of a run)
  await page.evaluate(async () => {
    for (const c of (await (await fetch("/api/comics?q=")).json()).comics)
      await fetch(`/api/comics/${c.id}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ read_page: 0 }) });
  });
  await page.goto('/comics');
  await expect(page.getByText('2 comics')).toBeVisible();
  await page.getByRole('button', { name: 'Blue Sky Comic', exact: true }).click();
  await expect(page).toHaveURL(/\/comics\/\d+$/);
  const reader = page.getByRole('dialog', { name: 'Blue Sky Comic' });
  await expect(reader).toBeVisible();
  await expect(reader.getByText('1 of 12')).toBeVisible();
  // Its details from the reader (over it); Escape closes them, not the reader.
  await reader.getByRole('button', { name: 'Details' }).click();
  await expect(page.getByRole('complementary', { name: 'Details' }).getByRole('heading', { name: 'Blue Sky Comic' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('complementary', { name: 'Details' })).toHaveCount(0);
  await expect(reader).toBeVisible();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await expect(reader.getByText('3 of 12')).toBeVisible();
  await page.keyboard.press('ArrowLeft');
  await expect(reader.getByText('2 of 12')).toBeVisible();
  // Closed: it's first in the list, marked as being read (a book turning), its place kept.
  await page.keyboard.press('Escape');
  await expect(page).toHaveURL(/\/comics$/);
  await expect(page.locator('.comics .tile[data-i="0"]')).toHaveAccessibleName('Blue Sky Comic');
  await expect(page.locator('.comics .tile[data-i="0"]').getByRole('img', { name: 'Reading' })).toBeVisible();
  // A tap opens it where it stopped (being read); closed and opened again: still there.
  await page.getByRole('button', { name: 'Blue Sky Comic', exact: true }).click();
  await expect(reader.getByText('2 of 12')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page).toHaveURL(/\/comics$/);
  await page.getByRole('button', { name: 'Blue Sky Comic', exact: true }).click();
  await expect(reader.getByText('2 of 12')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page).toHaveURL(/\/comics$/);
  // Its details: Continue at page 2 opens it there too.
  await page.getByRole('button', { name: 'Blue Sky Comic', exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Details' }).click();
  await page.getByRole('complementary', { name: 'Details' }).getByRole('button', { name: 'Continue at page 2' }).click();
  await expect(reader.getByText('2 of 12')).toBeVisible();
  // The reading menu (its bars hide after a while: a tap in the middle brings them back).
  const settings = reader.getByRole('button', { name: 'Reading' });
  const choose = async (item: RegExp, choice: string) => {
    await expect(async () => {
      if (!(await settings.isVisible())) await page.mouse.click(page.viewportSize()!.width / 2, page.viewportSize()!.height / 2);
      await settings.click({ timeout: 1500 });
      await page.getByRole('menuitem', { name: item }).click({ timeout: 1500 });
    }).toPass();
    await page.getByRole('menuitemradio', { name: choice }).click();
  };
  // Two pages: the cover alone, then pairs.
  await page.keyboard.press('Home');
  await expect(reader.getByText('1 of 12')).toBeAttached();
  await choose(/^Layout/, 'Two pages');
  await page.keyboard.press('ArrowRight');
  await expect(reader.getByText('Pages 2–3 of 12')).toBeAttached();
  // Right to left (manga): the left arrow goes forward.
  await choose(/^Direction/, 'Right to left (manga)');
  await page.keyboard.press('ArrowLeft');
  await expect(reader.getByText('Pages 4–5 of 12')).toBeAttached();
  // Back to one page for the other tests (a device setting).
  await page.evaluate(() => localStorage.removeItem('vitrine.readerMode'));
});

test('comics: Mark as > Read / Unread in a comic\'s menu (more than one page)', async ({ page }) => {
  await page.goto('/comics');
  const tile = page.getByRole('button', { name: 'Short Story', exact: true });
  const markAs = async (state: string) => {
    await tile.click({ button: 'right' });
    await page.getByRole('menuitem', { name: /^Mark as/ }).click();
    await page.getByRole('menuitemradio', { name: state, exact: true }).click();
    await expect(page.getByRole('menu')).toHaveCount(0);
  };
  await markAs('Read');
  await expect(tile.getByRole('img', { name: 'Finished' })).toBeVisible();
  // The menu says so (its state on the right, ticked inside); back with the arrow.
  await tile.click({ button: 'right' });
  await expect(page.getByRole('menuitem', { name: /^Mark as/ })).toContainText('Read');
  await page.getByRole('menuitem', { name: /^Mark as/ }).click();
  await expect(page.getByRole('menuitemradio', { name: 'Read', exact: true })).toHaveAttribute('aria-checked', 'true');
  await page.getByRole('button', { name: 'Back' }).click();
  await expect(page.getByRole('menuitem', { name: 'Details' })).toBeVisible();
  await page.keyboard.press('Escape');
  await markAs('Unread');
  await expect(tile.getByRole('img', { name: 'Finished' })).toHaveCount(0);
});

test('comics: the reader handles like the viewer - i, L, a swipe up shows the details, a swipe down closes', async ({ page }, info) => {
  await page.goto('/comics');
  await page.evaluate(() => localStorage.removeItem('vitrine.readerMode'));
  await page.getByRole('button', { name: 'Short Story', exact: true }).click();
  const reader = page.getByRole('dialog', { name: 'Short Story' });
  await expect(reader).toBeVisible();
  const details = page.getByRole('complementary', { name: 'Details' });
  // The page fits the screen at its own shape (Safari once made it wider than a phone's screen: cut off).
  const vp0 = page.viewportSize()!;
  await expect.poll(async () => {
    const b = await reader.locator('.slide').nth(1).locator('.page').first().boundingBox();
    return !!b && b.x >= -1 && b.y >= -1 && b.x + b.width <= vp0.width + 1 && b.y + b.height <= vp0.height + 1;
  }).toBe(true);
  // i: its details (over it; i again hides them), the page keys still turn pages with them open.
  await page.keyboard.press('i');
  await expect(details).toBeVisible();
  await expect(reader.getByRole('button', { name: 'Details' })).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('i');
  await expect(details).toHaveCount(0);
  // L: the heart (on the reader's bar, as the viewer's), and back.
  const heart = reader.getByRole('button', { name: 'Favorite' });
  const was = await heart.getAttribute('aria-pressed');
  await page.keyboard.press('l');
  await expect(heart).not.toHaveAttribute('aria-pressed', was!);
  await page.keyboard.press('l');
  await expect(heart).toHaveAttribute('aria-pressed', was!);
  // The wheel turns as fast as it turns (as the viewer's): two quick clicks, two pages; back again.
  if (!info.project.name.startsWith('iphone')) {
    await page.mouse.move(page.viewportSize()!.width / 2, page.viewportSize()!.height / 2);
    await page.keyboard.press('Home');
    for (let i = 0; i < 2; i++) await page.mouse.wheel(0, 100);
    await expect(reader.getByText('3 of 3')).toBeVisible();
    for (let i = 0; i < 2; i++) await page.mouse.wheel(0, -100);
    await expect(reader.getByText('1 of 3')).toBeVisible();
  }
  // A drag: up shows the details, down (once they're gone) closes it.
  const vp = page.viewportSize()!;
  const drag = async (dy: number) => {
    await page.mouse.move(vp.width / 2 - 40, vp.height / 2);
    await page.mouse.down();
    await page.mouse.move(vp.width / 2 - 40, vp.height / 2 + dy, { steps: 8 });
    await page.mouse.up();
  };
  await drag(-120);
  await expect(details).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(details).toHaveCount(0);
  await drag(180);
  await expect(page).toHaveURL(/\/comics$/);
});

test('comics: its own default order (Settings > Library, Comics sort), the page opening in it', async ({ page }) => {
  // (settings are shared: put back at the end)
  const set = (v: string) => page.evaluate((v) => fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ comicsSort: v }) }), v);
  await page.goto('/');
  await set('title_asc');
  try {
    await page.goto('/comics');
    const titles = page.locator('.comics .tile .comic-title');
    await expect(titles.first()).toHaveText('Blue Sky Comic'); // (by title; newest added first, Short Story led)
    // Settings shows it, with the Comics page's own orders.
    await page.goto('/settings/library');
    const menu = page.getByRole('button', { name: 'Comics default sort' });
    await expect(menu).toContainText('Title');
    await menu.click();
    await expect(page.getByRole('menuitemradio', { name: 'Last read' })).toBeVisible(); // (a comics order the library hasn't)
  } finally {
    await set('imported');
  }
});

test('comics: the library\'s search, grid and selection - tags or title, filters, details, read state, favorites, delete with undo', async ({ page }) => {
  await page.goto('/comics');
  await page.evaluate(async () => {
    for (const id of (await (await fetch('/api/search?scope=comics&q=')).json()).ids) {
      await fetch('/api/comics/do/read', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: [id], read: false }) });
      await fetch('/api/comics/' + id, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tags: [] }) }); // (no tags of the user's: a run before added one)
    }
  });
  await page.reload();
  await expect(page.getByText('2 comics')).toBeVisible();
  const tile = (title: string) => page.getByRole('button', { name: title, exact: true });
  await expect(tile('Short Story')).toBeVisible();
  await expect(tile('Blue Sky Comic')).toBeVisible();
  // A word that isn't a tag searches the titles; a chip like the library's.
  const search = page.getByRole('combobox', { name: 'Search' });
  await search.fill('short');
  await search.press('Enter');
  await expect(page.getByText('1 comic', { exact: true })).toBeVisible();
  await expect(tile('Blue Sky Comic')).toHaveCount(0);
  await page.getByRole('button', { name: /^Remove .*short/ }).click();
  await expect(page.getByText('2 comics')).toBeVisible();
  await expect(tile('Blue Sky Comic')).toBeVisible();
  // "/" searches the titles only, spaces and all (Enter ends it): one chip, in quotes.
  await search.pressSequentially('/sky comic');
  await expect(search).toHaveValue('/sky comic'); // (a space didn't make a chip)
  await search.press('Enter');
  await expect(page.getByText('1 comic', { exact: true })).toBeVisible();
  await expect(tile('Short Story')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Remove .*sky comic/ })).toBeVisible();
  await expect(page.getByText('“sky comic”')).toBeVisible();
  await page.getByRole('button', { name: /^Remove .*sky comic/ }).click();
  await expect(page.getByText('2 comics')).toBeVisible();
  // Details (the menu: right-click, or long-press on a phone): a tag of the user's, then a search by it.
  await tile('Short Story').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Details' }).click();
  // (the same details panel as a library file's: the Tags section's pencil, then a tag's menu)
  const details = page.getByRole('complementary', { name: 'Details' });
  await expect(details.getByRole('heading', { name: 'Short Story' })).toBeVisible();
  await details.getByRole('button', { name: 'Edit tags' }).click();
  const addTag = details.getByRole('combobox', { name: 'Add tags' });
  await addTag.pressSequentially('some_artist');
  await addTag.press('Enter');
  await details.getByRole('button', { name: 'Save tags' }).click();
  await expect(page.getByText(/^Saved the tags of comic #\d+ \(added 1\)$/)).toBeVisible();
  await details.getByRole('button', { name: 'some_artist', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: /^Remove from this comic/ })).toBeVisible();
  await page.getByRole('menuitem', { name: /^New search/ }).click(); // a tag searches the comics
  await expect(page.getByText('1 comic', { exact: true })).toBeVisible();
  await expect(tile('Short Story')).toBeVisible();
  await page.getByRole('button', { name: /^Remove .*some.artist/ }).click();
  // The search suggests the comics' tags.
  await search.pressSequentially('some_a');
  await expect(page.getByRole('option', { name: /some_artist/ })).toBeVisible();
  await search.fill('');
  await search.press('Escape');
  // Filters: the comics' own (read state, pages).
  await page.getByRole('button', { name: 'Filters', exact: true }).click();
  await page.getByRole('button', { name: /^Number of pages/ }).click();
  await page.getByRole('spinbutton', { name: 'Value' }).fill('5');
  await page.getByRole('button', { name: 'Add filter' }).click();
  await expect(page.getByText('1 comic', { exact: true })).toBeVisible();
  await expect(tile('Blue Sky Comic')).toBeVisible();
  await page.getByRole('button', { name: /^Remove .*pages/ }).click();
  await expect(page.getByText('2 comics')).toBeVisible();
  // Selection: mark as read, a favorite; the filters find them.
  await tile('Short Story').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Select' }).click();
  await expect(page.getByText('1 selected')).toBeVisible();
  await page.getByRole('button', { name: 'Mark as read' }).click();
  await expect(page.getByRole('status').filter({ hasText: /^Marked comic #\d+ as read$/ })).toBeAttached(); // (to the bell)
  await page.getByRole('button', { name: 'Add selected to favorites' }).click();
  await page.getByRole('button', { name: 'Clear selection' }).click();
  await page.getByRole('button', { name: 'Filters', exact: true }).click();
  await page.getByRole('button', { name: /^Read$/ }).click();
  await expect(page.getByText('1 comic', { exact: true })).toBeVisible();
  await expect(tile('Short Story')).toBeVisible();
  await expect(tile('Short Story').getByRole('img', { name: 'Finished' })).toBeVisible(); // (a book with a check)
  await page.getByRole('button', { name: /^Remove .*read/ }).click();
  await page.goto('/comics/favorites'); // (the Favorites page, like the library's)
  await expect(page.getByText('1 comic', { exact: true })).toBeVisible();
  await expect(tile('Short Story')).toBeVisible();
  // Delete, then undo.
  await page.goto('/comics');
  await expect(page.getByText('2 comics')).toBeVisible();
  await tile('Short Story').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await confirmIn(page, 'Delete');
  await expect(page.getByText('1 comic', { exact: true })).toBeVisible();
  await page.locator('.toasts').getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByText('2 comics')).toBeVisible();
  // (back as it was for the other tests)
  await page.evaluate(async () => {
    const ids = (await (await fetch('/api/search?scope=comics&q=')).json()).ids;
    const post = (path: string, body: object) => fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    await post('/api/comics/do/read', { ids, read: false });
    await post('/api/comics/do/favorite', { ids, on: false });
  });
});

test('comics: a swipe turns the page, a double tap zooms; scrolling down reads like a webtoon and reaches the end', async ({ page }, info) => {
  await page.goto('/comics');
  await page.evaluate(async () => {
    for (const c of (await (await fetch('/api/comics?q=')).json()).comics)
      await fetch(`/api/comics/${c.id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ read_page: 0 }) });
  });
  await page.reload();
  await page.getByRole('button', { name: 'Short Story', exact: true }).click();
  const reader = page.getByRole('dialog', { name: 'Short Story' });
  await expect(reader.getByText('1 of 3')).toBeAttached();
  const { width: w, height: h } = page.viewportSize()!;
  // A swipe to the left: the next page.
  await page.mouse.move(w * 0.7, h / 2);
  await page.mouse.down();
  await page.mouse.move(w * 0.45, h / 2, { steps: 6 });
  await page.mouse.move(w * 0.2, h / 2, { steps: 6 });
  await page.mouse.up();
  await expect(reader.getByText('2 of 3')).toBeAttached();
  // A double tap (a mouse: a click in the middle) zooms to the page's own pixels - the zoom level says 100 % - and back.
  const zoomTap = () => (info.project.name.startsWith('iphone') ? page.mouse.dblclick(w / 2, h / 2) : page.mouse.click(w / 2, h / 2));
  const pct = reader.locator('.pct');
  await expect(pct).not.toHaveText('100 %');
  await zoomTap();
  await expect(reader.locator('.slide .spread[style*="scale"]')).toHaveCount(1);
  await expect(pct).toHaveText('100 %');
  await expect(reader.getByRole('status', { name: 'Loading the picture' })).toHaveCount(0); // (its full-size picture came)
  await zoomTap();
  await expect(reader.locator('.slide .spread[style*="scale"]')).toHaveCount(0);
  // Past the last page: the end page, a page of its own - a swipe back from it shows the last page, one on, the end again.
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  const end = reader.locator('.end-page');
  await expect(end).toContainText('End of Short Story');
  const swipe = async (from: number, to: number) => {
    await page.mouse.move(w * from, h / 2);
    await page.mouse.down();
    await page.mouse.move(w * ((from + to) / 2), h / 2, { steps: 6 });
    await page.mouse.move(w * to, h / 2, { steps: 6 });
    await page.mouse.up();
  };
  await swipe(0.2, 0.8);
  await expect(reader.getByText('3 of 3')).toBeAttached();
  await expect(end).not.toBeInViewport(); // (the page beside it now)
  await expect(reader.locator('.track.animating')).toHaveCount(0); // (a turn under way takes no swipe)
  await swipe(0.8, 0.2);
  await expect(end).toBeInViewport();
  await expect(end.getByRole('button', { name: /^Up next/ })).toHaveCount(0); // (not in a collection)
  await reader.getByRole('button', { name: 'Read again' }).click();
  await expect(reader.getByText('1 of 3')).toBeAttached();
  // Scroll down: the pages one under another; the counter follows.
  await page.evaluate(() => localStorage.setItem('vitrine.readerMode', '"scroll"'));
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Short Story', exact: true }).click();
  await expect(reader.locator('.strip')).toHaveCount(3);
  await reader.locator('.scroller').evaluate((el) => el.scrollTo(0, el.scrollHeight));
  await expect(reader.getByText('3 of 3')).toBeAttached();
  await expect(reader.locator('.strip-end')).toContainText('End of Short Story');
  await page.evaluate(() => localStorage.removeItem('vitrine.readerMode'));
});

test('the top bar covers no screen: each screen starts below it', async ({ page }) => {
  for (const p of ['/duplicates', '/comics', '/downloads', '/tags', '/tags/all', '/settings', '/settings/library', '/rankings']) {
    await page.goto(p);
    const title = page.locator('main :is(h1, button.back, .card-head h2, .comics header):visible').first(); // (a phone's section page: its back link; Comics: its search bar)
    await expect(title).toBeVisible();
    const bar = (await page.locator('header.topbar').boundingBox())!;
    const top = (await title.boundingBox())!.y;
    expect(top, `${p}: the title starts under the top bar`).toBeGreaterThanOrEqual(bar.y + bar.height);
  }
});

test('comics: a title of your own (the site title kept) and a cropped cover', async ({ page }) => {
  await page.goto('/comics');
  await expect(page.getByText('2 comics')).toBeVisible();
  const tile = (title: string) => page.getByRole('button', { name: title, exact: true });
  // Details open with its reader, over it (as a file's with the viewer).
  await tile('Short Story').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Details' }).click();
  await expect(page.getByRole('dialog', { name: 'Short Story' })).toBeAttached();
  const details = page.getByRole('complementary', { name: 'Details' });
  // Rename (a pop-up): the site's title stays (and is still searched); Original title brings it back.
  await details.getByRole('button', { name: 'Rename' }).click();
  const rename = page.getByRole('dialog', { name: 'Rename' });
  await expect(rename.getByRole('button', { name: 'Original title' })).toHaveCount(0); // (the site's is the title now)
  await rename.getByRole('textbox', { name: 'Title' }).fill('A Tidier Title');
  await rename.getByRole('button', { name: 'Save' }).click();
  await expect(details.getByRole('heading', { name: 'A Tidier Title' })).toBeVisible();
  await page.keyboard.press('Escape'); // the details
  await page.keyboard.press('Escape'); // the reader
  await expect(tile('A Tidier Title')).toBeVisible();
  // Crop cover (the tile's menu): the frame's corner dragged in; the tile takes the crop's shape.
  const before = (await tile('A Tidier Title').boundingBox())!;
  await tile('A Tidier Title').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Crop cover' }).click();
  const dialog = page.getByRole('dialog', { name: 'Crop the cover' });
  await expect(dialog.locator('img')).toHaveJSProperty('complete', true);
  const grip = dialog.locator('.grip.se');
  await grip.hover(); // (waits until it's still: the dialog has opened)
  await page.waitForTimeout(400);
  const g = (await grip.boundingBox())!;
  await page.mouse.move(g.x + g.width / 2, g.y + g.height / 2);
  await page.mouse.down();
  await page.mouse.move(g.x + g.width / 2, g.y - 120, { steps: 6 });
  await page.mouse.up();
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toHaveCount(0);
  const ratio = async () => {
    const b = (await tile('A Tidier Title').boundingBox())!;
    return b.height / b.width;
  };
  await expect.poll(ratio).toBeLessThan(before.height / before.width - 0.1);
  // Back as it was: the whole cover, the site's title.
  await tile('A Tidier Title').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Crop cover' }).click();
  await dialog.getByRole('button', { name: 'All of it' }).click();
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect.poll(ratio).toBeGreaterThan(before.height / before.width - 0.02);
  await tile('A Tidier Title').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Details' }).click();
  await details.getByRole('button', { name: 'Rename' }).click();
  await rename.getByRole('button', { name: 'Original title' }).click();
  await expect(details.getByRole('heading', { name: 'Short Story' })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await expect(tile('Short Story')).toBeVisible();
});


// A timeout can interrupt the test's finally block. Restore the shared server in
// teardown, even if the setup page itself stopped responding.
test.afterEach(async ({ page }, info) => {
  const setup = info.title.startsWith('first steps');
  if (!info.title.startsWith('sections:') && !setup) return;
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  const data = { mediaOff: false, comicsOff: false, welcome: setup ? 'finished' : undefined };
  expect((await page.request.post('/api/settings', { data })).ok()).toBe(true);
});

// (a collections test that failed halfway leaves none behind: the next tests on that server expect the comics on their own)
test.afterEach(async ({ page }, info) => {
  if (!info.title.startsWith('comics: collections')) return;
  await page.evaluate(async () => {
    for (const k of (await (await fetch('/api/comics/collections')).json()).collections ?? [])
      await fetch('/api/comics/collections/' + k.id + '/remove', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  });
});

test('comics: collections - a collection\'s hover card keeps its mosaic (no single cover over it)', async ({ page }) => {
  test.skip(isPhone(page), 'mouse only');
  await page.goto('/comics');
  await page.evaluate(async () => {
    const r = await (await fetch('/api/search?scope=comics&q=')).json();
    await fetch('/api/comics/collections', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Some Series', ids: r.ids }) });
  });
  await page.reload();
  const tile = page.getByRole('button', { name: 'Some Series', exact: true });
  await expect(tile.locator('.mosaic img')).toHaveCount(2);
  const b = (await tile.boundingBox())!;
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
  await expect(page.locator('.tile.zoomed')).toHaveCount(1);
  await page.waitForTimeout(600); // (grown: a file's card would load its bigger picture now)
  await expect(page.locator('.tile.zoomed .mosaic img')).toHaveCount(2);
  await expect(page.locator('.tile.zoomed .zoom-media')).toHaveCount(0);
});

test('comics: collections - several selected comics into a new one (the selection bar), then out of it on its page', async ({ page }) => {
  await page.goto('/comics');
  const tile = (title: string) => page.getByRole('button', { name: title, exact: true });
  await tile('Short Story').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Select' }).click();
  await tile('Blue Sky Comic').click();
  await page.getByRole('button', { name: 'Add to collection' }).click();
  await page.getByRole('menuitem', { name: 'New collection…' }).click();
  const ask = page.getByRole('dialog', { name: 'New collection' });
  await ask.getByRole('textbox', { name: 'Name' }).fill('Some Series');
  await ask.getByRole('button', { name: 'Create' }).click();
  await expect(tile('Some Series')).toContainText('2 comics');
  await expect(page.getByRole('button', { name: 'Add to collection' })).toHaveCount(0); // (the selection is done)
  // On its page: both selected, out of it - it's gone, they're on their own again.
  await tile('Some Series').click();
  await tile('Short Story').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Select' }).click();
  await page.getByRole('button', { name: 'Select all' }).click();
  await page.getByRole('button', { name: 'Remove from collection' }).click();
  await expect(page).toHaveURL(/\/comics$/);
  await expect(tile('Short Story')).toBeVisible();
  await expect(tile('Blue Sky Comic')).toBeVisible();
});

test('comics: collections - made from a tile\'s menu, one stacked tile, its own page, renamed, taken apart', async ({ page }) => {
  await page.goto('/comics');
  await expect(page.getByText('2 comics')).toBeVisible();
  const tile = (title: string) => page.getByRole('button', { name: title, exact: true });
  const addTo = async (title: string, choice: string) => {
    await tile(title).click({ button: 'right' });
    await page.getByRole('menuitem', { name: /^Add to collection/ }).click();
    await page.getByRole('menuitemradio', { name: choice }).click();
  };
  // A new one (its name asked), then the other comic added to it: one tile, stacked, "2 comics".
  await addTo('Short Story', 'New collection…');
  const ask = page.getByRole('dialog', { name: 'New collection' });
  await ask.getByRole('textbox', { name: 'Name' }).fill('Some Series');
  await ask.getByRole('button', { name: 'Create' }).click();
  await expect(tile('Some Series')).toBeVisible();
  await expect(tile('Short Story')).toHaveCount(0);
  await addTo('Blue Sky Comic', 'Some Series');
  await expect(tile('Blue Sky Comic')).toHaveCount(0);
  await expect(tile('Some Series')).toContainText('2 comics');
  // The count in the top bar: the comics, each of a collection's counted (not the tiles: "1 comic").
  await expect(page.locator('span.count[aria-live="polite"]')).toHaveText('2 comics');
  // Its page: both comics by title, Back to all comics.
  await tile('Some Series').click();
  await expect(page).toHaveURL(/\/comics\/collection\/\d+/);
  await expect(page.getByRole('heading', { name: 'Some Series' })).toBeVisible();
  await expect(tile('Blue Sky Comic')).toBeVisible();
  await expect(tile('Short Story')).toBeVisible();
  // At the end of one, Up next: the collection's next comic (A to Z) in the reader's place; Back closes it.
  await tile('Blue Sky Comic').click();
  const reader = page.getByRole('dialog', { name: 'Blue Sky Comic' });
  await expect(reader.getByText(/of 12/)).toBeAttached();
  for (let i = 0; i < 12; i++) await page.keyboard.press('ArrowRight');
  const upNext = reader.locator('.end-page').getByRole('button', { name: /^Up next\s*Short Story/ });
  await expect(upNext).toBeVisible();
  await upNext.click();
  await expect(page.getByRole('dialog', { name: 'Short Story' })).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'Short Story' }).getByText(/of 3/)).toBeAttached();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page).toHaveURL(/\/comics\/collection\/\d+/);
  // One taken out: back on its own outside.
  await tile('Short Story').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Remove from collection' }).click();
  await expect(tile('Short Story')).toHaveCount(0);
  await page.getByRole('button', { name: 'Back to all comics' }).click();
  await expect(page).toHaveURL(/\/comics$/);
  await expect(tile('Short Story')).toBeVisible();
  await expect(tile('Some Series')).toContainText('1 comic');
  // Renamed from the tile's menu; taken apart: its comic stays.
  await tile('Some Series').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Rename collection' }).click();
  const rename = page.getByRole('dialog', { name: 'Rename collection' });
  await rename.getByRole('textbox', { name: 'Name' }).fill('Other Series');
  await rename.getByRole('button', { name: 'Save' }).click();
  await expect(tile('Other Series')).toBeVisible();
  await tile('Other Series').click({ button: 'right' });
  await page.getByRole('menuitem', { name: /^Take apart/ }).click();
  await expect(tile('Other Series')).toHaveCount(0);
  await expect(tile('Blue Sky Comic')).toBeVisible();
  await expect(tile('Short Story')).toBeVisible();
});

test('comics: collections - deleted with its comics from the tile\'s menu (asked first), Undo brings them back', async ({ page }) => {
  await page.goto('/comics');
  await expect(page.getByText('2 comics')).toBeVisible();
  const tile = (title: string) => page.getByRole('button', { name: title, exact: true });
  for (const [title, choice] of [['Short Story', 'New collection…'], ['Blue Sky Comic', 'Doomed Series']]) {
    await tile(title).click({ button: 'right' });
    await page.getByRole('menuitem', { name: /^Add to collection/ }).click();
    await page.getByRole('menuitemradio', { name: choice }).click();
    if (choice.endsWith('…')) {
      const ask = page.getByRole('dialog', { name: 'New collection' });
      await ask.getByRole('textbox', { name: 'Name' }).fill('Doomed Series');
      await ask.getByRole('button', { name: 'Create' }).click();
    }
  }
  await expect(tile('Doomed Series')).toContainText('2 comics');
  await tile('Doomed Series').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Delete collection' }).click();
  const dlg = page.getByRole('alertdialog');
  await expect(dlg).toContainText('Delete "Doomed Series" and its comics?');
  await expect(dlg).toContainText('Its 2 comics go to the trash');
  await dlg.getByRole('button', { name: 'Delete' }).click();
  await expect(tile('Doomed Series')).toHaveCount(0);
  await expect(tile('Blue Sky Comic')).toHaveCount(0);
  await expect(tile('Short Story')).toHaveCount(0);
  // Undo: the comics, and their collection, back.
  await page.locator('.toast', { hasText: 'Deleted "Doomed Series" and its comics' }).getByRole('button', { name: 'Undo' }).click();
  await expect(tile('Doomed Series')).toContainText('2 comics');
});

test('comics: collections - its own order (Reorder: drag or arrow keys, A to Z), its page follows; its tile can\'t be selected; the bar\'s buttons say what they do', async ({ page }) => {
  await page.goto('/comics');
  await expect(page.getByText('2 comics')).toBeVisible();
  const tile = (title: string) => page.getByRole('button', { name: title, exact: true });
  for (const [title, choice] of [['Short Story', 'New collection…'], ['Blue Sky Comic', 'Some Series']]) {
    await tile(title).click({ button: 'right' });
    await page.getByRole('menuitem', { name: /^Add to collection/ }).click();
    await page.getByRole('menuitemradio', { name: choice }).click();
    if (choice.endsWith('…')) {
      const ask = page.getByRole('dialog', { name: 'New collection' });
      await ask.getByRole('textbox', { name: 'Name' }).fill('Some Series');
      await ask.getByRole('button', { name: 'Create' }).click();
    }
  }
  await expect(tile('Some Series')).toContainText('2 comics');
  // Reorder from the tile's menu: A to Z at first; the arrow keys move one; Save.
  await tile('Some Series').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Reorder' }).click();
  const dlg = page.getByRole('dialog', { name: 'Order of "Some Series"' });
  await expect(dlg.locator('li .title')).toHaveText(['Blue Sky Comic', 'Short Story']);
  await dlg.getByRole('button', { name: /^Move Blue Sky Comic/ }).press('ArrowDown');
  await expect(dlg.locator('li .title')).toHaveText(['Short Story', 'Blue Sky Comic']);
  await dlg.getByRole('button', { name: 'Save' }).click();
  await expect(dlg).toHaveCount(0);
  // Its page follows.
  await tile('Some Series').click();
  await expect(page).toHaveURL(/\/comics\/collection\/\d+/);
  await expect(page.locator('.comics .tile')).toHaveCount(2);
  await expect(page.locator('.comics .tile').first()).toHaveAccessibleName('Short Story');
  // A to Z puts it back (from its page's menu).
  await page.getByRole('button', { name: 'More for the collection Some Series' }).click();
  await page.getByRole('menuitem', { name: 'Reorder' }).click();
  await dlg.getByRole('button', { name: 'A to Z' }).click();
  await expect(dlg.locator('li .title')).toHaveText(['Blue Sky Comic', 'Short Story']);
  await dlg.getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('.comics .tile').first()).toHaveAccessibleName('Blue Sky Comic');
  await page.getByRole('button', { name: 'Back to all comics' }).click();
  // Its tile can't be selected (a collection never goes into another).
  if (!isPhone(page)) {
    await tile('Some Series').click({ modifiers: ['ControlOrMeta'] });
    await expect(page.getByRole('toolbar', { name: 'Selected comics' })).toHaveCount(0);
  }
  await page.goto('/');
  // With room, the selection bar's buttons have their words; else just icons - the first never under the soft edge.
  const first = page.locator('.grid-scroller .tile').first();
  if (isPhone(page)) {
    await first.click({ button: 'right' }).catch(() => {});
    const sel = page.getByRole('menuitem', { name: 'Select' });
    if (await sel.isVisible()) await sel.click();
  } else await first.click({ modifiers: ['ControlOrMeta'] });
  const bar = page.getByRole('toolbar', { name: 'Selected files' });
  await expect(bar).toBeVisible();
  await expect(bar.locator('.actions')).not.toHaveClass(/fade-l/);
  await expect(bar.getByRole('button', { name: 'Select all' })).toContainText('Select all'); // (phones too)
  if (!isPhone(page)) await expect(bar.getByRole('button', { name: 'Select all' })).toContainText('Select all');
});

test('new download on a phone with the keyboard up: the tag suggestions are part of the sheet, right above the box (floating over the page, they hung far above it on an iPhone)', async ({ page }) => {
  test.skip(!isPhone(page), 'phones');
  await page.route('**/api/autocomplete?*', (r) => r.fulfill({ json: { suggestions: [{ tag: 'blue_sky', count: 3 }, { tag: 'blue_hair', count: 2 }, { tag: 'blueberry', count: 1 }], took_ms: 0 } }));
  await page.goto('/');
  await openNewDownload(page);
  const dlg = newDl(page);
  await dlg.getByRole('button', { name: 'safebooru.org' }).click();
  const box = dlg.getByRole('combobox', { name: 'Search on the site' });
  // (a short screen: the room the keyboard leaves - little below the box, more above it)
  await page.setViewportSize({ width: 393, height: 380 });
  await box.fill('blue');
  const list = dlg.locator('.wrap.above .list'); // (part of the sheet: nothing floats)
  await expect(list).toBeVisible();
  const gap = () =>
    page.evaluate(() => {
      const l = document.querySelector('.wrap.above .list')!.getBoundingClientRect();
      const b = (document.activeElement as HTMLElement).getBoundingClientRect();
      return b.top - l.bottom;
    });
  await expect.poll(async () => { const g = await gap(); return g >= 0 && g <= 16; }).toBe(true); // (4px above its frame; it was a keyboard's height)
  // The keyboard rising (the sheet moves up by --kb, as on an iPhone): the list stays on the box.
  await safariKeyboard(page, 120);
  await expect.poll(async () => { const g = await gap(); return g >= 0 && g <= 16; }).toBe(true); // (once the sheet has settled)
});

test('browse: several galleries selected (Select, or Ctrl-click) and downloaded at once - those the library has can\'t be picked', async ({ page }) => {
  const gallery = (id: number, extra: Record<string, unknown> = {}) => ({
    id, token: 'abcdef0123', url: `https://gallery.test/g/${id}/abcdef0123/`, title: `Some Comic ${id}`, category: 'Manga', pages: 24, posted: 1700000000000,
    cover: '', rating: 4, uploader: 'someone', tags: [], ...extra,
  });
  await page.route('**/api/browse/sites', (r) => r.fulfill({ json: { sites: ['gallery-site'], sorts: { 'gallery-site': [] } } }));
  await page.route('**/api/browse?*', (r) => r.fulfill({ json: { galleries: [gallery(30, { comic: 7 }), gallery(29), gallery(28), gallery(27)], total: 4, next: 0 } }));
  await page.route('**/api/browse/image?*', (r) => r.fulfill({ status: 404 }));
  const added: { query: string; label: string; site: string }[] = [];
  await page.route('**/api/downloads', async (r) => {
    if (r.request().method() !== 'POST') return r.continue();
    added.push(r.request().postDataJSON());
    return r.fulfill({ json: { id: 900 + added.length } });
  });
  await page.goto('/browse');
  const cards = page.locator('.browse .tile');
  await expect(cards).toHaveCount(4);
  // As on the other pages: Select in a tile's menu (long-press, right-click); then taps select instead of opening; the bar counts them.
  if (isPhone(page)) await touchGrid(page, [{ type: 'down', tile: 1, wait: 600 }, { type: 'up', tile: 1 }]);
  else await cards.nth(1).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Select' }).click();
  await cards.nth(0).click({ force: true }); // (in the library already: dimmed, not picked)
  await expect(cards.nth(0)).toHaveAttribute('aria-disabled', 'true');
  await cards.nth(2).click();
  await expect(page.getByRole('complementary', { name: 'Details' })).toHaveCount(0);
  const bar = page.getByRole('toolbar', { name: /selected/i });
  await expect(bar).toContainText('2');
  // Select all: every gallery but the one the library has.
  await bar.getByRole('button', { name: /select all/i }).click();
  await expect(bar).toContainText('3');
  await cards.nth(3).click();
  await expect(bar).toContainText('2');
  await bar.getByRole('button', { name: 'Download' }).click();
  await expect.poll(() => added.map((a) => a.query)).toEqual(['https://gallery.test/g/29/abcdef0123/', 'https://gallery.test/g/28/abcdef0123/']);
  expect(added[0]).toMatchObject({ site: 'gallery-site', label: 'Some Comic 29' });
  await expect(page.getByText('Downloading 2 galleries from')).toBeVisible();
  await expect(bar).toHaveCount(0);
  await expect(cards.nth(1).getByRole('img', { name: 'Downloading' })).toBeVisible();
  // A tap opens again.
  await cards.nth(3).click();
  await expect(page.getByRole('complementary', { name: 'Details' })).toBeVisible();
  if (!isPhone(page)) {
    await page.keyboard.press('Escape');
    // With a mouse: Ctrl-click selects without Select.
    await cards.nth(3).click({ modifiers: ['ControlOrMeta'] });
    await expect(bar).toContainText('1');
  }
});

test('tag suggestions keep to the sites picked: system:site= in the search, the chosen site in New download', async ({ page }) => {
  const asked: URL[] = [];
  await page.route('**/api/autocomplete?*', (route) => {
    asked.push(new URL(route.request().url()));
    return route.fulfill({ json: { suggestions: [{ tag: 'blue_sky', count: 3 }], took_ms: 0 } });
  });
  const last = () => asked[asked.length - 1];
  // No site picked: every site's tags.
  await page.goto('/');
  const box = page.locator('.field input');
  await box.fill('blu');
  await expect.poll(() => asked.length).toBeGreaterThan(0);
  expect(last().searchParams.get('sites')).toBeNull();
  // A site picked in the search: only its files' tags.
  await page.goto('/?q=system:site%3Dsafebooru');
  const n = asked.length;
  await box.fill('blu');
  await expect.poll(() => asked.length).toBeGreaterThan(n);
  expect(last().searchParams.get('sites')).toBe('safebooru');
  // New download: the chosen site's.
  await page.goto('/downloads');
  const m = asked.length;
  await page.getByRole('combobox', { name: 'Search on the site' }).fill('blu');
  await expect.poll(() => asked.length).toBeGreaterThan(m);
  expect(last().searchParams.get('sites')).toBeTruthy();
});

test('phone sheets drag down to close from anywhere on them - a menu item where it starts isn\'t chosen; the details panel from its body', async ({ page }) => {
  test.skip(!isPhone(page), 'phone sheets');
  // A menu sheet (the new download's site picker), dragged down from one of its items.
  await page.goto('/downloads');
  const site = page.getByRole('button', { name: 'Site', exact: true });
  await expect(site).toContainText('.'); // (the sites are in)
  const before = await site.textContent();
  await site.click();
  const item = page.getByRole('menuitemradio', { name: 'test-down.invalid' });
  await expect(item).toBeVisible();
  await page.waitForTimeout(300); // (in place)
  const ib = (await item.boundingBox())!;
  await page.mouse.move(ib.x + ib.width / 2, ib.y + ib.height / 2);
  await page.mouse.down();
  await page.mouse.move(ib.x + ib.width / 2, ib.y + ib.height / 2 + 60, { steps: 6 });
  await page.mouse.move(ib.x + ib.width / 2, ib.y + ib.height / 2 + 200, { steps: 6 });
  await page.mouse.up();
  await expect(page.getByRole('menu')).toHaveCount(0);
  expect(await site.textContent()).toBe(before); // (not chosen)
  // A short drag springs back; a tap still chooses.
  await site.click();
  await expect(item).toBeVisible();
  await page.waitForTimeout(300);
  const ib2 = (await item.boundingBox())!;
  await page.mouse.move(ib2.x + ib2.width / 2, ib2.y + ib2.height / 2);
  await page.mouse.down();
  // Cross the drag threshold first, then pull the sheet 30 px. Hold still
  // past the 100 ms flick window: a fast release past 20 px should dismiss.
  await page.mouse.move(ib2.x + ib2.width / 2, ib2.y + ib2.height / 2 + 12);
  await page.mouse.move(ib2.x + ib2.width / 2, ib2.y + ib2.height / 2 + 42, { steps: 4 });
  const displacement = () => item.evaluate((el, y) => Math.abs(el.getBoundingClientRect().top - y), ib2.y);
  await expect.poll(displacement).toBeGreaterThan(20);
  await page.waitForTimeout(150);
  await page.mouse.up();
  await expect.poll(displacement).toBeLessThan(2);
  await expect(page.getByRole('menu')).toBeVisible();
  await item.click();
  await expect(site).toContainText('test-down.invalid');

  // The viewer's details panel, dragged down from its body.
  await page.goto('/');
  await page.locator('.tile').first().click();
  await page.getByRole('button', { name: 'Details', exact: true }).click();
  const panel = page.locator('.viewer aside.panel');
  await expect(panel).toBeVisible();
  await page.waitForTimeout(400);
  const pb = (await panel.boundingBox())!;
  const x = pb.x + pb.width / 2;
  const y = pb.y + pb.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + 60, { steps: 6 });
  await page.mouse.move(x, y + 220, { steps: 6 });
  await page.mouse.up();
  await expect(panel).toHaveCount(0);
});

test('privacy: text fields keep the keyboard from suggesting or learning', async ({ page }) => {
  test.skip(!isPhone(page), 'phones');
  // A text field (the library's search): no suggestions, autocorrect, capitals or spellcheck.
  await page.goto('/');
  const search = page.getByRole('combobox', { name: 'Search' });
  for (const [attr, value] of [['autocorrect', 'off'], ['autocapitalize', 'off'], ['spellcheck', 'false'], ['autocomplete', 'off']])
    await expect(search).toHaveAttribute(attr, value);
});

test('the bell is one for every device: read and cleared on one, the other follows at once; a cleared notice stays gone', async ({ page, browser }, info) => {
  test.skip(info.project.name !== 'desktop-chromium', 'one run is enough: the bell is the server\'s');
  await page.goto('/');
  await clearBell(page);
  // Another device (its own browser, the same account).
  const other = await browser.newContext({ baseURL: `http://127.0.0.1:${8100 + info.parallelIndex}` });
  const page2 = await other.newPage();
  await login(page2);
  await page2.goto('/');
  // Something done on this one that goes to the bell (a saved search deleted, say): both bells have it.
  await page.evaluate(() =>
    fetch('/api/notices', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'Deleted "some search"', tone: 'removed', category: 'savedSearches' }) }),
  );
  const unread = (p: Page) => p.getByRole('button', { name: /^Notifications, 1 unread$/ });
  await expect(unread(page)).toBeVisible();
  await expect(unread(page2)).toBeVisible();
  // Read here: read there too.
  await unread(page).click();
  await expect(page.getByRole('dialog', { name: 'Notifications' }).locator('li', { hasText: 'some search' })).toBeVisible();
  await expect(page2.getByRole('button', { name: 'Notifications', exact: true })).toBeVisible();
  // Cleared here: gone there, and it stays gone (reloads catch up from the server).
  await page.getByRole('dialog', { name: 'Notifications' }).getByRole('button', { name: 'Clear' }).click();
  await page2.getByRole('button', { name: 'Notifications', exact: true }).click();
  await expect(page2.getByRole('dialog', { name: 'Notifications' }).getByRole('img', { name: 'No notifications' })).toBeVisible();
  for (let i = 0; i < 2; i++) {
    await page.reload();
    await expect(page.getByRole('button', { name: 'Notifications', exact: true })).toBeVisible();
    await page.waitForTimeout(400);
    await expect(page.getByRole('button', { name: /unread/ })).toHaveCount(0);
  }
  await other.close();

});

test('trash: its own page in the menu - its files, Restore and Delete forever (asked first), Empty trash after typing a word', async ({ page }, info) => {
  test.skip(isPhone(page), 'right-click and Ctrl+click: a mouse');
  // (the test library is shared: the trash's answers are made up here - nothing is deleted)
  const ids = (await page.request.get('/api/search?q=system:type%3Dimage&limit=2').then((r) => r.json())).ids as number[];
  const calls: { path: string; body: unknown }[] = [];
  await page.route('**/api/trash', (r) => r.fulfill({ json: { files: 2, bytes: 3_500_000, days: 0 } }));
  await page.route('**/api/search?*', async (r) => {
    if (!r.request().url().includes('scope=trash')) return r.continue();
    await r.fulfill({ json: { result: 'trash-test', total: 2, matched: 2, ids, unknown: [], seed: 0, took_ms: 1, query: '', now: Date.now() } });
  });
  for (const p of ['undelete', 'trash/purge', 'trash/empty']) {
    await page.route(`**/api/${p}`, async (r) => {
      calls.push({ path: p, body: r.request().postDataJSON() });
      await r.fulfill({ json: { restored: 1, purged: 1 } });
    });
  }
  await page.goto('/');
  await page.getByRole('button', { name: 'Menu' }).click();
  await unfold(page, 'library');
  await page.locator('#nav-drawer').getByRole('button', { name: 'Trash' }).click();
  await expect(page).toHaveURL(/\/trash$/);
  await expect(page.getByRole('combobox', { name: 'Search' })).toHaveAttribute('placeholder', 'Trash tag search');
  await expect(page.locator('.trash-facts')).toHaveText('2 files · 3.3 MB · kept until you empty it');
  await expect(page.locator('.tile')).toHaveCount(2);
  // A tile's menu: Restore (no favorite), Delete forever.
  await page.locator('.tile[data-i="0"]').click({ button: 'right' });
  await expect(page.getByRole('menuitem', { name: 'Add to favorites' })).toHaveCount(0);
  await page.getByRole('menuitem', { name: 'Restore' }).click();
  await expect.poll(() => calls.find((c) => c.path === 'undelete')?.body).toEqual({ ids: [ids[0]] });
  // The selection bar: Restore and Delete forever (asked first; it can't be undone).
  await page.locator('.tile[data-i="1"]').click({ modifiers: ['Control'] });
  await expect(page.getByRole('button', { name: 'Restore' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Tags' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Delete forever' }).click();
  const dlg = page.getByRole('alertdialog');
  await expect(dlg).toContainText('Delete 1 file forever?');
  await expect(dlg.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await dlg.getByRole('button', { name: 'Delete forever' }).click();
  await expect.poll(() => calls.find((c) => c.path === 'trash/purge')?.body).toEqual({ ids: [ids[1]] });
  // Empty trash: only after typing the word.
  await page.getByRole('button', { name: 'Empty trash' }).click();
  await expect(dlg).toContainText('2 files (3.3 MB) are deleted forever');
  const go = dlg.getByRole('button', { name: 'Empty trash' });
  await expect(go).toBeDisabled();
  await dlg.getByRole('textbox').fill('nope');
  await expect(go).toBeDisabled();
  await dlg.getByRole('textbox').fill('delete');
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/trash-empty-${info.project.name}.png` });
  await go.click();
  await expect.poll(() => calls.some((c) => c.path === 'trash/empty')).toBe(true);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('trash: going there shows none of the library meanwhile, and Empty trash spins while it empties', async ({ page }) => {
  // (the test library is shared: the trash's answers are made up here - nothing is deleted)
  const ids = (await page.request.get('/api/search?q=system:type%3Dimage&limit=2').then((r) => r.json())).ids as number[];
  let releaseSearch = () => {};
  const searchHeld = new Promise<void>((r) => (releaseSearch = r));
  let releaseEmpty = () => {};
  const emptyHeld = new Promise<void>((r) => (releaseEmpty = r));
  await page.route('**/api/trash', (r) => r.fulfill({ json: { files: 2, bytes: 3_500_000, days: 0 } }));
  await page.route('**/api/search?*', async (r) => {
    if (!r.request().url().includes('scope=trash')) return r.continue();
    await searchHeld; // (a slow answer)
    await r.fulfill({ json: { result: 'trash-test', total: 2, matched: 2, ids, unknown: [], seed: 0, took_ms: 1, query: '', now: Date.now() } });
  });
  await page.route('**/api/trash/empty', async (r) => {
    await emptyHeld;
    await r.fulfill({ json: { purged: 2 } });
  });
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible();
  const grid = page.locator('.library .grid');
  await page.getByRole('button', { name: 'Menu' }).click();
  await unfold(page, 'library');
  // Every frame from here: on /trash, a file that isn't the trash's shows only as the library fades out - fainter from
  // the first frame on, gone within 250 ms - never later, never at full strength (the library's tiles came back a
  // moment after leaving).
  await page.evaluate((trashIds) => {
    const w = window as unknown as { __strays: string[] };
    w.__strays = [];
    let start = 0;
    let frame = 0;
    const look = (now: number) => {
      if (location.pathname === '/trash') {
        start ||= now;
        frame++;
        const sizer = document.querySelector<HTMLElement>('.library .sizer');
        const opacity = sizer ? Number(getComputedStyle(sizer).opacity) : 1;
        for (const t of document.querySelectorAll<HTMLElement>('.library .tile')) {
          if (getComputedStyle(t).visibility === 'hidden' || trashIds.includes(Number(t.dataset.id))) continue;
          if (now - start > 250 || (frame > 2 && opacity > 0.98)) w.__strays.push(`${Math.round(now - start)} ms, opacity ${opacity}`);
          break;
        }
      }
      requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  }, ids);
  await page.locator('#nav-drawer').getByRole('button', { name: 'Trash' }).click();
  await expect(page).toHaveURL(/\/trash$/);
  await page.waitForTimeout(400); // (the trash's answer held: a slow one)
  releaseSearch();
  await expect(page.locator('.tile:not(.ghost)')).toHaveCount(2);
  await expect(page.locator('.tile:not(.ghost)').first()).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { __strays: string[] }).__strays)).toEqual([]);
  await expect(grid).toBeVisible();

  const button = page.locator('.library .empty-trash'); // (not the dialog's, closing)
  await button.click();
  const dlg = page.getByRole('alertdialog');
  await dlg.getByRole('textbox').fill('delete');
  await dlg.getByRole('button', { name: 'Empty trash' }).click();
  await expect(button.getByRole('status', { name: 'Emptying the trash' })).toBeVisible();
  await expect(button).toBeDisabled();
  releaseEmpty();
  await expect(button.getByRole('status')).toHaveCount(0);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('SFW mode: the "I came" button, its Rankings, sort and setting go, and adult sites are never offered', async ({ page }) => {
  // (settings are shared: the server's answer is changed here, nothing is saved)
  await page.route('**/api/settings', async (r) => {
    if (r.request().method() !== 'GET') return r.continue();
    const res = await r.fetch();
    await r.fulfill({ response: res, json: { ...(await res.json()), cameButton: true, sfwMode: true } });
  });
  await page.route('**/api/plugins', (r) =>
    r.fulfill({ json: { plugins: [{ id: 'sfw_site', site: 'sfw.example', name: 'Sfw', version: '1.0.0' }, { id: 'adult_site', site: 'adult.example', name: 'Adult', version: '1.0.0', nsfw: true }] } }),
  );
  await page.goto('/?q=blue_sky');
  await page.locator('.tile[data-i="0"]').click();
  await expect(page.locator('.viewer .tools, .viewer')).toBeVisible();
  await expect(page.locator('.viewer').getByRole('button', { name: /^I came/ })).toHaveCount(0);
  await page.goto('/');
  await page.getByRole('button', { name: 'Menu' }).click();
  await expect(page.locator('#nav-drawer').getByRole('button', { name: 'I came', exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');
  // Its page's address: Media instead.
  await page.goto('/rankings');
  await expect(page).toHaveURL(/\/$/);
  // Settings > Library: SFW on; Appearance: the "I came" setting not there.
  await page.goto('/settings/library');
  await expect(page.getByRole('checkbox', { name: /Safe for work/ })).toBeChecked();
  await page.goto('/settings/appearance');
  await expect(page.getByRole('heading', { name: 'Videos' })).toBeVisible();
  await expect(page.getByRole('checkbox', { name: /I came/ })).toHaveCount(0);
  // Adding a site: no adult ones, no switch to show them.
  await page.goto('/settings/sites');
  await page.getByRole('button', { name: 'Add site', exact: true }).click();
  const adding = page.getByRole('region', { name: 'Add a site' });
  await expect(adding).toContainText('sfw.example');
  await expect(adding).not.toContainText('adult.example');
  await expect(page.getByText('Adult (18+)')).toHaveCount(0);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('Add site with a long plugin list: the first eight A to Z, Show all, a search, kinds and the adult switch', async ({ page }) => {
  const kinds = ['booru', 'booru', 'booru', 'gallery', 'social'];
  const plugins = Array.from({ length: 12 }, (_, i) => ({
    id: `many_${i}`,
    site: `site-${String.fromCharCode(108 - i)}.example`, // l..a: listed A to Z, not in this order
    name: `Site ${i}`,
    version: '1.0.0',
    description: i === 3 ? 'Comic galleries and doujinshi' : 'Images',
    kind: kinds[i % kinds.length],
    installed: false,
    update: false,
  }));
  plugins.push({ ...plugins[0], id: 'many_adult', site: 'adult-gallery.example', name: 'Adult', kind: 'gallery', nsfw: true } as (typeof plugins)[number]);
  await page.route('**/api/plugins', (r) => r.fulfill({ json: { plugins } }));
  await page.goto('/settings/sites');
  await page.getByRole('button', { name: 'Add site', exact: true }).click();
  const panel = page.getByRole('region', { name: 'Add a site' });
  const rows = panel.locator('ul.available > li');
  await expect(rows).toHaveCount(8);
  await expect(rows.first()).toContainText('site-a.example');
  await panel.getByRole('button', { name: 'Show all 12 sites' }).click();
  await expect(rows).toHaveCount(12);
  // A search: name, address or description.
  await panel.getByRole('searchbox', { name: 'Search sites' }).fill('doujin');
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('site-i.example');
  await panel.getByRole('searchbox', { name: 'Search sites' }).fill('nothing-like-this');
  await expect(panel.getByText('No sites match.')).toBeVisible();
  await panel.getByRole('searchbox', { name: 'Search sites' }).fill('adult');
  await expect(panel.getByText(/Some adult sites do/)).toBeVisible();
  await panel.getByRole('checkbox', { name: 'Adult (18+)' }).check();
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('adult-gallery.example');
  await panel.getByRole('searchbox', { name: 'Search sites' }).fill('');
  // Kinds.
  await panel.getByRole('radio', { name: 'Galleries' }).click();
  await expect(rows).toHaveCount(3); // two galleries and the adult one
  await panel.getByRole('radio', { name: 'Social' }).click();
  await expect(rows).toHaveCount(2);
  await panel.getByRole('radio', { name: 'All', exact: true }).click();
  await expect(rows).toHaveCount(13);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('"I came" in the comic reader: counted on the page showing; the I-came page shows that page and opens the comic on it', async ({ page }) => {
  test.skip(isPhone(page), 'keys; the same button on phones');
  const set = (v: boolean) =>
    page.evaluate((v) => fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cameButton: v }) }), v);
  await set(true);
  const presses: number[] = [];
  page.on('response', async (res) => {
    if (res.url().endsWith('/api/climax') && res.request().method() === 'POST') presses.push((await res.json()).id);
  });
  try {
    await page.goto('/comics');
    await page.getByRole('button', { name: 'Blue Sky Comic', exact: true }).click();
    const reader = page.getByRole('dialog', { name: 'Blue Sky Comic' });
    await expect(reader).toBeVisible();
    await page.keyboard.press('ArrowRight'); // (page 2)
    const came = reader.getByRole('button', { name: /^I came/ });
    await came.click();
    await expect(came).toHaveAccessibleName('I came (1 so far)');
    const url = new URL(page.url());
    const comic = url.pathname.split('/').pop();
    // The I-came page: the comic's page, opening the comic there.
    await page.goto('/rankings?period=all');
    const pages = page.locator('section.card', { has: page.getByRole('heading', { name: 'Comic pages' }) });
    const tile = pages.getByRole('button', { name: /Blue Sky Comic, page \d+/ });
    await expect(tile).toHaveCount(1);
    const n = Number((await tile.getAttribute('aria-label'))!.match(/page (\d+)/)![1]);
    await tile.click();
    await expect.poll(() => { const u = new URL(page.url()); return u.pathname + u.search; }).toBe(`/comics/${comic}?page=${n}`);
    await expect(page.getByRole('dialog', { name: 'Blue Sky Comic' }).getByRole('button', { name: 'I came (1 so far)' })).toBeVisible();
  } finally {
    for (const id of presses) await page.evaluate((id) => fetch('/api/climax/undo', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }) }), id);
    await set(false);
  }
});

test('trash: Menu > Trash has Media and Comics - the comics trash restores, deletes forever and empties comics', async ({ page }) => {
  test.skip(isPhone(page), 'right-click and Ctrl+click: a mouse');
  // (made-up answers, as for the media trash: nothing is deleted)
  const comics = (await page.request.get('/api/comics?q=').then((r) => r.json())).comics as { id: number }[];
  const ids = comics.map((c) => c.id);
  const calls: { path: string; body: unknown }[] = [];
  await page.route('**/api/trash', (r) => r.fulfill({ json: { files: 0, bytes: 0, comics: ids.length, comic_bytes: 2_000_000, days: 30 } }));
  await page.route('**/api/search?*', async (r) => {
    if (!r.request().url().includes('scope=comics_trash')) return r.continue();
    // (the covers' shapes too: a square each - the grid lays comics out by them)
    const shapes = Buffer.from(ids.flatMap(() => [0, 4])).toString('base64');
    await r.fulfill({ json: { result: 'ctrash-test', total: ids.length, matched: ids.length, ids, shapes, unknown: [], seed: 0, took_ms: 1, query: '', now: Date.now() } });
  });
  // (its result's slices and dates, as the server would keep them)
  await page.route('**/api/results/ctrash-test*', (r) => r.fulfill({ json: { total: ids.length, offset: 0, ids, dates: [] } }));
  for (const p of ['comics/undelete', 'trash/purge-comics', 'trash/empty-comics']) {
    await page.route(`**/api/${p}`, async (r) => {
      calls.push({ path: p, body: r.request().postDataJSON() });
      await r.fulfill({ json: { done: 1, purged: 1 } });
    });
  }
  await page.goto('/');
  await page.getByRole('button', { name: 'Menu' }).click();
  await unfold(page, 'trash');
  const drawer = page.locator('#nav-drawer');
  await expect(drawer.locator('.subs').getByRole('button', { name: 'Media' })).toBeVisible();
  await drawer.locator('.subs').getByRole('button', { name: 'Comics' }).click();
  await expect(page).toHaveURL(/\/comics\/trash$/);
  await expect(page.getByRole('combobox', { name: 'Search' }).last()).toHaveAttribute('placeholder', 'Trash tag search');
  await expect(page.locator('.comics .trash-facts')).toHaveText(`${ids.length} comics · 1.9 MB · kept 30 days`);
  const tile = page.locator('.comics .tile[data-i="0"]');
  await tile.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Restore' }).click();
  await expect.poll(() => calls.find((c) => c.path === 'comics/undelete')?.body).toEqual({ ids: [ids[0]] });
  await page.locator('.comics .tile[data-i="1"]').click({ modifiers: ['Control'] });
  await page.getByRole('button', { name: 'Delete forever' }).click();
  await expect(page.getByRole('alertdialog')).toContainText('Delete 1 comic forever?');
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete forever' }).click();
  await expect.poll(() => calls.find((c) => c.path === 'trash/purge-comics')?.body).toEqual({ ids: [ids[1]] });
  await page.locator('.comics').getByRole('button', { name: 'Empty trash' }).click();
  await expect(page.getByRole('alertdialog')).toContainText('Empty the comics trash?');
  await page.getByRole('alertdialog').getByRole('textbox').fill('delete');
  await page.getByRole('alertdialog').getByRole('button', { name: 'Empty trash' }).click();
  await expect.poll(() => calls.some((c) => c.path === 'trash/empty-comics')).toBe(true);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('downloads tabs: the lit pill covers its tab\'s count, "99+" too', async ({ page }) => {
  // (120 subscriptions, made up in the answer: the count reads 99+)
  await page.route('**/api/downloads', async (r) => {
    if (r.request().method() !== 'GET') return r.continue();
    const res = await r.fetch();
    const body = await res.json();
    body.subscriptions = Array.from({ length: 120 }, (_, i) => ({ id: 9000 + i, site: 'test-down', query: 'pill_' + i, interval: 86400, paused: false, initial_max: 0, checks: 1, downloaded: 0, last_new: 0, created_at: 0, next_check_at: Date.now() + 1e7, depth: 0 }));
    await r.fulfill({ response: res, json: body });
  });
  await page.goto('/downloads');
  await page.getByRole('tab', { name: /Subscriptions/ }).click();
  await expect(page.locator('#tab-subs .tab-count')).toHaveText('99+');
  await expect.poll(() =>
    page.evaluate(() => {
      const pill = document.querySelector('.tab-pill')!.getBoundingClientRect();
      const c = document.querySelector('#tab-subs .tab-count')!.getBoundingClientRect();
      return pill.left <= c.left && pill.right >= c.right;
    }),
  ).toBe(true);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('sections: switching Media off asks first, then whether to delete it all (a word to type); it leaves the menu, its pages open Comics; the last one on can\'t go', async ({ page }) => {
  // (the server's settings stay as they are: what's saved goes to a record here, and reading them gives the server's
  // with that record on top - one consistent world; nothing is switched off for the tests after this one)
  const calls: { path: string; body: unknown }[] = [];
  const saved: Record<string, unknown> = {};
  await page.route('**/api/settings', async (r) => {
    if (r.request().method() !== 'POST') {
      const real = await (await r.fetch()).json();
      return r.fulfill({ json: { ...real, ...saved } });
    }
    const body = r.request().postDataJSON() as Record<string, unknown>;
    calls.push({ path: 'settings', body });
    Object.assign(saved, body);
    await r.fulfill({ json: {} });
  });
  await page.route('**/api/sections', (r) =>
    r.fulfill({ json: { media: { items: 26, bytes: 14_000_000, subscriptions: 3, downloads: 1 }, comics: { items: 2, bytes: 1_000_000, subscriptions: 0, downloads: 0 } } }),
  );
  await page.route('**/api/sections/media/off', async (r) => {
    calls.push({ path: 'media/off', body: r.request().postDataJSON() });
    await r.fulfill({ json: { subscriptions: 3, downloads: 1, deleting: false } });
  });
  await page.goto('/settings/library');
  const media = page.getByRole('checkbox', { name: /^Media/ });
  await expect(media).toBeChecked();
  await media.click();
  const dlg = page.getByRole('alertdialog');
  await expect(dlg).toContainText('Switch off Media?');
  await expect(dlg).toContainText('Its 3 subscriptions and 1 downloads are removed');
  await dlg.getByRole('button', { name: 'Switch off' }).click();
  // Then: delete it all? (a word to type) - Cancel keeps the files.
  await expect(dlg).toContainText('Also delete everything in Media?');
  await expect(dlg.getByRole('button', { name: 'Delete everything' })).toBeDisabled();
  await dlg.getByRole('button', { name: 'Cancel' }).click();
  await expect.poll(() => calls.find((c) => c.path === 'media/off')?.body).toEqual({ delete: false });
  await expect(media).not.toBeChecked();
  // (its save sent before leaving the page: one still waiting would go as the page closes - past the routes)
  await expect.poll(() => saved.mediaOff).toBe(true);
  // Comics is the last one on: it can't be switched off.
  await expect(page.getByRole('checkbox', { name: /^Comics/ })).toBeDisabled();
  // Media's gone from the menu, and its pages open Comics.
  await page.getByRole('button', { name: 'Menu' }).click();
  await expect(page.locator('#nav-drawer').getByRole('button', { name: 'Media', exact: true })).toHaveCount(0);
  await expect(page.locator('#nav-drawer').getByRole('button', { name: 'Duplicates' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.goto('/');
  await expect(page).toHaveURL(/\/comics$/);
  // On again: no question.
  await page.goto('/settings/library');
  await page.getByRole('checkbox', { name: /^Media/ }).click();
  await expect(page.getByRole('checkbox', { name: /^Media/ })).toBeChecked();
  await expect.poll(() => calls.filter((c) => c.path === 'settings').some((c) => (c.body as Record<string, unknown>).mediaOff === false)).toBe(true);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  // (the switch-off's save can leave as the page does - past the routes, to this worker's real server: Media stayed
  // off there and every later test opened on Comics)
  await page.evaluate(() => fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mediaOff: false, comicsOff: false }) }));
});

test('settings: Help & about has the version, the changelog (newest first, built into the app), first steps and the problem report; the old addresses lead there', async ({ page }) => {
  await page.goto('/settings/updates'); // (its old address: Updates had a section of its own)
  await expect(page).toHaveURL(/\/settings\/about$/);
  if (!isPhone(page)) await expect(page.getByRole('button', { name: /^Help & about/ })).toHaveAttribute('aria-current', 'page'); // (phones: the section alone)
  for (const h of ['About', 'First steps', 'Problem report']) await expect(page.getByRole('heading', { name: h, exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: /^1\.0\.0/ })).toBeVisible();
  await expect(page.getByText('The first public release.')).toBeVisible();
  const heads = await page.locator('.log h2').allTextContents();
  expect(heads[heads.length - 1]).toMatch(/^1\.0\.0/); // (the oldest last)
  // Each version's changes sorted: New, Improved, Fixed as headings (never as stray ### lines); `code` as code.
  const v102 = page.locator('.log section', { has: page.getByRole('heading', { name: /^1\.0\.2\b/ }) });
  await expect(v102.locator('h3')).toHaveText(['New', 'Improved', 'Fixed']);
  await expect(page.getByText(/^###/)).toHaveCount(0);
  await expect(page.locator('.log code', { hasText: 'config.toml' }).first()).toBeVisible();
});

test('the blacklist clean-up: deleted files leave the library behind it at once (no reload)', async ({ page }) => {
  // (mocked: nothing is really deleted - the library is shared by every test)
  await page.route('**/api/blacklist', (r) => r.fulfill({ json: { tags: ['blue_sky'] } }));
  await page.route('**/api/blacklist/matches', (r) => r.fulfill({ json: { total: 1, size: 1000, tags: [{ tag: 'blue_sky', files: 1 }] } }));
  await page.route('**/api/blacklist/delete', (r) => r.fulfill({ json: { deleted: 1, ids: [1] } }));
  await page.goto('/');
  await expect(page.getByText(/^26 files/)).toBeVisible();
  // To Tag rules inside the app (the library stays loaded behind it).
  await page.evaluate(() => {
    history.pushState({}, '', '/tags/rules');
    dispatchEvent(new PopStateEvent('popstate'));
  });
  await page.getByRole('button', { name: 'Delete them…' }).click();
  const searched = page.waitForRequest((r) => r.url().includes('/api/search'));
  await page.getByRole('alertdialog').getByRole('button', { name: /^Delete/ }).click();
  await searched; // the library's search ran again
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

// Check now stays when a release is on offer, and Update first checks for an even newer version than the one presented.
test('updates: Check now stays with a release on offer, and Update asks again first - the even newer one is what it offers', async ({ page }) => {
  let latest = 'v9.9.8';
  let checks = 0;
  const state = () => ({ current: 'v1.0.1', latest, page: '', newer: true, checked_at: Date.now(), error: '', check: true, can_update: true, updating: '', update_error: '', changelog: '' });
  await page.route('**/api/update', (r) => r.fulfill({ json: state() }));
  await page.route('**/api/update/check', (r) => {
    checks++;
    return r.fulfill({ json: state() });
  });
  await page.goto('/settings/updates');
  await expect(page.getByRole('button', { name: 'Update to v9.9.8' })).toBeVisible();
  // Check now, with one on offer already.
  await page.getByRole('button', { name: 'Check now' }).click();
  await expect.poll(() => checks).toBe(1);
  // Out since then: the button still says the last one known; pressed, it asks, and the question names the new one.
  latest = 'v9.9.9';
  await page.getByRole('button', { name: 'Update to v9.9.8' }).click();
  const q = page.getByRole('alertdialog');
  await expect(q).toContainText('Update to v9.9.9?');
  expect(checks).toBe(2);
  await q.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByRole('button', { name: 'Update to v9.9.9' })).toBeVisible();
  // GitHub out of reach: the update is still offered.
  await page.unroute('**/api/update/check');
  await page.route('**/api/update/check', (r) => r.fulfill({ status: 502, json: { error: 'no' } }));
  await page.getByRole('button', { name: 'Update to v9.9.9' }).click();
  await expect(page.getByRole('alertdialog')).toContainText('Update to v9.9.9?');
});

test('updates: a newer release in Settings > Updates with the changes in it, Update runs the full-screen updater through its steps and fades back in on the new version; a failure says why and closes', async ({ page }) => {
  let current = 'v1.0.1';
  let step = '';
  let error = '';
  let away = false;
  const state = () => ({ current, latest: 'v9.9.9', page: 'https://github.com/usevitrine/vitrine/releases/tag/v9.9.9', newer: current !== 'v9.9.9', checked_at: Date.now(), error: '', check: true, can_update: true, updating: step, update_error: error, changelog: current === 'v9.9.9' ? '' : '# Changelog\n\n## 9.9.9 - 2026-11-01\n\n- **Shiny**: something new\n\n## 1.0.1 - 2026-10-24\n\n- **Old**: installed already\n' });
  await page.route('**/api/update', (r) => {
    if (r.request().method() === 'POST') {
      step = 'backup';
      return r.fulfill({ status: 202, json: { started: true } });
    }
    if (away) return r.fulfill({ status: 502, body: 'Bad Gateway' }); // (being recreated)
    return r.fulfill({ json: state() });
  });
  await page.goto('/settings/updates');
  await expect(page.getByText('Version v9.9.9 is out')).toBeVisible();
  // What's new in it (its changelog, only the versions after this one), above the installed changes.
  const news = page.locator('section', { hasText: 'Shiny' });
  await expect(news.getByRole('heading', { name: /New.*9\.9\.9/ })).toBeVisible();
  await expect(page.getByText('installed already')).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Release notes' })).toHaveAttribute('href', /releases\/tag\/v9\.9\.9/);
  await page.getByRole('button', { name: 'Update to v9.9.9' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Update', exact: true }).click();
  const up = page.getByRole('dialog', { name: 'Updating to v9.9.9' });
  await expect(up).toBeVisible();
  await expect(up.getByText('Backing up your library')).toBeVisible();
  // The updater hands off to the startup splash on reload.
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const ribbon = up.locator('.mark svg');
  await expect(ribbon).toHaveCSS('width', '64px');
  await expect(ribbon).toHaveCSS('height', '64px');
  const splashPaths = await page.evaluate(source => {
    const doc = new DOMParser().parseFromString(source, 'text/html');
    return Array.from(doc.querySelectorAll('#splash path'), p => p.getAttribute('d'));
  }, html);
  await expect(ribbon.locator('path')).toHaveCount(2);
  expect(await ribbon.locator('path').evaluateAll(paths => paths.map(p => p.getAttribute('d')))).toEqual(splashPaths);
  if (process.env.SHOTS) {
    await expect(up).toHaveCSS('opacity', '1');
    await page.screenshot({ path: process.env.SHOTS + '/' + test.info().project.name + '-updater.png' });
  }
  const bar = up.getByRole('progressbar');
  step = 'download';
  await expect.poll(async () => Number(await bar.getAttribute('aria-valuenow')), { timeout: 5000 }).toBeGreaterThan(12);
  away = true; // (Watchtower stops it)
  await expect.poll(async () => Number(await bar.getAttribute('aria-valuenow')), { timeout: 5000 }).toBeGreaterThan(72);
  current = 'v9.9.9'; // (back on the new version)
  step = '';
  away = false;
  await expect(page.getByText('Updated to v9.9.9')).toBeVisible({ timeout: 15000 }); // (reloaded behind the splash)
  await expect(page).toHaveURL(/\/$/); // (the library as it opens: its default search)
  await expect(up).toHaveCount(0);

  // A failure: says why (the server's reason), the old version still runs, Close.
  current = 'v1.0.1';
  await page.goto('/settings/updates');
  await page.getByRole('button', { name: 'Update to v9.9.9' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Update', exact: true }).click();
  step = '';
  error = 'Watchtower found no newer image (is the new version\'s image out yet?)';
  const failed = page.getByRole('dialog', { name: "The update didn't finish" });
  await expect(failed.getByText(/found no newer image/)).toBeVisible({ timeout: 5000 });
  await failed.getByRole('button', { name: 'Close' }).click();
  await expect(failed).toHaveCount(0);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test("library: pressing on the hover card's video and moving sideways scrubs it - on from where it was, the card's width the whole video - and it plays on from there when let go (no viewer)", async ({ page }) => {
  test.skip(isPhone(page), 'mouse only');
  await page.goto('/');
  const tile = page.locator('.tile[aria-label$="1280×720"]').first(); // the landscape video
  await expect(tile).toBeVisible();
  await tile.hover();
  const card = page.locator('.tile.zoomed');
  await expect(card.locator('.zoom-media')).toHaveClass(/\bready\b/); // playing
  const video = card.locator('video');
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.duration || 0)).toBeGreaterThan(1);
  const duration = await video.evaluate((v: HTMLVideoElement) => v.duration);
  const cb = (await card.boundingBox())!;
  const y = cb.y + cb.height / 2;
  const at = () => video.evaluate((v: HTMLVideoElement) => v.currentTime);
  // Halfway in, pressed three quarters along: moved a quarter of the card left, a quarter of the video back - from
  // where it was, not the moment under the pointer; paused while held.
  await video.evaluate((v: HTMLVideoElement) => (v.currentTime = v.duration / 2));
  await page.mouse.move(cb.x + cb.width * 0.75, y);
  await page.mouse.down();
  await page.mouse.move(cb.x + cb.width * 0.5, y, { steps: 6 });
  await expect.poll(at).toBeCloseTo(duration * 0.25, 0);
  expect(await video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(true);
  await expect(page.locator('.grid-scroller.scrubbing')).toHaveCount(1);
  // Pushed past the start (off the card), it moves on from the start at once on the way back.
  await page.mouse.move(cb.x - cb.width * 0.25, y, { steps: 6 });
  await expect.poll(at).toBeLessThan(0.3);
  await page.mouse.move(cb.x, y, { steps: 4 });
  await expect.poll(at).toBeCloseTo(duration * 0.25, 0);
  // Off the card (and over other tiles): still scrubbing it, the card stays.
  await page.mouse.move(cb.x + cb.width * 0.5, y + cb.height, { steps: 6 });
  await expect.poll(at).toBeCloseTo(duration * 0.75, 0);
  await expect(card).toHaveCount(1);
  // Back on the card, let go: playing on from there, no viewer, nothing selected; the line along the foot stays at
  // the hand's place (the video's time updates while it seeks don't pull it back). (Let go off the card, the card goes
  // with the mouse, as it always does.)
  await page.mouse.move(cb.x + cb.width * 0.5, y, { steps: 3 });
  await page.mouse.up();
  const line = Number(await card.locator('.preview-line').evaluate((e) => getComputedStyle(e).getPropertyValue('--p')));
  expect(line).toBeCloseTo(0.75, 1);
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => !v.paused)).toBe(true);
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(duration * 0.6); // (the last seek landing)
  await expect(page.locator('.viewer')).toHaveCount(0);
  await expect(page.locator('.tile.selected')).toHaveCount(0);
  await expect(page.locator('.grid-scroller.scrubbing')).toHaveCount(0);
});

test("library: scrubbing a hover card's video locks the cursor to it, let go it's unlocked and the card plays on, however far the hand went", async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-chromium', 'pointer lock: Chromium');
  await page.goto('/');
  const tile = page.locator('.tile[aria-label$="1280×720"]').first(); // the landscape video
  await expect(tile).toBeVisible();
  await tile.hover();
  const card = page.locator('.tile.zoomed');
  await expect(card.locator('.zoom-media')).toHaveClass(/\bready\b/);
  const video = card.locator('video');
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.duration || 0)).toBeGreaterThan(1);
  const cb = (await card.boundingBox())!;
  const y = cb.y + cb.height / 2;
  const locked = () => page.evaluate(() => document.pointerLockElement?.className ?? '');
  await page.mouse.move(cb.x + cb.width / 2, y);
  await page.mouse.down();
  await page.mouse.move(cb.x + cb.width / 2 + 40, y, { steps: 4 });
  await expect.poll(locked).toContain('grid-scroller');
  // A leap no hand could make, under the lock: the place stays. A real move counts.
  const place = () => card.locator('.preview-line').evaluate((e) => Number(getComputedStyle(e).getPropertyValue('--p')));
  const moved = (by: number) =>
    page.evaluate((by) => document.querySelector('.grid-scroller')!.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 1, pointerType: 'mouse', movementX: by })), by);
  const before = await place();
  await moved(5000);
  expect(await place()).toBeCloseTo(before, 2);
  await moved(60);
  await expect.poll(place).toBeGreaterThan(before);
  // A long way off the card, and let go (a real cursor would have stayed on it).
  await page.mouse.move(cb.x + cb.width + 300, y + 300, { steps: 6 });
  await page.mouse.up();
  await expect.poll(locked).toBe('');
  await expect(page.locator('.grid-scroller.scrubbing')).toHaveCount(0);
  await expect(card).toHaveCount(1);
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => !v.paused)).toBe(true);
  await expect(page.locator('.viewer')).toHaveCount(0);
  // A quick one: let go before the lock arrives - the cursor isn't left hidden.
  await page.mouse.move(cb.x + cb.width / 2, y);
  await page.mouse.down();
  await page.mouse.move(cb.x + cb.width / 2 + 10, y);
  await page.mouse.up();
  await page.waitForTimeout(400);
  expect(await locked()).toBe('');
});

test("library: as the cursor's lock starts, Chrome's leap to the middle of the window doesn't move the video (it went to its end)", async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-chromium', 'pointer lock: Chromium');
  // The moment between asking for the lock and having it, held open: as a real mouse's log showed it, the pointer
  // reported at the window's middle before the lock is.
  await page.addInitScript(() => {
    Element.prototype.requestPointerLock = () => Promise.resolve();
  });
  await page.goto('/');
  const tile = page.locator('.tile[aria-label$="1280×720"]').first();
  await expect(tile).toBeVisible();
  await tile.hover();
  const card = page.locator('.tile.zoomed');
  await expect(card.locator('.zoom-media')).toHaveClass(/\bready\b/);
  const video = card.locator('video');
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.duration || 0)).toBeGreaterThan(1);
  const cb = (await card.boundingBox())!;
  const y = cb.y + cb.height / 2;
  await video.evaluate((v: HTMLVideoElement) => (v.currentTime = v.duration / 4));
  await page.mouse.move(cb.x + 40, y);
  await page.mouse.down();
  await page.mouse.move(cb.x + 50, y, { steps: 2 }); // (scrubbing: the lock asked for)
  await expect(page.locator('.grid-scroller.scrubbing')).toHaveCount(1);
  const place = () => card.locator('.preview-line').evaluate((e) => Number(getComputedStyle(e).getPropertyValue('--p')));
  const before = await place();
  expect(before).toBeLessThan(0.5);
  await page.mouse.move(cb.x + 50 + 200, y); // the leap (no more than a free pointer may move; a hand doesn't, in this moment)
  expect(await place()).toBeCloseTo(before, 2);
  // Small moves in that moment still count: a hand's, in the rare case the lock never comes.
  await page.mouse.move(cb.x + 50 + 210, y);
  await expect.poll(place).toBeGreaterThan(before);
  await page.mouse.up();
});

test('first steps: Check for updates on the step line (Up to date when none); a newer Vitrine is offered at the top - Update runs the updater and setup starts over on the new version; a big disk in TB', async ({ page }, info) => {
  let current = 'v1.0.1';
  let latest = 'v1.0.1';
  let away = false;
  await page.route('**/api/update**', (r) => {
    if (r.request().method() === 'POST' && !r.request().url().endsWith('/check')) return r.fulfill({ status: 202, json: { started: true } });
    if (away) return r.fulfill({ status: 502, body: 'Bad Gateway' });
    return r.fulfill({ json: { current, latest, page: '', newer: current !== latest, checked_at: Date.now(), error: '', check: true, can_update: true, updating: '', update_error: '', changelog: '' } });
  });
  await page.route('**/api/stats*', async (r) => {
    const res = await r.fetch();
    const j = await res.json();
    j.storage.disks = [{ for: 'both', path: '/files', total: 5538 * 2 ** 30, free: 5000 * 2 ** 30 }];
    return r.fulfill({ response: res, json: j });
  });
  try {
    await page.goto('/settings/about');
    await page.getByRole('button', { name: 'Show them again' }).click();
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page.getByRole('heading', { name: 'Storage', level: 1 })).toBeVisible();
    await expect(page.getByText('4.9 TB free of 5.4 TB')).toBeVisible();
    // Nothing newer: Check for updates says so; a release out by the next load is offered at once.
    await page.getByRole('button', { name: 'Check for updates' }).click();
    await expect(page.getByText('Up to date')).toBeVisible();
    if (process.env.SHOTS) await page.waitForTimeout(600), await page.screenshot({ path: `${process.env.SHOTS}/fs-uptodate-${info.project.name}.png` });
    // The server restores the current step after reload. Wait for the debounced save.
    await expect.poll(async () => (await (await page.request.get('/api/settings')).json()).welcome).toBe('storage');
    latest = 'v9.9.9';
    await page.reload();
    await expect(page.getByText('Vitrine v9.9.9 is out')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Check for updates' })).toHaveCount(0);
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/fs-update-${info.project.name}.png` });
    await page.getByRole('button', { name: 'Update', exact: true }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Update', exact: true }).click();
    await expect(page.getByRole('dialog', { name: 'Updating to v9.9.9' })).toBeVisible();
    away = true;
    await page.waitForTimeout(1500);
    current = 'v9.9.9';
    away = false;
    // Back on the new version: setup from its first step, no update offered any more.
    await expect(page.getByRole('heading', { name: 'What will you use?', level: 1 })).toBeVisible({ timeout: 15000 });
    await expect(page.getByText('Step 1 of 9')).toBeVisible();
    await expect(page.getByText('Vitrine v9.9.9 is out')).toHaveCount(0);
  } finally {
    await page.evaluate(() => fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ welcome: 'finished' }) }));
  }
});

// A fix from an update is offered with what it does, to run or skip; its progress shows in the top bar, and the button
// goes once the finished fix is acknowledged. (The server's side: TestRepairs; here its answers are set.)
test('fixes from updates: offered with an explanation, run or skipped, followed, acknowledged', async ({ page }) => {
  const fix = (id: string, state: string, done = 0) => ({ id, state, done, total: 10, changed: 2, offered_at: 1 });
  let list = [fix('video_shapes', 'offered'), fix('general_tags', 'offered')];
  await page.route('**/api/repairs', (r) => r.fulfill({ json: { repairs: list } }));
  const asked: string[] = [];
  await page.route('**/api/repairs/*/*', (r) => {
    const [id, action] = new URL(r.request().url()).pathname.split('/').slice(-2);
    asked.push(`${id} ${action}`);
    if (action === 'skip') list = list.filter((x) => x.id !== id);
    if (action === 'run') list = list.map((x) => (x.id === id ? fix(id, 'running', 4) : x));
    if (action === 'ack') list = list.filter((x) => x.id !== id);
    return r.fulfill({ json: { repairs: list } });
  });
  await login(page);
  await page.goto('/');
  const button = page.getByRole('button', { name: 'Fixes from updates' });
  await button.click();
  const panel = page.getByRole('dialog', { name: 'Fixes from updates' });
  await expect(panel.getByText('non-square pixels')).toBeVisible();
  await expect(panel.getByText('Tags you moved yourself')).toBeVisible();

  const tags = panel.getByRole('listitem').filter({ hasText: 'Tags in the wrong namespace' });
  await tags.getByRole('button', { name: 'Skip' }).click();
  await expect(tags).toHaveCount(0);

  const video = panel.getByRole('listitem').filter({ hasText: 'Video shapes' });
  await video.getByRole('button', { name: 'Run the fix' }).click();
  await expect(video.getByRole('progressbar')).toBeVisible();
  await expect(video.getByText('4 of 10')).toBeVisible();
  // (close together: the app's .card gap on top of the margins left too much white space)
  await expect(video.getByText('non-square pixels')).toHaveCount(0); // (its explanation has slid away)
  await expect
    .poll(() =>
      video.evaluate((el) => {
        const [title, bar, count] = ['h3', '[role=progressbar]', '.count'].map((q) => el.querySelector(q)!.getBoundingClientRect());
        return Math.round(bar.top - title.bottom) <= 12 && Math.round(count.top - bar.bottom) <= 8;
      }),
    )
    .toBe(true);
  await expect(video.getByRole('button')).toHaveCount(0); // (no way to dismiss it mid-way)
  expect(asked).toEqual(['general_tags skip', 'video_shapes run']);

  // Just after a restart it holds off for a few minutes, and says so.
  list = [{ ...fix('video_shapes', 'running', 4), waiting: true, resume_in: 222 } as any];
  await page.reload();
  await button.click();
  const wait = video.locator('.waits');
  await expect(wait).toHaveText(/carries on in 3:[34]\d/);
  const before = await wait.textContent();
  await expect.poll(() => wait.textContent()).not.toBe(before); // (it counts)

  // It finishes (the live stream's news, here a reload): only OK is left, and OK takes the button away.
  list = [fix('video_shapes', 'done', 10)];
  await page.reload();
  await button.click();
  await expect(panel.getByText('Read 10 videos, 2 corrected')).toBeVisible();
  await panel.getByRole('button', { name: 'OK' }).click();
  await expect(button).toHaveCount(0);
  await expect(panel).toHaveCount(0);
});

// When a subscription moved to the top of a stack, excess padding showed on the right for a moment: a card coming from
// behind is scaled down, and its content's width was held at that scaled size.
test('downloads: a card taking the top of a folded stack keeps its full width as it comes', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-chromium', 'one run is enough: the server-side queue is shared');
  await login(page);
  let swap = false;
  await page.route('**/api/downloads', async (r) => {
    if (r.request().method() !== 'GET') return r.continue();
    const j = await (await r.fetch()).json();
    const mine = j.searches.filter((s: any) => s.query?.startsWith('stacktop_'));
    if (swap && mine.length >= 2) {
      const [a, b] = mine;
      const [ai, bi] = [j.searches.indexOf(a), j.searches.indexOf(b)];
      [a.state, b.state] = [b.state, a.state];
      [j.searches[ai], j.searches[bi]] = [b, a];
    }
    await r.fulfill({ json: j });
  });
  await page.goto('/downloads');
  const add = (query: string) =>
    page.evaluate(
      async (query) =>
        (await (await fetch('/api/downloads', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ site: 'test-slow', query, max_posts: 0 }) })).json()).id as number,
      query,
    );
  const ids = [await add('stacktop_a'), await add('stacktop_b'), await add('stacktop_c')];
  try {
    await page.locator('.stack .item', { hasText: 'stacktop_b' }).waitFor({ state: 'attached' });
    await page.waitForTimeout(800);
    // Every frame: the difference between each card's room and its content's layout width (transforms don't count).
    const worst = page.evaluate(
      () =>
        new Promise<number>((done) => {
          let most = 0;
          const end = performance.now() + 4000;
          const look = () => {
            for (const it of document.querySelectorAll<HTMLElement>('.stack .item')) {
              if (!it.textContent?.includes('stacktop_')) continue;
              const head = it.querySelector<HTMLElement>('.qhead');
              if (head) most = Math.max(most, Math.abs(it.clientWidth - head.offsetWidth));
            }
            if (performance.now() < end) requestAnimationFrame(look);
            else done(most);
          };
          look();
        }),
    );
    swap = true;
    ids.push(await add('stacktop_d')); // (the page reads the queue again)
    expect(await worst).toBeLessThanOrEqual(1);
  } finally {
    await page.unroute('**/api/downloads');
    await page.evaluate(async (ids) => {
      for (const id of ids) await fetch(`/api/downloads/${id}/remove`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    }, ids);
  }
});

// At 1.15M files the list couldn't be scrolled past a point - it was taller than a browser can make an element, and the
// rest couldn't be reached. (The list's size is set here: far more files than the test library.)
test("the grid: a list taller than a browser's tallest element can be scrolled to its end, and jumped around in", async ({ page }) => {
  const total = 3_000_000;
  await login(page);
  await page.route('**/api/search?*', async (r) => {
    const j = await (await r.fetch()).json();
    await r.fulfill({ json: { ...j, total, comics: total } });
  });
  await page.route('**/api/results/*', async (r) => {
    const u = new URL(r.request().url());
    const offset = Number(u.searchParams.get('offset'));
    const limit = Number(u.searchParams.get('limit'));
    const ids = Array.from({ length: Math.min(limit, total - offset) }, (_, i) => 5_000_000 + offset + i);
    await r.fulfill({ json: { total, offset, ids } });
  });
  await page.goto('/');
  const look = () =>
    page.evaluate(() => {
      const sizer = document.querySelector('.sizer') as HTMLElement | null;
      if (!sizer) return { height: 0, top: 0, shown: 0, last: -1 };
      const el = sizer.parentElement!;
      const box = el.getBoundingClientRect();
      const shown = [...sizer.querySelectorAll<HTMLElement>(':scope > .tile[data-i]')].filter((t) => {
        const r = t.getBoundingClientRect();
        return r.bottom > box.top && r.top < box.bottom;
      });
      return { height: el.scrollHeight, top: el.scrollTop, shown: shown.length, last: Math.max(-1, ...shown.map((t) => Number(t.dataset.i))) };
    });
  await expect.poll(async () => (await look()).shown).toBeGreaterThan(0);
  expect((await look()).height).toBeLessThan(17_000_000);
  // Scrolling on and on reaches the very end.
  await expect
    .poll(
      async () => {
        await page.evaluate(() => {
          const el = document.querySelector('.sizer')!.parentElement!;
          el.scrollTop = el.scrollHeight;
        });
        return (await look()).last;
      },
      { timeout: 30_000, intervals: [120] },
    )
    .toBe(total - 1);
  // Back up by hand from there: the same place, nothing jumps.
  const before = await look();
  await page.evaluate(() => (document.querySelector('.sizer')!.parentElement!.scrollTop -= 1000));
  await expect.poll(async () => (await look()).last).toBeLessThan(before.last);
  expect(before.last - (await look()).last).toBeLessThan(200);
  // The fast scroller goes anywhere: the middle, then the very top - tiles of that place on screen.
  test.skip(test.info().project.name === 'iphone', 'a mouse drag');
  const thumb = page.getByRole('scrollbar', { name: 'Fast scroll' });
  const b = (await thumb.boundingBox())!;
  const height = page.viewportSize()!.height;
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width / 2, height / 2, { steps: 6 });
  await page.mouse.up();
  await expect.poll(async () => (await look()).last, { timeout: 10_000 }).toBeGreaterThan(total * 0.3);
  expect((await look()).last).toBeLessThan(total * 0.7);
  await page.mouse.move(b.x + b.width / 2, height / 2);
  const mid = (await thumb.boundingBox())!;
  await page.mouse.move(mid.x + mid.width / 2, mid.y + mid.height / 2);
  await page.mouse.down();
  await page.mouse.move(mid.x + mid.width / 2, 0, { steps: 6 });
  await page.mouse.up();
  await expect.poll(async () => (await look()).last, { timeout: 10_000 }).toBeLessThan(500);
  expect((await look()).top).toBeLessThan(10);
});

// On such a list, going past either end shook the page: the grid set the page's scroll on every scroll event, against
// the browser's own bounce. It only does when its window of the list has to move.
test('the grid: scrolling a very long list leaves the page\'s scroll to the browser', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-chromium', 'a mouse wheel; the same code everywhere');
  const total = 3_000_000;
  await login(page);
  await page.route('**/api/search?*', async (r) => {
    const j = await (await r.fetch()).json();
    await r.fulfill({ json: { ...j, total, comics: total } });
  });
  await page.route('**/api/results/*', async (r) => {
    const u = new URL(r.request().url());
    const offset = Number(u.searchParams.get('offset'));
    const limit = Number(u.searchParams.get('limit'));
    await r.fulfill({ json: { total, offset, ids: Array.from({ length: Math.min(limit, total - offset) }, (_, i) => 5_000_000 + offset + i) } });
  });
  await page.goto('/');
  await page.locator('.sizer > .tile').first().waitFor();
  // Counts the writes to the page's scroll.
  await page.evaluate(() => {
    const el = document.querySelector('.sizer')!.parentElement!;
    const d = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')!;
    (window as any).writes = 0;
    Object.defineProperty(el, 'scrollTop', {
      configurable: true,
      get() {
        return d.get!.call(el);
      },
      set(v) {
        (window as any).writes++;
        d.set!.call(el, v);
      },
    });
  });
  const box = (await page.locator('.sizer').boundingBox())!;
  await page.mouse.move(box.x + 200, 400);
  for (let i = 0; i < 8; i++) {
    await page.mouse.wheel(0, 600);
    await page.waitForTimeout(60);
  }
  await expect.poll(() => page.evaluate(() => document.querySelector('.sizer')!.parentElement!.scrollTop)).toBeGreaterThan(1000);
  expect(await page.evaluate(() => (window as any).writes)).toBe(0);
});

// NixOS: Vitrine can't update itself there. Settings says how, by what installs it.
test('updates on NixOS: how to update, by hand or by the timer; the button when it is set up', async ({ page }) => {
  let state = { current: 'v1.0.1', latest: 'v9.9.9', page: '', newer: true, checked_at: Date.now(), error: '', check: true, can_update: false, managed_by: 'nixos', updating: '', update_error: '', changelog: '' };
  await page.route('**/api/update', (r) => r.fulfill({ json: state }));
  await page.goto('/settings/updates');
  await expect(page.getByText('nix flake update vitrine, then nixos-rebuild switch')).toBeVisible();
  await expect(page.getByText('docker compose')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Update to v9.9.9' })).toHaveCount(0);
  state = { ...state, managed_by: 'nixos-auto' };
  await page.reload();
  await expect(page.getByText('Your system installs it by itself')).toBeVisible();
  state = { ...state, managed_by: 'nixos', can_update: true };
  await page.reload();
  await expect(page.getByRole('button', { name: 'Update to v9.9.9' })).toBeVisible();
});

// A saved search with a short name: the thumbnails didn't reach the side of the card. The tile's button is centered
// like every button, so its one column was only as wide as what's in it.
test('saved searches: a short name, and the pictures still fill the tile', async ({ page }) => {
  // (a tall picture: a wide one's height alone made the column wide enough. In a cell of another shape it's cropped,
  // never stretched: each thumbnail keeps its aspect ratio)
  const dot = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="5" height="20"><rect width="5" height="20" fill="red"/></svg>')}`;
  await login(page);
  await page.route('**/api/saved*', (r) =>
    r.request().method() === 'GET' ? r.fulfill({ json: { saved: [{ id: 905, name: 'sky', query: 'blue_sky', sort: '', count: 4 }] } }) : r.continue(),
  );
  await page.route('**/api/saved/looks*', (r) =>
    r.fulfill({ json: { saved: { 905: { pics: [1, 2, 3].map((id) => ({ id, thumb: dot })) } }, groups: [] } }),
  );
  await page.goto('/');
  await page.getByRole('button', { name: /^Saved searches/ }).click();
  const panel = page.getByRole('dialog', { name: 'Saved searches' });
  const tile = panel.locator('li.tile', { hasText: 'sky' });
  await expect(tile.locator('.mosaic img')).toHaveCount(3);
  await panel.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
  // (layout sizes: not the tile's own animation)
  const widths = await tile.evaluate((el) => ({ tile: el.clientWidth, pics: el.querySelector<HTMLElement>('.pics')!.offsetWidth, foot: el.querySelector<HTMLElement>('.foot')!.offsetWidth }));
  expect(Math.abs(widths.pics - widths.tile)).toBeLessThanOrEqual(1);
  expect(Math.abs(widths.foot - widths.tile)).toBeLessThanOrEqual(1);
  for (const img of await tile.locator('.mosaic img').all()) {
    const pic = await img.evaluate((el: HTMLImageElement) => ({ fit: getComputedStyle(el).objectFit, natural: el.naturalWidth / el.naturalHeight, box: el.clientWidth / el.clientHeight }));
    expect(pic.fit).toBe('cover');
    expect(pic.natural).toBe(0.25);
    expect(pic.box).toBeGreaterThan(0.25); // (so cover really is cropping here, and the picture itself keeps its 1:4)
  }
});

test('comics: a comic\'s menu subscribes to its gallery (the dialog at Subscribe), then says Subscribed and leads to it', async ({ page }) => {
  test.skip(isPhone(page), 'a mouse');
  const comic = { id: 7, title: 'Ongoing comic', site: 'test-down', url: 'https://example.test/g/7/', pages: 10, have: 10, created_at: 1, updated_at: 1, read_page: 0, tags: [], cover_w: 700, cover_h: 1000 };
  await page.route('**/api/search?*scope=comics*', (r) => r.fulfill({ json: { result: 'r', total: 1, comics: 1, ids: [7], took_ms: 1, now: 1, unknown: [], seed: 0, shapes: '' } }));
  await page.route('**/api/comics/info?*', (r) => r.fulfill({ json: { comics: [comic] } }));
  await page.route('**/api/downloads?sites=1', (r) => r.fulfill({ json: { sites: ['test-down'], groups: [] } }));
  const posted: { site: string; query: string; label: string }[] = [];
  await page.route('**/api/subscriptions', (r) => {
    if (r.request().method() !== 'POST') return r.fallback();
    posted.push(r.request().postDataJSON());
    return r.fulfill({ json: { id: 42, site: 'test-down', query: comic.url, interval: 604800 } });
  });
  await page.goto('/comics');
  const tile = page.getByRole('button', { name: 'Ongoing comic', exact: true });
  await tile.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Subscribe' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('tab', { name: 'Subscribe' })).toHaveAttribute('aria-selected', 'true');
  await dialog.getByRole('button', { name: 'Subscribe' }).click();
  await expect.poll(() => posted.length).toBe(1);
  expect(posted[0]).toMatchObject({ site: 'test-down', query: comic.url, label: 'Ongoing comic' });
  // Subscribed now: the menu leads to the subscription on Downloads.
  await tile.click({ button: 'right' });
  await expect(page.getByRole('menuitem', { name: 'Subscribe', exact: true })).toHaveCount(0);
  await page.getByRole('menuitem', { name: 'Subscribed' }).click();
  await expect(page).toHaveURL(/\/downloads/);
});

test('phone: a dialog taller than what\'s above the keyboard (a site\'s login) scrolls in place, all of it above the keyboard', async ({ page }) => {
  test.skip(!isPhone(page), 'phones');
  await page.goto('/settings/sites');
  await rowMenu(page, 'test-auth.invalid', 'Log in');
  const dialog = page.getByRole('dialog', { name: 'Log in to test-auth.invalid' });
  await expect(dialog).toBeVisible();
  const kb = await safariKeyboard(page, 380); // (an iPhone's keyboard with its suggestions)
  const height = page.viewportSize()!.height;
  await expect.poll(async () => Math.round((await dialog.boundingBox())!.y + (await dialog.boundingBox())!.height)).toBeLessThanOrEqual(height - kb);
  const body = dialog.locator('.body');
  expect(await body.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true); // (taller than the room: its content scrolls)
  // Its last row (Save) scrolls into the dialog's own visible part - not under the keyboard.
  const save = dialog.getByRole('button', { name: 'Save' });
  await save.scrollIntoViewIfNeeded();
  const box = (await dialog.boundingBox())!;
  const b = (await save.boundingBox())!;
  expect(b.y + b.height).toBeLessThanOrEqual(box.y + box.height + 1);
  expect(b.y).toBeGreaterThanOrEqual(box.y - 1);
  // The heading and close button stay in view (only the content scrolled).
  expect(await body.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  const head = (await dialog.getByRole('heading').boundingBox())!;
  expect(head.y).toBeGreaterThanOrEqual(box.y);
  await expect(dialog.getByRole('button', { name: 'Close' })).toBeInViewport();
});

test('search bar: with its suggestions open, a press elsewhere only closes them; the bar\'s own buttons still work', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('.tile img.in').first()).toBeVisible();
  const box = page.locator('.field input[role="combobox"]');
  const list = page.getByRole('listbox');
  await box.click();
  await box.pressSequentially('blue');
  await expect(list).toBeVisible();
  // A file pressed: the list closes, the file doesn't open. (Its tiles take no pointer meanwhile - menuOpen: pressed
  // where it is, as a hand would.)
  const tile = page.locator('.tile').nth(2);
  const tb = (await tile.boundingBox())!;
  await page.mouse.click(tb.x + tb.width / 2, tb.y + tb.height / 2);
  await expect(list).toHaveCount(0);
  await page.waitForTimeout(400);
  await expect(page.locator('.viewer')).toHaveCount(0);
  await expect(box).not.toBeFocused();
  // Pressed again: it opens.
  await tile.click();
  await expect(page.locator('.viewer')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(page.locator('.viewer')).toHaveCount(0);
  // The bar's own buttons (Filters) work at once, the list open or not.
  await box.click();
  await box.fill('');
  await box.pressSequentially('blue');
  await expect(list).toBeVisible();
  await page.getByRole('button', { name: 'Filters', exact: true }).click();
  await expect(page.getByRole('button', { name: /^Sort by/ })).toBeVisible();
});

test('phone: the home-screen app\'s keyboard (the page itself shrinks) - a dialog keeps clear of iOS\'s form bar too', async ({ page }) => {
  test.skip(!isPhone(page), 'phones');
  await page.goto('/settings/sites');
  await rowMenu(page, 'test-auth.invalid', 'Log in');
  const dialog = page.getByRole('dialog', { name: 'Log in to test-auth.invalid' });
  await expect(dialog).toBeVisible();
  const vp = page.viewportSize()!;
  // A box focused, then the page made shorter by the keyboard (as iOS's home-screen app does): --kb is only the bar.
  await dialog.getByLabel('test-auth.invalid API key').focus();
  const kbH = 336;
  await page.setViewportSize({ width: vp.width, height: vp.height - kbH });
  const h = vp.height - kbH;
  await expect.poll(() => page.evaluate(() => document.documentElement.style.getPropertyValue('--kb'))).toBe('60px');
  await expect.poll(async () => Math.round((await dialog.boundingBox())!.y + (await dialog.boundingBox())!.height)).toBeLessThanOrEqual(h - 60);
  const save = dialog.getByRole('button', { name: 'Save' });
  await save.scrollIntoViewIfNeeded();
  const b = (await save.boundingBox())!;
  expect(b.y + b.height).toBeLessThanOrEqual(h - 60);
  // The keyboard gone (no box focused, the page tall again): no room kept.
  await page.setViewportSize(vp);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await expect.poll(() => page.evaluate(() => document.documentElement.style.getPropertyValue('--kb'))).toBe('0px');
});

test('grid: a picked tile\'s band is as wide on every side, tall tile or wide', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('vitrine.gridLayout', JSON.stringify('masonry'))); // (tiles in their files' shapes)
  await page.goto('/');
  await expect(page.locator('.tile img.in').first()).toBeVisible();
  // The tallest and the widest tile in view, picked (Ctrl-click; on a phone, select mode from a long press, then taps).
  const ids = await page.evaluate(() => {
    const seen = [...document.querySelectorAll<HTMLElement>('.tile')].filter((t) => {
      const r = t.getBoundingClientRect();
      return r.top >= 0 && r.bottom <= innerHeight && t.querySelector('img.in');
    });
    const shape = (t: HTMLElement) => t.offsetHeight / t.offsetWidth;
    seen.sort((x, y) => shape(y) - shape(x));
    return [seen[0], seen[seen.length - 1]].map((t) => t.dataset.i!);
  });
  for (const i of ids) await page.locator(`.tile[data-i="${i}"]`).click({ modifiers: ['Control'] });
  await page.waitForTimeout(400);
  const bands = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('.tile.selected')].map((t) => {
      const a = t.getBoundingClientRect();
      const b = t.querySelector('.fit img')!.getBoundingClientRect(); // (the picture as drawn)
      return { shape: a.height / a.width, sides: [b.left - a.left, a.right - b.right, b.top - a.top, a.bottom - b.bottom].map((v) => Math.round(v * 10) / 10) };
    }),
  );
  expect(bands.length).toBeGreaterThan(1);
  expect(bands.some((b) => b.shape > 1.1) || bands.some((b) => b.shape < 0.9)).toBe(true); // (not all square)
  for (const b of bands) expect(Math.max(...b.sides) - Math.min(...b.sides), JSON.stringify(b)).toBeLessThanOrEqual(0.5);
});

test('downloads: a queue card\'s state and arrow sit at its right edge; a long search slides on one line, all of it open', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' }); // (measured at rest: a sliding line moves)
  const base = { site: 'safebooru', max_posts: 0, site_total: 0, handled: 0, downloaded: 0, already: 0, deleted: 0, skipped: 0, blacklisted: 0, failed: 0, created_at: Date.now(), state: 'queued' };
  const mine = [
    { ...base, id: 99501, query: 'sky', position: 1 },
    { ...base, id: 99502, query: 'blue_sky landscape some_artist', position: 2 },
    { ...base, id: 99503, query: '( blue_sky ~ landscape ~ sunset ~ mountains ~ river ~ lake ~ forest ~ meadow ~ clouds ~ night_sky ) some_artist_with_a_long_name another_artist_with_a_long_name -rating:explicit -low_quality', position: 3 },
  ];
  await page.route('**/api/downloads', async (r) => {
    const res = await r.fetch();
    const body = await res.json();
    body.searches = [...body.searches.filter((s: { state: string }) => s.state !== 'queued' && s.state !== 'running'), ...mine];
    await r.fulfill({ response: res, json: body });
  });
  await page.goto('/downloads?focus=dl:99503');
  // The first three cards are visible even when folded. Wait for focus to
  // unfold the stack before comparing their unscaled right edges.
  for (const s of mine) await expect(page.locator(`.queue-site .stack.open [data-dl="${s.id}"]`)).toBeVisible();
  const lines = await page.evaluate((ids) =>
    ids.map((id) => {
      const card = document.querySelector(`[data-dl="${id}"]`)!;
      const r = (sel: string) => card.querySelector(sel)!.getBoundingClientRect();
      const name = card.querySelector<HTMLElement>('.qname')!;
      // (where its first letter is drawn: at its start, not the middle of a long search centered in the button)
      const range = document.createRange();
      const text = name.firstElementChild!.firstChild!; // (the marquee's line)
      range.setStart(text, 0);
      range.setEnd(text, 1);
      const first = range.getBoundingClientRect().left;
      return { id, card: r('.qhead'), name: r('.qname'), chip: r('.qtoggle .state'), chev: r('.qtoggle .chev'), cut: name.scrollWidth > name.clientWidth, first };
    }), mine.map((s) => s.id));
  const right = lines[0].chev.right;
  for (const l of lines) {
    const at = JSON.stringify({ id: l.id, name: l.name.right, chip: [l.chip.left, l.chip.right], chev: [l.chev.left, l.chev.right], card: l.card.right });
    expect(Math.abs(l.chev.right - right), at).toBeLessThanOrEqual(1); // (the arrow: at the same place on every card)
    expect(l.chev.right, at).toBeLessThanOrEqual(l.card.right); // (inside the card)
    expect(l.chip.right, at).toBeLessThanOrEqual(l.chev.left); // (the state before the arrow)
    expect(l.name.right, at).toBeLessThanOrEqual(l.chip.left); // (the search before the state)
    expect(Math.abs(l.first - l.name.left), at).toBeLessThanOrEqual(2); // (its start shown)
  }
  expect(lines[2].cut).toBe(true); // (the long search: on one line, longer than it)
  expect(lines[0].cut).toBe(false);
  // The app's sliding line (lib/marquee) where it's too long.
  await expect(page.locator('[data-dl="99503"] .qname')).toHaveClass(/\bmarquee\b/);
  await expect(page.locator('[data-dl="99503"] .qname')).toHaveClass(/\blong\b/);
  await expect(page.locator('[data-dl="99501"] .qname')).not.toHaveClass(/\blong\b/);
  // Opened: all of it, on several lines; the state and the arrow still at the right, beside its first line.
  const long = page.locator('[data-dl="99503"]');
  await long.locator('.qtoggle').click();
  await expect(long.locator('.qname')).not.toHaveClass(/\bmarquee\b/);
  const open = await long.evaluate((card) => {
    const name = card.querySelector<HTMLElement>('.qname')!;
    const n = name.getBoundingClientRect();
    const c = card.querySelector('.qtoggle .chev')!.getBoundingClientRect();
    return { lines: n.height / parseFloat(getComputedStyle(name).lineHeight), cut: name.scrollWidth > name.clientWidth, chevRight: c.right, chevTop: c.top, nameTop: n.top };
  });
  expect(open.lines, JSON.stringify(open)).toBeGreaterThan(1.5);
  expect(open.cut).toBe(false);
  expect(Math.abs(open.chevRight - right)).toBeLessThanOrEqual(1);
  expect(open.chevTop - open.nameTop).toBeLessThan(20); // (beside its first line, not halfway down the search)
});

test('grid: the hover card\'s pictures fill it exactly - the bigger copy lands where the thumbnail was', async ({ page }) => {
  test.skip(isPhone(page), 'a mouse');
  await page.addInitScript(() => localStorage.setItem('vitrine.gridLayout', JSON.stringify('masonry')));
  await page.goto('/?q=system:type%3Dimage');
  await expect(page.locator('.tile img.in').first()).toBeVisible();
  for (let n = 0; n < 4; n++) {
    await page.mouse.move(2, 700);
    await page.waitForTimeout(300);
    await page.locator('.tile').nth(n).hover();
    const card = page.locator('.tile.zoomed');
    await expect(card.locator('.zoom-media.ready')).toHaveCount(1);
    const got = await card.evaluate((el) => {
      const pics = [...el.querySelectorAll<HTMLImageElement>('.fit > img')];
      return {
        w: el.offsetWidth,
        h: el.offsetHeight,
        fits: pics.map((p) => getComputedStyle(p).objectFit),
        shapes: pics.map((p) => p.naturalWidth / p.naturalHeight),
      };
    });
    // Filled, not covered: no fraction of a pixel cropped off either picture (each was snapped its own way: a jump).
    expect(got.fits.length, JSON.stringify(got)).toBe(2);
    for (const f of got.fits) expect(f, JSON.stringify(got)).toBe('fill');
    // ... and the card is the picture's shape to within a pixel, so filling it stretches nothing you'd see.
    for (const a of got.shapes) expect(Math.abs(got.h * a - got.w), JSON.stringify(got)).toBeLessThanOrEqual(1.5);
  }
});

test('grid: the hover card has the tile\'s color behind its picture (see-through pictures don\'t show the tiles under it)', async ({ page }) => {
  test.skip(isPhone(page), 'a mouse');
  await page.goto('/');
  await expect(page.locator('.tile img.in').first()).toBeVisible();
  await page.locator('.tile').nth(1).hover();
  const card = page.locator('.tile.zoomed');
  await expect(card).toHaveCount(1);
  const got = await card.evaluate((el) => {
    const face = el.querySelector('.face')!;
    const under = getComputedStyle(face, '::before');
    const probe = document.createElement('span');
    probe.style.background = 'var(--surface0)';
    document.body.append(probe);
    const tile = getComputedStyle(probe).backgroundColor;
    probe.remove();
    // (what's drawn at the card's middle is its picture, not the background over it)
    const r = el.getBoundingClientRect();
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return { color: under.backgroundColor, tile, inset: under.inset, picture: !!top?.closest('.tile.zoomed') && top?.tagName };
  });
  expect(got.color, JSON.stringify(got)).toBe(got.tile);
  expect(got.inset).toBe('1px');
});

test('grid: back from the viewer, the box under the picture fades back in with its overlays - not at once', async ({ page }) => {
  test.skip(isPhone(page), 'one layout is enough');
  await page.addInitScript(() => localStorage.setItem('vitrine.gridLayout', JSON.stringify('masonry')));
  await page.goto('/?q=system:type%3Dimage');
  await expect(page.locator('.tile img.in').first()).toBeVisible();
  const t = page.locator('.tile').nth(2);
  await t.click();
  await expect(page.locator('.viewer')).toHaveCount(1);
  // While it's open: its place is a hole in the page's color (no grey box where the picture was).
  await expect(page.locator('.hole')).toHaveCount(1);
  // Keep the pointer off the returning tile so its hover preview can't take over.
  await page.mouse.move(2, 2);
  // Capture the actual animation in the page. Polling for a transient class can
  // miss the entire 300 ms fade between two Playwright checks.
  const fade = await page.evaluateHandle(() => {
    const state = { started: false };
    document.addEventListener('animationstart', (event) => {
      if (event.animationName.includes('hole-out') && event.target instanceof Element && event.target.matches('.hole.leaving')) {
        state.started = true;
      }
    });
    return state;
  });
  await page.keyboard.press('Escape');
  await expect.poll(() => fade.evaluate((state) => state.started)).toBe(true);
  await fade.dispose();
  // ... then it's gone.
  await expect(page.locator('.hole')).toHaveCount(0);
});

test('downloads queue: All / Downloads / Checks; a download that made way names its check; ordered by file count (counted first, no grips)', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript(() => {
    localStorage.setItem('vitrine.queueKind', JSON.stringify('all'));
    localStorage.setItem('vitrine.queueSort', JSON.stringify('queue'));
  });
  const base = { site: 'safebooru', max_posts: 0, handled: 0, downloaded: 0, already: 0, deleted: 0, skipped: 0, blacklisted: 0, failed: 0, created_at: Date.now() };
  const mine = [
    { ...base, id: 99601, query: 'some_artist', state: 'running', position: 1, site_total: 40, subscription_id: 1 },
    { ...base, id: 99602, query: 'blue_sky', state: 'queued', position: 2, site_total: 120, handled: 30, downloaded: 30 },
    { ...base, id: 99603, query: 'landscape', state: 'queued', position: 3, site_total: 900 },
    { ...base, id: 99604, query: 'sunset', state: 'queued', position: 4, site_total: 15 },
    { ...base, id: 99605, query: 'river', state: 'queued', position: 5, site_total: -1 },
  ];
  await page.route('**/api/downloads', async (r) => {
    const res = await r.fetch();
    const body = await res.json();
    body.searches = [...body.searches.filter((s: { state: string }) => s.state !== 'queued' && s.state !== 'running' && s.state !== 'paused'), ...mine];
    await r.fulfill({ response: res, json: body });
  });
  const counted: number[][] = [];
  await page.route('**/api/downloads/count', (r) => {
    counted.push(r.request().postDataJSON().ids);
    return r.fulfill({ json: { counting: 1 } });
  });
  await page.goto('/downloads?focus=dl:99603');
  const card = (id: number) => page.locator(`[data-dl="${id}"]`);
  await expect(card(99605)).toBeVisible();
  const kinds = page.getByRole('group', { name: 'Show' });
  await expect(kinds.getByRole('button', { name: /^All/ })).toContainText('5');
  await expect(kinds.getByRole('button', { name: /^Downloads/ })).toContainText('4');
  await expect(kinds.getByRole('button', { name: /^Checks/ })).toContainText('1');

  // The download that made way names the check; tapped, the check is shown and lit.
  const chip = card(99602).locator('.madeway');
  await expect(chip).toHaveText("After some_artist's check");
  await kinds.getByRole('button', { name: /^Downloads/ }).click();
  await expect(card(99601)).toHaveCount(0);
  await chip.click();
  await expect(kinds.getByRole('button', { name: /^All/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(card(99601)).toHaveClass(/flash/);
  await kinds.getByRole('button', { name: /^Checks/ }).click();
  await expect(card(99602)).toHaveCount(0);
  await expect(card(99601)).toBeVisible();
  await kinds.getByRole('button', { name: /^All/ }).click();

  // Queue order: grips. File count, most first: the one not counted is asked for, the cards ordered, no grips.
  const order = () => page.locator('.queue-site [data-dl]').evaluateAll((els) =>
    els.map((e) => ({ id: Number((e as HTMLElement).dataset.dl), y: e.getBoundingClientRect().top })).sort((a, b) => a.y - b.y).map((x) => x.id));
  await expect(card(99603).locator('.grip')).toBeEnabled();
  const sortBy = async (name: string) => {
    await page.getByRole('button', { name: 'Order the queue' }).click();
    await page.getByRole('option', { name }).click();
  };
  await sortBy('File count - most first');
  // (the server runs the queue so: a shared setting)
  const serverSort = () => page.evaluate(async () => (await (await fetch('/api/settings')).json()).queueSort);
  await expect.poll(serverSort).toBe('files');
  await expect(page.getByText('One queue per site, top first: by file count on the site.')).toBeVisible();
  await expect.poll(() => counted.flat()).toEqual([99605]);
  await expect(card(99605).locator('.qcount')).toHaveText('Counting…'); // (asked: counting, not "not counted yet")
  await expect.poll(order).toEqual([99601, 99603, 99602, 99604, 99605]); // (the running one first; not counted last)
  await expect(card(99603).locator('.qcount')).toHaveText('900 on the site');
  await expect(card(99603).locator('.grip')).toBeDisabled();
  await expect(card(99603).locator('.grip')).toHaveCSS('opacity', '0');
  // (the hover fill - the header's - reaches the card's left edge once the grip has folded away)
  await expect
    .poll(() =>
      card(99603).evaluate((el) => Math.round(el.querySelector('.qhead')!.getBoundingClientRect().left - el.getBoundingClientRect().left))
    )
    .toBe(0);
  await sortBy('File count - fewest first');
  await expect.poll(order).toEqual([99601, 99604, 99602, 99603, 99605]);
  await sortBy('Queue order');
  await expect.poll(serverSort).toBe('queue');
  await expect.poll(order).toEqual([99601, 99602, 99603, 99604, 99605]);
  await expect(card(99603).locator('.grip')).toBeEnabled();
  await expect(card(99603).locator('.qcount')).toHaveCount(0);
});

// 2026-11-17: the chip of a download that made way for a check didn't animate in and out cleanly and spanned the card's
// whole width for a moment on opening, and the query line shifted up when a card opened. (While something in the card's
// head opens or closes, the head is a flex column for a moment: the chip lost its justify-self there; the search sat
// centered beside the state when closed, at the top when open.)
test('downloads: opening a card - the made-way chip keeps its width and the search its place', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('vitrine.queueKind', JSON.stringify('all'));
    localStorage.setItem('vitrine.queueSort', JSON.stringify('queue'));
  });
  const base = { site: 'safebooru', max_posts: 0, handled: 0, downloaded: 0, already: 0, deleted: 0, skipped: 0, blacklisted: 0, failed: 0, created_at: Date.now() };
  const mine = [
    { ...base, id: 99701, query: 'some_artist', state: 'running', position: 1, site_total: 40, subscription_id: 1 },
    { ...base, id: 99702, query: 'blue_sky', state: 'queued', position: 2, site_total: 120, handled: 30, downloaded: 30 },
  ];
  await page.route('**/api/downloads', async (r) => {
    const res = await r.fetch();
    const body = await res.json();
    body.searches = [...body.searches.filter((s: { state: string }) => s.state !== 'queued' && s.state !== 'running' && s.state !== 'paused'), ...mine];
    await r.fulfill({ response: res, json: body });
  });
  await page.goto('/downloads?focus=dl:99702');
  const card = page.locator('[data-dl="99702"]');
  const chip = card.locator('.madeway');
  await expect(chip).toHaveText("After some_artist's check");
  await page.waitForTimeout(400); // (settled)
  const name = card.locator('.qname');
  const top = async () => (await name.boundingBox())!.y - (await card.boundingBox())!.y;
  const closedTop = await top();
  const width = (await chip.boundingBox())!.width;
  // Watched every frame while it opens.
  await chip.evaluate((el) => {
    const w = window as unknown as { widest: number; frames: number };
    w.widest = 0;
    w.frames = 0;
    const look = () => {
      w.widest = Math.max(w.widest, el.getBoundingClientRect().width);
      if (++w.frames < 40) requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  });
  await card.locator('.qtoggle').click();
  await expect(card.locator('.qbody')).toBeVisible();
  await page.waitForTimeout(800);
  const widest = await page.evaluate(() => (window as unknown as { widest: number }).widest);
  expect(widest, 'the chip at its widest while the card opened').toBeLessThan(width + 2);
  expect(Math.abs((await top()) - closedTop), 'the search moved as the card opened').toBeLessThan(1);
});

test('grid: while a menu is open the tiles take no hover and no press - a click off it only closes it', async ({ page }) => {
  test.skip(isPhone(page), 'a mouse');
  await page.goto('/?q=system:type%3Dimage');
  await expect(page.locator('.tile img.in').first()).toBeVisible();
  const card = page.locator('.tile.zoomed');
  const viewer = page.locator('.viewer');
  const hoverTile = async (n: number) => {
    await page.mouse.move(2, 700);
    const b = (await page.locator('.tile').nth(n).boundingBox())!;
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 4 });
    await page.waitForTimeout(400);
  };
  // The filter menu (pressOutside): no card on hover; a click on a tile closes it and nothing else.
  await page.getByRole('button', { name: 'Filters', exact: true }).click();
  await expect(page.getByRole('button', { name: /^Sort by/ })).toBeVisible();
  await hoverTile(1);
  await expect(card).toHaveCount(0);
  await page.locator('.tile').nth(1).click({ force: true });
  await expect(page.getByRole('button', { name: /^Sort by/ })).toHaveCount(0);
  await page.waitForTimeout(400);
  await expect(viewer).toHaveCount(0);
  // Closed: hovering zooms again.
  await hoverTile(2);
  await expect(card).toHaveCount(1);
  await page.mouse.move(2, 700);
  await expect(card).toHaveCount(0);
  // A tile's own menu (a backdrop): a click on another tile closes it, the viewer doesn't open.
  await page.locator('.tile').nth(0).click({ button: 'right' });
  await expect(page.getByRole('menu')).toBeVisible();
  await hoverTile(3);
  await expect(card).toHaveCount(0);
  await page.mouse.down();
  await page.mouse.up();
  await expect(page.getByRole('menu')).toHaveCount(0);
  await page.waitForTimeout(400);
  await expect(viewer).toHaveCount(0);
  // A dropdown (Sort by, in the filter menu's page): the same.
  await page.getByRole('button', { name: 'Filters', exact: true }).click();
  await page.getByRole('button', { name: /^Sort by/ }).click();
  await hoverTile(2);
  await expect(card).toHaveCount(0);
});

test('downloads: a one-post download that downloaded nothing can be run again anyway', async ({ page }) => {
  const base = { site: 'safebooru', max_posts: 0, site_total: 1, handled: 1, downloaded: 0, already: 0, deleted: 0, skipped: 0, blacklisted: 0, failed: 0, created_at: Date.now(), finished_at: Date.now(), state: 'done', position: 0 };
  const mine = [
    { ...base, id: 99701, query: 'id:739747', already: 1 },
    { ...base, id: 99702, query: 'id:5', downloaded: 1 },
  ];
  await page.route('**/api/downloads', async (r) => {
    const res = await r.fetch();
    const body = await res.json();
    body.searches = [...body.searches, ...mine];
    await r.fulfill({ response: res, json: body });
  });
  const asked: string[] = [];
  await page.route('**/api/downloads/*/anyway', (r) => {
    asked.push(new URL(r.request().url()).pathname);
    return r.fulfill({ json: { id: 99799 } });
  });
  await page.goto('/downloads?focus=dl:99701');
  const skipped = page.locator('[data-dl="99701"]');
  await expect(skipped).toBeVisible();
  await expect(page.locator('[data-dl="99702"] .anyway')).toHaveCount(0); // (it downloaded: nothing to take anyway)
  await skipped.getByRole('button', { name: 'Download anyway' }).click();
  await expect.poll(() => asked).toEqual(['/api/downloads/99701/anyway']);
  await expect(page.locator('.toast', { hasText: 'anyway' })).toBeVisible();
});

test('subscriptions: pick several as tags are picked (hold one, tap more; the round button\'s card) - move to a new or no group, pause, unsubscribe', async ({ page }) => {
  test.skip(test.info().project.name === 'desktop-chromium', 'subscriptions are on the server: the phone and one desktop');
  await page.goto('/downloads');
  const tag = test.info().project.name.replace(/\W/g, '');
  const ids: number[] = await page.evaluate(async (tag) => {
    // First checks change the default "next" order while the pointer is down.
    localStorage.setItem('vitrine.subSort', 'name');
    const out: number[] = [];
    for (const q of ['bulk_a', 'bulk_b', 'bulk_c'])
      out.push((await (await fetch('/api/subscriptions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ site: 'test-down', query: q + '_' + tag, interval: 604800, initial_max: 0 }) })).json()).id);
    return out;
  }, tag);
  await page.reload();
  await dlTab(page, 'Subscriptions');
  const card = page.locator('section.card', { has: page.getByRole('heading', { name: 'Subscriptions' }) });
  const row = (q: string) => card.locator('li[data-sub]', { hasText: `${q}_${tag}` });
  const fab = (n: number) => page.getByRole('button', { name: n === 1 ? 'Use the picked subscription' : `Use the ${n} picked subscriptions` });
  const menu = () => page.getByRole('dialog', { name: /subscriptions? picked/ });
  // Pressing and holding one starts picking with it (as a tag in the details); taps pick more.
  const hold = async (q: string) => {
    // Let Playwright check that the target is stable and receives the press.
    await row(q).locator('.facts').click({ delay: 650 });
    await expect(row(q)).toHaveClass(/picked/);
  };
  const pick = async (...qs: string[]) => {
    await hold(qs[0]);
    for (const q of qs.slice(1)) await card.getByRole('button', { name: `Select ${q}_${tag}` }).click();
    await expect(fab(qs.length)).toBeVisible();
  };
  await pick('bulk_a', 'bulk_b');
  // Each card has its round check while picking - filled when picked - first on its first line.
  await expect(row('bulk_a').locator('.pick-check.on')).toBeVisible();
  await expect(row('bulk_c').locator('.pick-check:not(.on)')).toBeVisible();
  await page.waitForTimeout(300); // (grown in)
  const dot = (await row('bulk_a').locator('.pick-check').boundingBox())!;
  const ring = (await row('bulk_a').locator('.ring').boundingBox())!;
  expect(dot.x + dot.width).toBeLessThanOrEqual(ring.x);
  await page.screenshot({ path: test.info().outputPath('picked.png') });
  // Unpicking in the card; the last one off ends picking.
  await fab(2).click();
  await expect(menu()).toHaveAccessibleName('2 subscriptions picked');
  await page.waitForTimeout(500); // (the sheet in)
  await page.screenshot({ path: test.info().outputPath('card.png') });
  await menu().getByRole('button', { name: `Unpick bulk_b_${tag}` }).click();
  await expect(menu()).toHaveAccessibleName('1 subscription picked');
  await menu().getByRole('button', { name: `Unpick bulk_a_${tag}` }).click();
  await expect(fab(1)).toHaveCount(0);
  await expect(row('bulk_a')).not.toHaveClass(/picked/);
  // Into a new group (made on their site).
  const name = 'Bulk ' + tag;
  await pick('bulk_a', 'bulk_b');
  await fab(2).click();
  await menu().getByRole('button', { name: /New group…/ }).click();
  await page.getByRole('dialog').getByRole('textbox').fill(name);
  await page.getByRole('dialog').getByRole('button', { name: 'Create and move' }).click();
  await expect(page.getByText(`Moved 2 subscriptions to ${name}`)).toBeVisible();
  await expect(fab(2)).toHaveCount(0);
  const group = card.getByRole('region', { name: 'Group ' + name });
  await expect(group.locator('.count')).toHaveText('2');
  // The corner icon starts picking too; a group's check picks all of it; out of the group again.
  await card.getByRole('button', { name: 'Select subscriptions' }).click();
  await group.getByRole('button', { name: 'Select all in ' + name }).click();
  await fab(2).click();
  await menu().getByRole('button', { name: /No group/ }).click();
  await expect(page.getByText('2 subscriptions are in no group now')).toBeVisible();
  // Pause, then unsubscribe, all three.
  await pick('bulk_a', 'bulk_b', 'bulk_c');
  await fab(3).click();
  await menu().getByRole('button', { name: /^Pause/ }).click();
  await expect(page.getByText('Paused 3 subscriptions')).toBeVisible();
  await pick('bulk_a', 'bulk_b', 'bulk_c');
  await fab(3).click();
  await expect(menu().getByRole('button', { name: /^Resume/ })).toBeVisible();
  await expect(menu().getByRole('button', { name: /^Pause/ })).toHaveCount(0);
  await menu().getByRole('button', { name: /^Unsubscribe/ }).click();
  await page.getByRole('alertdialog', { name: 'Unsubscribe from 3 searches?' }).getByRole('button', { name: 'Unsubscribe' }).click();
  await expect(page.getByText('Unsubscribed from 3 searches')).toBeVisible();
  await expect(card.locator('li .query', { hasText: tag })).toHaveCount(0);
  await page.evaluate(async ({ ids, name }) => {
    for (const id of ids) await fetch(`/api/subscriptions/${id}/remove`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const { groups } = await (await fetch('/api/downloads')).json();
    for (const g of groups ?? []) if (g.name === name) await fetch(`/api/sub-groups/${g.id}/remove`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  }, { ids, name });
});

test('new download from tags: several sites at once - checked beside each, a search box for each, then each site its own way (once, or a subscription with its group)', async ({ page }) => {
  test.skip(test.info().project.name === 'desktop-chromium', 'the phone and one desktop');
  const sent: { site: string; query: string }[] = [];
  const subs: { site: string; query: string; interval: number; group_name?: string }[] = [];
  await page.route('**/api/subscriptions', (r) =>
    r.request().method() === 'POST' ? (subs.push(r.request().postDataJSON()), r.fulfill({ json: { id: 900 + subs.length } })) : r.continue(),
  );
  await page.route('**/api/downloads', (r) =>
    r.request().method() === 'POST' ? (sent.push(r.request().postDataJSON()), r.fulfill({ json: { id: sent.length } })) : r.continue(),
  );
  await page.goto('/?q=blue_sky');
  await page.locator('.tile[data-i="0"]').click();
  await page.getByRole('button', { name: 'Details', exact: true }).click();
  const tags = page.getByRole('region', { name: 'Tags' });
  await tags.getByRole('button', { name: 'blue_sky', exact: true }).click();
  await page.getByRole('menuitem', { name: 'New download' }).click();
  const dlg = newDl(page);
  // A tap on a site still goes on with it alone; its check picks it among others.
  const check = dlg.locator('.pick-row', { hasText: 'safebooru.org' }).getByRole('button', { name: 'Pick several sites' });
  await check.click();
  // Filled at once, still under the pointer (a phone keeps a tapped button "hovered": it showed only after another tap).
  await check.hover(); // (as a phone leaves it)
  await page.waitForTimeout(300); // (its fill fades in)
  expect(await check.evaluate((el) => getComputedStyle(el).backgroundColor)).not.toMatch(/rgba\(0, 0, 0, 0\)|transparent/);
  await expect(dlg.getByText('1 site picked')).toBeVisible();
  await dlg.getByRole('button', { name: 'test-down.invalid', exact: true }).click(); // (picking now: a tap picks)
  await expect(dlg.getByText('2 sites picked')).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('sites.png') });
  await dlg.getByRole('button', { name: 'Next' }).click();
  await expect(dlg.getByRole('heading', { name: 'The search on 2 sites' })).toBeVisible();
  await expect(dlg.getByRole('combobox', { name: 'Search on safebooru.org' })).toHaveValue('blue_sky');
  await expect(dlg.getByRole('combobox', { name: 'Search on test-down.invalid' })).toHaveValue('blue_sky');
  await page.screenshot({ path: test.info().outputPath('searches.png') });
  await dlg.getByRole('button', { name: 'Next' }).click();
  // Each site its own way: safebooru a subscription every day into a new group, test-down once.
  const sb = dlg.getByRole('region', { name: 'safebooru.org' });
  const td = dlg.getByRole('region', { name: 'test-down.invalid' });
  await expect(sb).toBeVisible();
  await expect(td).toBeVisible();
  await expect(dlg.getByRole('button', { name: 'Download 2 searches', exact: true })).toBeVisible(); // (all once: Download)
  await sb.getByRole('tab', { name: 'Subscribe' }).click();
  await expect(dlg.getByRole('button', { name: 'Start 2 searches', exact: true })).toBeVisible(); // (some of each: Start)
  await sb.getByRole('button', { name: 'Repeat on safebooru.org' }).click();
  await page.getByRole('option', { name: 'Every day' }).click();
  await sb.getByRole('button', { name: 'Group on safebooru.org' }).click();
  await page.getByRole('option', { name: 'New group…' }).click();
  await sb.getByRole('textbox', { name: 'New group name on safebooru.org' }).fill('Sky');
  await expect(td.getByRole('tab', { name: 'Once' })).toHaveAttribute('aria-selected', 'true');
  await page.waitForTimeout(300);
  await page.screenshot({ path: test.info().outputPath('how.png') });
  await dlg.getByRole('button', { name: 'Start 2 searches', exact: true }).click();
  await expect.poll(() => sent.map((x) => x.site + ':' + x.query)).toEqual(['test-down:blue_sky']);
  await expect.poll(() => subs.map((x) => `${x.site}:${x.query}:${x.interval}:${x.group_name}`)).toEqual(['safebooru:blue_sky:86400:Sky']);
  await expect(page.getByText(/Started .blue_sky. on safebooru\.org, test-down\.invalid/)).toBeVisible();
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('new download: Together or Separately - a search for each tag (excluded ones in each) on each site, each can be unticked, ones subscribed to already left as they are', async ({ page }) => {
  test.skip(test.info().project.name === 'desktop-chromium', 'the phone and one desktop');
  const sent: { site: string; query: string }[] = [];
  const subs: { site: string; query: string; group_name?: string }[] = [];
  await page.route('**/api/subscriptions', (r) =>
    r.request().method() === 'POST' ? (subs.push(r.request().postDataJSON()), r.fulfill({ json: { id: 900 + subs.length } })) : r.continue(),
  );
  await page.route('**/api/downloads', (r) =>
    r.request().method() === 'POST' ? (sent.push(r.request().postDataJSON()), r.fulfill({ json: { id: sent.length } })) : r.continue(),
  );
  // (subscribed to "cloud -rain" on safebooru already)
  await page.route('**/api/downloads?sites=1', async (r) => {
    const j = await (await r.fetch()).json();
    await r.fulfill({ json: { ...j, subscribed: { safebooru: ['cloud -rain'] } } });
  });
  await page.goto('/?q=' + encodeURIComponent('blue_sky cloud -rain'));
  await openNewDownload(page);
  const dlg = newDl(page);
  await dlg.getByRole('button', { name: /This search/ }).click();
  // Together at first (one search with all of them, as before); Separately: one for each.
  const apart = dlg.getByRole('tablist', { name: 'One search or one for each' });
  await expect(apart.getByRole('tab', { name: 'Together' })).toHaveAttribute('aria-selected', 'true');
  await apart.getByRole('tab', { name: 'Separately' }).click();
  await expect(dlg.getByText('A search for each tag; excluded tags go in every one.')).toBeVisible();
  await dlg.locator('.pick-row', { hasText: 'safebooru.org' }).getByRole('button', { name: 'Pick several sites' }).click();
  await dlg.getByRole('button', { name: 'test-down.invalid', exact: true }).click();
  await page.screenshot({ path: test.info().outputPath('sites.png') });
  await dlg.getByRole('button', { name: 'Next' }).click();
  await page.waitForTimeout(400); // (the page has slid in)
  // Each site's searches, each with its check; the one subscribed to already unticked, and said.
  const sbList = dlg.getByRole('list', { name: 'The searches on safebooru.org' });
  const tdList = dlg.getByRole('list', { name: 'The searches on test-down.invalid' });
  await expect(sbList.getByRole('button')).toHaveText([/^\s*blue_sky -rain\s*$/, /^\s*cloud -rain\s*Subscribed already\s*$/]);
  await expect(sbList.getByRole('button', { name: /cloud -rain/ })).toHaveAttribute('aria-pressed', 'false');
  await expect(tdList.getByRole('button')).toHaveText([/^\s*blue_sky -rain\s*$/, /^\s*cloud -rain\s*$/]);
  await expect(dlg.getByText('1 of 2 searches picked.')).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('searches.png') });
  // Untick one on test-down; tick the subscribed one back on safebooru (it's left as it is when subscribing).
  await tdList.getByRole('button', { name: 'blue_sky -rain' }).click();
  await sbList.getByRole('button', { name: /cloud -rain/ }).click();
  await expect(tdList.getByRole('button', { name: 'blue_sky -rain' })).toHaveAttribute('aria-pressed', 'false');
  // None picked on a site: nothing to start there.
  await tdList.getByRole('button', { name: 'cloud -rain' }).click();
  await expect(dlg.getByText('Pick at least one search.')).toBeVisible();
  await expect(dlg.getByRole('button', { name: 'Next' })).toBeDisabled();
  await tdList.getByRole('button', { name: 'cloud -rain' }).click();
  await dlg.getByRole('button', { name: 'Next' }).click();
  // safebooru: subscriptions, into a new group named after the search at first; test-down: once.
  const sb = dlg.getByRole('region', { name: 'safebooru.org' });
  await expect(sb).toContainText('2 searches');
  await sb.getByRole('tab', { name: 'Subscribe' }).click();
  await expect(sb.getByRole('textbox', { name: 'New group name on safebooru.org' })).toHaveValue('blue_sky · cloud · -rain');
  await page.screenshot({ path: test.info().outputPath('how.png') });
  await dlg.getByRole('button', { name: 'Start 3 searches', exact: true }).click();
  await expect.poll(() => sent.map((x) => x.site + ':' + x.query)).toEqual(['test-down:cloud -rain']);
  await expect.poll(() => subs.map((x) => `${x.site}:${x.query}:${x.group_name}`)).toEqual(['safebooru:blue_sky -rain:blue_sky · cloud · -rain']);
  await expect(page.getByText('1 search was subscribed to already - left as it is')).toBeVisible();
  await expect(page.getByText(/Started .2 searches. on safebooru\.org, test-down\.invalid/)).toBeVisible();
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test("details: the picked tags' card - its chips scroll sideways when they don't fit, soft edges only where more are hidden", async ({ page }) => {
  test.skip(test.info().project.name === 'desktop-chromium', 'the phone and one desktop');
  const names = ['a_rather_long_example_tag', 'one_girl', 'arms_between_legs', 'school_uniform_long', 'blue_sky'];
  await page.route('**/api/files/*/tags', async (r) => {
    const j = await (await r.fetch()).json();
    j.tags = names.map((tag) => ({ tag, origins: ['user'] }));
    await r.fulfill({ json: j });
  });
  await page.goto('/?q=blue_sky');
  await page.locator('.tile[data-i="0"]').click();
  await page.getByRole('button', { name: 'Details', exact: true }).click();
  const tags = page.getByRole('region', { name: 'Tags' });
  await tags.getByRole('button', { name: names[0], exact: true }).waitFor();
  await page.waitForTimeout(500);
  await tags.getByRole('button', { name: names[0], exact: true }).click({ button: 'right' });
  for (const n of names.slice(1)) await tags.getByRole('button', { name: n, exact: true }).click();
  await page.getByRole('button', { name: 'Use the 5 picked tags' }).click();
  const card = page.getByRole('dialog', { name: '5 tags picked' });
  const row = card.getByRole('list', { name: 'Picked tags' });
  const box = card.locator('.chips-box');
  await expect(box).toHaveClass(/fade-r/);
  await expect(box).not.toHaveClass(/fade-l/); // (at its start: nothing hidden before it)
  expect(await row.evaluate((el) => el.scrollWidth > el.clientWidth + 20)).toBe(true);
  await page.screenshot({ path: test.info().outputPath('chips-start.png') });
  await row.evaluate((el) => el.scrollTo({ left: el.scrollWidth }));
  await expect(box).toHaveClass(/fade-l/);
  await expect(box).not.toHaveClass(/fade-r/); // (at its end)
  await page.screenshot({ path: test.info().outputPath('chips-end.png') });
  // A row's long line (all five, OR between them) slides to its end and back by itself, as the app's other long lines.
  const anyLine = card.getByRole('button', { name: /Files with any of them/ }).locator('.sub');
  await expect(anyLine).toHaveClass(/long/);
  await page.waitForTimeout(2500);
  expect(await anyLine.locator('span').evaluate((el) => getComputedStyle(el).transform)).not.toBe('none');
  // The last chip's × still takes it off.
  await card.getByRole('button', { name: 'Unpick blue_sky' }).click();
  await expect(page.getByRole('dialog', { name: '4 tags picked' })).toBeVisible();
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('subscription groups: a long name stays on one line, sliding to its end and back', async ({ page }) => {
  test.skip(test.info().project.name === 'desktop-chromium', 'the phone and one desktop');
  const name = 'Long group name of artists to follow ' + test.info().project.name; // (60 at most)
  await page.goto('/downloads');
  const sub = await page.evaluate(
    (name) =>
      fetch('/api/subscriptions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ site: 'test-down', query: 'long_group_' + name.length, interval: 604800, initial_max: 0, group_name: name }) }).then((r) => r.json()),
    name,
  );
  await page.reload();
  await dlTab(page, 'Subscriptions');
  const title = page.locator('.group-name', { hasText: name });
  await expect(title).toBeVisible();
  await title.scrollIntoViewIfNeeded();
  const phone = test.info().project.name === 'iphone'; // (on a desktop it fits)
  if (phone) await expect(title).toHaveClass(/long/); // (too long: it slides)
  const lineH = await title.evaluate((el) => parseFloat(getComputedStyle(el).lineHeight) || 24);
  expect((await title.boundingBox())!.height).toBeLessThan(lineH * 1.5); // one line
  const head = (await title.locator('xpath=ancestor::button[1]').boundingBox())!;
  expect((await title.boundingBox())!.x + (await title.boundingBox())!.width).toBeLessThanOrEqual(head.x + head.width + 1);
  if (phone) {
    await page.waitForTimeout(2500);
    expect(await title.locator('span').evaluate((el) => getComputedStyle(el).transform)).not.toBe('none'); // moving
  }
  await page.screenshot({ path: test.info().outputPath('long-group.png') });
  await page.evaluate(async (sub) => {
    await fetch(`/api/subscriptions/${sub.id}/remove`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const { groups } = await (await fetch('/api/downloads')).json();
    for (const g of groups ?? []) if (g.id === sub.group_id) await fetch(`/api/sub-groups/${g.id}/remove`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  }, sub);
});

test("subscriptions: a comic's long title stays on one line, sliding to its end and back", async ({ page }) => {
  test.skip(test.info().project.name === 'desktop-chromium', 'the phone and one desktop');
  const label = 'A Rather Long Comic Title That Goes On And On Past The Edge ' + test.info().project.name;
  await page.goto('/downloads');
  const sub = await page.evaluate(
    (label) =>
      fetch('/api/subscriptions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ site: 'test-down', query: 'long_title_' + label.length, interval: 604800, initial_max: 0, label }) }).then((r) => r.json()),
    label,
  );
  await page.reload();
  await dlTab(page, 'Subscriptions');
  const title = page.locator('li[data-sub] .query', { hasText: label });
  await expect(title).toBeVisible();
  await title.scrollIntoViewIfNeeded();
  const lineH = await title.evaluate((el) => parseFloat(getComputedStyle(el).lineHeight) || 24);
  expect((await title.boundingBox())!.height).toBeLessThan(lineH * 1.5); // one line
  if (test.info().project.name === 'iphone') {
    await expect(title).toHaveClass(/long/);
    await page.waitForTimeout(2500);
    expect(await title.locator('span').evaluate((el) => getComputedStyle(el).transform)).not.toBe('none'); // moving
  }
  await page.screenshot({ path: test.info().outputPath('long-title.png') });
  await page.evaluate((id) => fetch(`/api/subscriptions/${id}/remove`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }), sub.id);
});

test("subscriptions: a search's chips are a row a finger scrolls (not inside a button); a tap or Enter still opens the library", async ({ page }) => {
  test.skip(test.info().project.name === 'desktop-chromium', 'the phone and one desktop');
  const tag = 'qchip_row_' + test.info().project.name.replace(/\W/g, '');
  const q = `${tag} creator:some_artist_name series:a_series_name character:a_character general_tag_x another_tag_y`;
  await page.goto('/downloads');
  const sub = await page.evaluate((q) => fetch('/api/subscriptions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ site: 'test-down', query: q, interval: 604800, initial_max: 0 }) }).then((r) => r.json()), q);
  await page.reload();
  await dlTab(page, 'Subscriptions');
  const row = page.locator('li[data-sub] .qchips').filter({ hasText: tag });
  await row.scrollIntoViewIfNeeded();
  // (Safari on a phone doesn't scroll what's inside a button under a finger)
  expect(await row.evaluate((el) => !el.closest('button') && el.scrollWidth > el.clientWidth + 20)).toBe(true);
  await row.evaluate((el) => el.scrollTo({ left: 120 }));
  await expect.poll(() => row.evaluate((el) => el.scrollLeft)).toBeGreaterThan(100);
  await expect(row).toHaveClass(/fade-l/);
  const link = page.getByRole('link').filter({ hasText: tag }); // (named by its chips)
  await link.focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`q=${tag}`));
  await page.goto('/downloads');
  await dlTab(page, 'Subscriptions');
  await page.locator('li[data-sub] .qchips').filter({ hasText: tag }).click();
  await expect(page).toHaveURL(new RegExp(`q=${tag}`));
  await page.evaluate((id) => fetch(`/api/subscriptions/${id}/remove`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }), sub.id);
});

test('subscription groups: folding one slides it open and shut (it snapped)', async ({ page }) => {
  test.skip(test.info().project.name !== 'iphone', 'one run is enough');
  await page.goto('/downloads');
  const sub = await page.evaluate(() => fetch('/api/subscriptions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ site: 'test-down', query: 'gfold_a', interval: 604800, initial_max: 0, group_name: 'GFold' }) }).then((r) => r.json()));
  await page.reload();
  await dlTab(page, 'Subscriptions');
  // Its height each frame after a tap on its title: several steps between folded and open, not one jump.
  const heights = (label: string) =>
    page.evaluate(async (label) => {
      const sec = document.querySelector('section[aria-label^="Group GFold"]')!;
      const btn = [...sec.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === label)!;
      const out: number[] = [];
      btn.click();
      for (let i = 0; i < 20; i++) {
        out.push(Math.round(sec.getBoundingClientRect().height));
        await new Promise((r) => requestAnimationFrame(r));
      }
      return out;
    }, label);
  for (const label of ['Unfold GFold', 'Fold GFold']) {
    const h = await heights(label);
    const steps = new Set(h).size;
    expect(steps, `${label}: ${h.join(' ')}`).toBeGreaterThan(5);
  }
  await page.evaluate(async (sub) => {
    await fetch(`/api/subscriptions/${sub.id}/remove`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const { groups } = await (await fetch('/api/downloads')).json();
    for (const g of groups ?? []) if (g.name === 'GFold') await fetch(`/api/sub-groups/${g.id}/remove`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  }, sub);
});

test("details: with a mouse, the picked tags' card stays inside the details panel (it hung over its edge)", async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop-webkit', 'a mouse, one run');
  for (const width of [1400, 900]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/?q=blue_sky');
    await page.locator('.tile[data-i="0"]').click();
    await page.getByRole('button', { name: 'Details', exact: true }).click();
    const tags = page.getByRole('region', { name: 'Tags' });
    await tags.getByRole('button', { name: 'blue_sky', exact: true }).waitFor();
    await page.waitForTimeout(500);
    await tags.getByRole('button', { name: 'blue_sky', exact: true }).click({ button: 'right' });
    await tags.getByRole('button', { name: 'landscape', exact: true }).click();
    await page.getByRole('button', { name: 'Use the 2 picked tags' }).click();
    const card = page.getByRole('dialog', { name: '2 tags picked' });
    await expect(card).toBeVisible();
    await page.waitForTimeout(400);
    const panel = (await page.locator('aside').filter({ has: tags }).boundingBox())!;
    const box = (await card.boundingBox())!;
    expect(box.x, `window ${width}: card ${box.x}-${box.x + box.width}, panel ${panel.x}-${panel.x + panel.width}`).toBeGreaterThanOrEqual(panel.x);
    expect(box.x + box.width).toBeLessThanOrEqual(panel.x + panel.width + 1);
    await page.screenshot({ path: test.info().outputPath(`card-${width}.png`) });
    await page.keyboard.press('Escape');
  }
});

test('downloads: left while picking subscriptions and come back to - it shows again; opening a menu never loops (it stuck)', async ({ page }) => {
  test.skip(test.info().project.name === 'desktop-chromium', 'the phone and one desktop');
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/downloads');
  const ids: number[] = await page.evaluate(async () => {
    const out: number[] = [];
    for (const q of ['leave_a', 'leave_b']) out.push((await (await fetch('/api/subscriptions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ site: 'test-down', query: q, interval: 604800, initial_max: 0 }) })).json()).id);
    return out;
  });
  await page.reload();
  await dlTab(page, 'Subscriptions');
  const card = page.locator('section.card', { has: page.getByRole('heading', { name: 'Subscriptions' }) });
  await card.getByRole('button', { name: 'Select subscriptions' }).click();
  await card.getByRole('button', { name: 'Select leave_a' }).click();
  await expect(page.getByRole('button', { name: 'Use the picked subscription' })).toBeVisible();
  // Away (the library), then back by the downloads menu: the page again, as it was kept.
  await page.getByRole('button', { name: 'Media' }).click();
  await expect(page).not.toHaveURL(/\/downloads$/);
  await page.locator('header.topbar').getByRole('button', { name: /^Downloads/ }).click();
  const menu = page.getByRole('dialog', { name: 'Downloads' });
  await menu.getByRole('button', { name: 'All', exact: true }).click();
  await expect(page).toHaveURL(/\/downloads$/);
  await expect(page.getByRole('heading', { name: 'Downloads', level: 1 })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Use the picked subscription' })).toHaveCount(0); // (picking ended with the page)
  expect(errors).toEqual([]);
  await page.evaluate(async (ids) => { for (const id of ids) await fetch(`/api/subscriptions/${id}/remove`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }); }, ids);
});

test("subscriptions: picked across sites, the card has no Move to group (a group is one site's)", async ({ page }) => {
  test.skip(test.info().project.name !== 'iphone', 'one run is enough');
  await page.goto('/downloads');
  const ids: number[] = await page.evaluate(async () => {
    const out: number[] = [];
    for (const [site, q] of [['test-down', 'cross_a'], ['test-down', 'cross_b'], ['test-slow', 'cross_c']])
      out.push((await (await fetch('/api/subscriptions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ site, query: q, interval: 604800, initial_max: 0 }) })).json()).id);
    return out;
  });
  await page.reload();
  await dlTab(page, 'Subscriptions');
  const card = page.locator('section.card', { has: page.getByRole('heading', { name: 'Subscriptions' }) });
  for (const name of ['Unfold test-down.invalid', 'Unfold test-slow.invalid']) {
    const b = card.getByRole('button', { name });
    if (await b.count()) await b.click();
  }
  await card.getByRole('button', { name: 'Select subscriptions' }).click();
  await card.getByRole('button', { name: 'Select cross_a' }).click();
  await card.getByRole('button', { name: 'Select cross_b' }).click();
  await page.getByRole('button', { name: 'Use the 2 picked subscriptions' }).click();
  const menu = page.getByRole('dialog', { name: /subscriptions? picked/ });
  await expect(menu.getByRole('heading', { name: 'Move to group' })).toBeVisible(); // (one site)
  // (the sheet still up) A third, on another site: the card follows, without Move to group.
  await card.getByRole('button', { name: 'Select cross_c' }).dispatchEvent('click'); // (its site's check keeps the card moving; the sheet sits over it)
  await expect(menu).toHaveAccessibleName('3 subscriptions picked');
  await expect(menu.getByRole('button', { name: /^Check now/ })).toBeVisible();
  await expect(menu.getByRole('heading', { name: 'Move to group' })).toHaveCount(0); // (two sites)
  await page.evaluate(async (ids) => { for (const id of ids) await fetch(`/api/subscriptions/${id}/remove`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }); }, ids);
});

test('downloads: the queue\'s stacked cards scroll under the top bar, never over it', async ({ page }) => {
  test.skip(!['iphone', 'desktop-chromium'].includes(test.info().project.name), 'a phone and a desktop size');
  const now = Date.now();
  const search = (id: number, site: string) => ({
    id, site, query: `blue_sky_${id}`, state: 'queued', max_posts: 0, site_total: 0, handled: 0, downloaded: 0, already: 0, deleted: 0, skipped: 0, blacklisted: 0, failed: 0, position: id, created_at: now,
  });
  const sites = ['safebooru', ...'bcdefghijklmnop'.split('').map((c) => 'site_' + c)];
  const searches = sites.flatMap((site, i) => [1, 2, 3].map((n) => search(i * 10 + n, site)));
  await page.route('**/api/downloads', (r) => r.fulfill({ json: { sites, searches, subscriptions: [], groups: [], refresh: [] } }));
  await page.goto('/downloads');
  await expect(page.locator('.queue-site').first()).toBeVisible();
  const bar = await page.locator('.topbar').boundingBox();
  // Each stack's front card scrolled to just under the bar's middle: what's drawn there is still the bar.
  let checked = 0;
  for (const stack of await page.locator('.queue-site .stack').all()) {
    await page.locator('.page').evaluate((el, [s, y]) => {
      const box = (s as Element).getBoundingClientRect();
      el.scrollTop += box.top + box.height / 2 - (y as number);
    }, [await stack.elementHandle(), bar!.y + bar!.height / 2] as const);
    const box = await stack.boundingBox();
    if (box!.y > bar!.y + bar!.height / 2) continue; // (the page ends before it reaches the bar)
    const onTop = await page.evaluate(([x, y]) => !!document.elementFromPoint(x, y)?.closest('.topbar'), [box!.x + box!.width / 2, bar!.y + bar!.height / 2]);
    expect(onTop).toBe(true);
    checked++;
  }
  expect(checked).toBeGreaterThan(3);
});

test('the bell: new files from several subscriptions are one row in front with the total, and count once', async ({ page }, info) => {
  test.skip(!['desktop-chromium', 'iphone'].includes(info.project.name), 'a phone and a desktop size; mocked');
  await page.goto('/');
  await clearBell(page);
  await page.route('**/api/notices', async (r) => {
    if (r.request().method() !== 'GET') return r.continue();
    const res = await r.fetch();
    const body = await res.json();
    const now = Date.now();
    body.notices = [
      { id: 999801, at: now - 3000, kind: 'new', site: 'safebooru.org', query: 'blue_sky', subscription: true, new: 4, sub_id: 801 },
      { id: 999802, at: now - 2000, kind: 'failed', site: 'safebooru.org', query: 'some_artist', subscription: true, error: '503', sub_id: 803 },
      { id: 999803, at: now - 1000, kind: 'new', site: 'safebooru.org', query: 'some_artist', subscription: true, new: 5, sub_id: 802 },
    ];
    await r.fulfill({ response: res, json: body });
  });
  await page.reload();
  const bell = page.getByRole('button', { name: 'Notifications, 2 unread' }); // (new files once, the failure once)
  await expect(bell).toBeVisible();
  await bell.click();
  const panel = page.getByRole('dialog', { name: 'Notifications' });
  const summary = panel.locator('button.item', { hasText: '9 new files from 2 subscriptions' });
  await expect(summary).toBeVisible();
  await summary.click();
  await expect(page).toHaveURL(/\/$/); // (the library, new files first)
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});
