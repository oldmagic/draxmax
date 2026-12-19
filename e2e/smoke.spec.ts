import { expect, test, type Page } from '@playwright/test';

// Unreachable info-hash with no trackers: stays in "Fetching metadata", so no network is needed.
const MAGNET =
  'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=DraxMax+E2E+Fixture';

const torrentRow = (page: Page) =>
  page
    .getByRole('list', { name: 'Torrents' })
    .getByRole('listitem')
    .filter({ hasText: 'DraxMax E2E Fixture' });

test.describe.configure({ mode: 'serial' });

test('first-run wizard walks through four steps and is not shown again', async ({ page }) => {
  await page.goto('/');
  const wizard = page.getByRole('dialog', { name: 'Welcome to DraxMax' });
  await expect(wizard).toBeVisible();
  await wizard.getByRole('radio', { name: 'Dark' }).click();
  await expect(page.locator('html')).toHaveClass(/dark/);
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('heading', { name: 'Where should downloads go?' })).toBeVisible();
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('heading', { name: 'Finding peers' })).toBeVisible();
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('heading', { name: 'Upcoming releases (optional)' })).toBeVisible();
  await page.getByRole('button', { name: 'Start using DraxMax' }).click();
  await expect(page.getByRole('heading', { name: 'Upcoming releases (optional)' })).toBeHidden();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'No torrents yet' })).toBeVisible();
  await expect(page.getByText('Welcome to DraxMax')).toBeHidden();
});

test('add, pause, resume and remove a magnet; navigate every page', async ({ page, request }) => {
  await page.goto('/');
  await expect(page).toHaveURL(/\/downloads$/);
  await expect(page.getByText('Connected')).toBeVisible();

  await page.getByRole('button', { name: 'Add your first torrent' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add torrents' });
  await dialog.getByRole('textbox').first().fill('not a magnet');
  await expect(dialog.getByText('One line is not a magnet or http(s) link.')).toBeVisible();
  // http(s) links to .torrent files are accepted too (the server downloads them).
  await dialog.getByRole('textbox').first().fill('https://example.org/linux.torrent');
  await expect(dialog.getByRole('button', { name: 'Add torrent' })).toBeEnabled();
  await dialog.getByRole('textbox').first().fill(MAGNET);
  await dialog.getByRole('button', { name: 'Options' }).click();
  await dialog.getByRole('combobox', { name: 'Category' }).fill('E2E');
  await expect(dialog.getByText('Unpacks file(s) to original folder')).toBeVisible();
  const deleteArchives = dialog.getByRole('switch', { name: 'Delete archives after unpacking' });
  await expect(deleteArchives).toBeDisabled();
  await dialog.getByRole('switch', { name: 'Unpack', exact: true }).click();
  await deleteArchives.click();
  await dialog.getByRole('button', { name: 'Add torrent' }).click();
  await expect(dialog).toBeHidden();
  expect(await (await request.get('/api/torrents')).json()).toMatchObject([
    { unpack: true, deleteArchives: true },
  ]);

  const row = torrentRow(page);
  await expect(row).toBeVisible();
  await expect(row.getByText('Fetching metadata')).toBeVisible();
  await expect(row.getByText('E2E', { exact: true })).toBeVisible();

  // Duplicate is rejected with a toast.
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await dialog.getByRole('textbox').first().fill(MAGNET);
  await dialog.getByRole('button', { name: 'Add torrent' }).click();
  await expect(page.getByText(/already in the list/)).toBeVisible();
  await page.keyboard.press('Escape');

  await row.getByRole('button', { name: /^Pause / }).click();
  await expect(row.getByText('Paused')).toBeVisible();
  await row.getByRole('button', { name: /^Resume / }).click();
  await expect(row.getByText('Fetching metadata')).toBeVisible();

  // Details drawer with tracker management.
  await row.dblclick();
  const sheet = page.getByRole('dialog', { name: /DraxMax E2E Fixture/ });
  await sheet.getByRole('tab', { name: /Trackers/ }).click();
  await sheet.getByRole('button', { name: 'Add trackers' }).click();
  await sheet
    .getByRole('textbox', { name: 'Tracker URLs' })
    .fill('udp://tracker.example.org:1337/announce');
  await sheet.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(sheet.getByText('udp://tracker.example.org:1337/announce')).toBeVisible();
  await page.keyboard.press('Escape');

  // Per-torrent speed limits from the right-click menu; they survive a reload.
  await row.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Speed limits…' }).click();
  const limits = page.getByRole('dialog', { name: 'Speed limits' });
  await limits.getByRole('spinbutton', { name: 'Download limit' }).fill('-5');
  await expect(limits.getByRole('button', { name: 'Apply' })).toBeDisabled();
  await limits.getByRole('spinbutton', { name: 'Download limit' }).fill('500');
  await limits.getByRole('spinbutton', { name: 'Upload limit' }).fill('100');
  await limits.getByRole('button', { name: 'Apply' }).click();
  await expect(limits).toBeHidden();
  await expect(row.getByTitle('Speed limit for this torrent').first()).toHaveText('/ 500 KB/s');

  // The details panel shows them after a reload and opens the same dialog.
  await page.reload();
  await expect(row).toBeVisible();
  await row.dblclick();
  const limitsButton = sheet.getByRole('button', { name: /^Speed limits:/ });
  await expect(limitsButton).toHaveAccessibleName(
    'Speed limits: download 500 KB/s, upload 100 KB/s',
  );
  await limitsButton.click();
  await expect(limits.getByRole('spinbutton', { name: 'Download limit' })).toHaveValue('500');
  await expect(limits.getByRole('spinbutton', { name: 'Upload limit' })).toHaveValue('100');
  await limits.getByRole('button', { name: 'Remove limits' }).click();
  await expect(limits).toBeHidden();
  await expect(limitsButton).toHaveAccessibleName(
    'Speed limits: download Unlimited, upload Unlimited',
  );
  await expect(row.getByTitle('Speed limit for this torrent')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(sheet).toBeHidden();

  for (const name of ['Upcoming', 'RSS', 'Stats', 'Settings', 'Downloads']) {
    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name }).click();
    await expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
  }

  await row.getByRole('button', { name: /^More actions/ }).click();
  await page.getByRole('menuitem', { name: 'Remove…' }).click();
  await page
    .getByRole('dialog', { name: 'Remove torrent?' })
    .getByRole('button', { name: 'Remove' })
    .click();
  await expect(row).toBeHidden();
  await expect(page.getByRole('heading', { name: 'No torrents yet' })).toBeVisible();
});

test('adds a torrent into a folder chosen with the server folder browser', async ({
  page,
  request,
}) => {
  await page.goto('/downloads');
  await page.getByRole('button', { name: 'Add your first torrent' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add torrents' });
  await dialog.getByRole('textbox').first().fill(MAGNET);
  const saveTo = dialog.getByRole('combobox', { name: 'Save to' });
  await saveTo.fill('relative/path');
  await expect(dialog.getByText(/Use a full path/)).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Add torrent' })).toBeDisabled();
  await saveTo.fill('');

  await dialog.getByRole('button', { name: 'Browse for folder' }).click();
  const browser = page.getByRole('dialog', { name: 'Choose folder' });
  await expect(browser.getByText('No subfolders.')).toBeVisible();
  await browser.getByRole('button', { name: 'New folder' }).click();
  await browser.getByRole('textbox', { name: 'New folder name' }).fill('NAS share');
  await browser.getByRole('button', { name: 'Create' }).click();
  await expect(browser.getByRole('textbox', { name: 'Folder path' })).toHaveValue(/\/NAS share$/);
  await browser.getByRole('button', { name: 'Parent folder' }).click();
  await expect(
    browser.getByRole('list', { name: 'Subfolders' }).getByText('NAS share'),
  ).toBeVisible();
  await browser.getByRole('button', { name: 'NAS share' }).click();
  await browser.getByRole('button', { name: 'Use this folder' }).click();
  await expect(browser).toBeHidden();
  await expect(saveTo).toHaveValue(/\/NAS share$/);

  await dialog.getByRole('button', { name: 'Add torrent' }).click();
  await expect(dialog).toBeHidden();
  await expect(torrentRow(page)).toBeVisible();
  // The row shows where the torrent is saved.
  await expect(torrentRow(page).getByText(/NAS share$/)).toBeVisible();
  const torrents = (await (await request.get('/api/torrents')).json()) as {
    id: string;
    savePath: string;
  }[];
  expect(torrents[0]!.savePath).toMatch(/\/NAS share$/);
  await request.delete(`/api/torrents/${torrents[0]!.id}`);
});

test('picked .torrent files wait in the dialog until Add is clicked', async ({ page, request }) => {
  // Smallest valid single-file torrent: one 10-byte file, one piece.
  const name = 'DraxMax E2E File';
  const info = `d6:lengthi10e4:name${name.length}:${name}12:piece lengthi16384e6:pieces20:${'a'.repeat(20)}e`;
  const torrent = { name: 'fixture.torrent', mimeType: 'application/x-bittorrent' };
  const buffer = Buffer.from(`d4:info${info}e`);

  await page.goto('/downloads');
  await page.getByRole('button', { name: 'Add your first torrent' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add torrents' });
  const input = dialog.locator('input[type=file]');
  await input.setInputFiles({ ...torrent, buffer });
  const staged = dialog.getByRole('list', { name: 'Torrent files to add' });
  await expect(staged.getByText('fixture.torrent')).toBeVisible();
  // Picking the same file again doesn't list it twice; removing it empties the list.
  await input.setInputFiles({ ...torrent, buffer });
  await expect(staged.getByRole('listitem')).toHaveCount(1);
  await dialog.getByRole('button', { name: 'Remove fixture.torrent' }).click();
  await expect(staged).toBeHidden();
  await expect(dialog.getByRole('button', { name: 'Add torrent' })).toBeDisabled();

  await input.setInputFiles({ ...torrent, buffer });
  await dialog.getByRole('textbox').first().fill(MAGNET);
  expect(await (await request.get('/api/torrents')).json()).toEqual([]);
  await dialog.getByRole('button', { name: 'Add 2 torrents' }).click();
  await expect(dialog).toBeHidden();
  const list = page.getByRole('list', { name: 'Torrents' });
  await expect(list.getByRole('listitem').filter({ hasText: name })).toBeVisible();
  await expect(torrentRow(page)).toBeVisible();
  const torrents = (await (await request.get('/api/torrents')).json()) as { id: string }[];
  expect(torrents).toHaveLength(2);
  for (const t of torrents) await request.delete(`/api/torrents/${t.id}`);
});

test('RSS rule editor validates and saves rules', async ({ page }) => {
  await page.goto('/rss');
  await page.getByRole('tab', { name: 'Download rules' }).click();
  await page.getByRole('button', { name: 'Create a rule' }).click();
  await page.getByRole('textbox', { name: 'Rule name' }).fill('E2E rule');
  await page.getByRole('switch', { name: 'Use regular expressions' }).click();
  await page.getByRole('textbox', { name: /Must contain/ }).fill('(unclosed');
  await expect(page.getByText(/Invalid regular expression/).first()).toBeVisible();
  await page.getByRole('textbox', { name: /Must contain/ }).fill('^Show\\.Name');
  await expect(page.getByText('Unpacks file(s) to original folder')).toBeVisible();
  await page.getByRole('switch', { name: 'Unpack', exact: true }).click();
  await page.getByRole('switch', { name: 'Delete archives after unpacking' }).click();
  await page.getByRole('button', { name: 'Create rule' }).click();
  await expect(
    page.getByRole('list', { name: 'Download rules' }).getByText('E2E rule'),
  ).toBeVisible();
  // The editor now shows the saved rule, not a blank form.
  await expect(page.getByRole('textbox', { name: 'Rule name' })).toHaveValue('E2E rule');
  await expect(page.getByRole('switch', { name: 'Unpack', exact: true })).toHaveAttribute(
    'aria-checked',
    'true',
  );

  // Rules can be switched off straight from the list.
  const enable = page.getByRole('switch', { name: 'Enable E2E rule' });
  await expect(enable).toHaveAttribute('aria-checked', 'true');
  await enable.click();
  await expect(enable).toHaveAttribute('aria-checked', 'false');
  await expect(page.getByRole('switch', { name: 'Rule enabled' })).toHaveAttribute(
    'aria-checked',
    'false',
  );

  // Select several rules and delete them together.
  await page.getByRole('button', { name: 'New rule' }).click();
  await page.getByRole('textbox', { name: 'Rule name' }).fill('Second E2E rule');
  await page.getByRole('button', { name: 'Create rule' }).click();
  const list = page.getByRole('list', { name: 'Download rules' });
  await expect(list.getByText('Second E2E rule')).toBeVisible();
  const search = page.getByRole('searchbox', { name: 'Search rules' });
  await search.fill('second');
  await expect(list.getByRole('listitem')).toHaveCount(1);
  await expect(page.getByText('Rules (1 of 2)')).toBeVisible();
  await search.fill('no such rule');
  await expect(page.getByText('No rules match.')).toBeVisible();
  await search.fill('');
  await page.getByRole('checkbox', { name: 'Select all rules' }).check();
  await expect(page.getByText('2 selected')).toBeVisible();
  await page.getByRole('button', { name: 'Delete 2 selected rules' }).click();
  await page
    .getByRole('dialog', { name: 'Delete 2 rules?' })
    .getByRole('button', { name: 'Delete 2 rules' })
    .click();
  await expect(list.getByRole('listitem')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Create a rule' })).toBeVisible();
});

test('settings persist (speed limit in KiB/s)', async ({ page, request }) => {
  await page.goto('/settings');
  const limit = page.getByRole('spinbutton', { name: 'Download limit in KiB/s' });
  await limit.fill('500');
  await limit.press('Enter');
  await expect
    .poll(async () => (await (await request.get('/api/settings')).json()).settings.downloadLimit)
    .toBe(512000);
  await page.reload();
  await expect(page.getByRole('spinbutton', { name: 'Download limit in KiB/s' })).toHaveValue(
    '500',
  );
  const seed = page.getByRole('spinbutton', { name: 'Stop seeding after' });
  await seed.fill('90');
  await seed.press('Enter');
  await expect
    .poll(
      async () => (await (await request.get('/api/settings')).json()).settings.seedTimeLimitMinutes,
    )
    .toBe(90);
  await seed.fill('0');
  await seed.press('Enter');
});

test('stats page shows live numbers; health and security headers', async ({ page, request }) => {
  await page.goto('/stats');
  await expect(page.getByText('Download speed')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Network health' })).toBeVisible();

  const health = await request.get('/api/health');
  expect(await health.json()).toMatchObject({ status: 'ok' });
  const res = await page.goto('/settings');
  expect(res?.headers()['content-security-policy']).toContain("script-src 'self'");
});

test('search, indexers, per-rule missing episodes and moving a torrent', async ({
  page,
  request,
}) => {
  await page.goto('/downloads');
  await page.keyboard.press('/');
  await expect(page).toHaveURL(/\/search$/);
  await expect(
    page.getByText('Type a title to search Nyaa, AnimeTosho, SubsPlease, xdcc.info.'),
  ).toBeVisible();

  // Indexers live with the sites; API keys are never shown again.
  await page.getByRole('link', { name: 'Sites', exact: true }).first().click();
  const indexers = page.getByRole('list', { name: 'Indexers' });
  await expect(indexers.getByText('AnimeTosho', { exact: true })).toBeVisible();
  // XDCC (IRC bot) indexers sit with them and can be switched off.
  await expect(indexers.getByText('xdcc.info · XDCC (IRC bots)')).toBeVisible();
  await indexers.getByRole('switch', { name: 'Search xdcc.info' }).click();
  await expect
    .poll(async () => (await (await request.get('/api/settings')).json()).settings.xdccIndexers)
    .toEqual({ xdccinfo: { enabled: false } });
  await indexers.getByRole('switch', { name: 'Search xdcc.info' }).click();
  await expect
    .poll(async () => (await (await request.get('/api/settings')).json()).settings.xdccIndexers)
    .toEqual({});
  // Built-in indexers can be pointed at a mirror and searched for more than anime.
  await indexers.getByRole('button', { name: 'Edit Nyaa' }).click();
  await page.getByRole('textbox', { name: 'Address' }).fill('https://nyaa.land');
  await page.getByRole('checkbox', { name: 'TV' }).check();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(indexers.getByText('nyaa.land · Anime, TV')).toBeVisible();
  await indexers.getByRole('button', { name: 'Edit Nyaa' }).click();
  await page.getByRole('button', { name: 'Reset to default' }).click();
  await expect(indexers.getByText('nyaa.si · Anime')).toBeVisible();
  await page
    .getByRole('textbox', { name: 'Torznab URL' })
    .fill('http://127.0.0.1:9/1/api?apikey=SECRETKEY');
  await page.getByRole('button', { name: 'Add indexer' }).click();
  await expect(indexers.getByText('127.0.0.1:9/1')).toBeVisible();
  await expect(page.getByText('SECRETKEY')).toHaveCount(0);
  await indexers.getByRole('switch', { name: 'Search Nyaa' }).click();
  await expect
    .poll(async () => (await (await request.get('/api/settings')).json()).settings.missingUseNyaa)
    .toBe(false);
  page.once('dialog', (d) => void d.accept());
  await indexers.getByRole('button', { name: /Remove Torznab/ }).click();
  await expect(indexers.getByText('127.0.0.1:9/1')).toHaveCount(0);

  // XDCC transfers have their own page.
  await page.getByRole('link', { name: 'XDCC', exact: true }).first().click();
  await expect(page.getByText('No XDCC transfers yet.')).toBeVisible();
  expect(await (await request.get('/api/xdcc')).json()).toEqual([]);

  // A rule can ask for the whole season, and says when it can't be checked.
  await page.goto('/rss');
  await page.getByRole('tab', { name: 'Download rules' }).click();
  await page.getByRole('button', { name: 'Create a rule' }).click();
  await page.getByRole('textbox', { name: 'Rule name' }).fill('E2E Show');
  await expect(page.getByText(/Needs a “Save to” folder/)).toBeVisible();
  await page.getByLabel('Missing episodes').selectOption('all');
  await page.getByRole('button', { name: /^(Create|Save)/ }).click();
  await expect
    .poll(async () => (await (await request.get('/api/rss/rules')).json())[0]?.missingMode)
    .toBe('all');
  await page.getByRole('tab', { name: 'Missing' }).click();
  await expect(page.getByText(/1 enabled rule has no “Save to” folder/)).toBeVisible();

  // Move a torrent to another folder from its menu.
  const added = await request.post('/api/torrents/magnet', { data: { magnetURI: MAGNET } });
  const { id, savePath } = await added.json();
  await page.goto('/downloads');
  await torrentRow(page).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Move to another folder…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Move to another folder' });
  await dialog.getByLabel('New folder').fill(`${savePath}-moved`);
  await dialog.getByRole('button', { name: 'Move', exact: true }).click();
  await expect
    .poll(async () => (await (await request.get(`/api/torrents/${id}`)).json()).savePath)
    .toBe(`${savePath}-moved`);
  await request.delete(`/api/torrents/${id}`);
});

test('adding an XDCC result asks for the folder first', async ({ page }) => {
  // The search answer is faked in the browser, so no real XDCC index is asked.
  await page.route('**/api/search?*', (route) =>
    route.fulfill({
      json: {
        query: 'frieren',
        searched: ['xdcc.info'],
        errors: [],
        results: [
          {
            id: 'x1',
            title: 'Frieren - 01 [1080p].mkv',
            source: 'xdcc.info',
            seeders: null,
            size: 1_500_000_000,
            show: 'Frieren',
            season: null,
            episodes: [1],
            inList: false,
            kind: 'xdcc',
            xdcc: {
              network: 'Rizon',
              bot: 'Bot|1',
              channel: '#anime',
              pack: 42,
              gets: 5,
              lastSeen: null,
            },
          },
        ],
      },
    }),
  );
  let body: unknown = null;
  await page.route('**/api/xdcc', (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    body = route.request().postDataJSON();
    return route.fulfill({
      status: 201,
      json: {
        id: 't1',
        filename: 'Frieren - 01 [1080p].mkv',
        network: 'Rizon',
        server: 'irc.rizon.net:6697',
        bot: 'Bot|1',
        channel: '#anime',
        pack: 42,
        size: 1_500_000_000,
        received: 0,
        speed: 0,
        status: 'queued',
        message: null,
        error: null,
        savePath: '/tmp/xdcc-e2e',
        filePath: null,
        attempts: 0,
        createdAt: new Date().toISOString(),
        completedAt: null,
      },
    });
  });

  await page.goto('/search?q=frieren');
  await page.getByRole('button', { name: 'Add Frieren - 01 [1080p].mkv' }).click();
  const dialog = page.getByRole('dialog', { name: 'Download with XDCC' });
  await expect(dialog.getByText('From Bot|1 on Rizon, pack #42')).toBeVisible();
  // Nothing is requested until a folder is confirmed.
  expect(body).toBeNull();
  await dialog.getByLabel('Save to').fill('relative/path');
  await expect(dialog.getByText('Use a full path, e.g. /media/1/Anime.')).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Download' })).toBeDisabled();
  await dialog.getByLabel('Save to').fill('/tmp/xdcc-e2e');
  await dialog.getByRole('button', { name: 'Download' }).click();
  await expect(dialog).toHaveCount(0);
  expect(body).toEqual({ id: 'x1', savePath: '/tmp/xdcc-e2e' });
  await expect(page.getByRole('button', { name: 'Add Frieren - 01 [1080p].mkv' })).toBeDisabled();

  // The next XDCC download starts from the folder used last.
  await page.reload();
  await page.getByRole('button', { name: 'Add Frieren - 01 [1080p].mkv' }).click();
  await expect(page.getByLabel('Save to')).toHaveValue('/tmp/xdcc-e2e');
});
