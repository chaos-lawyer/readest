import type { Page, Route } from '@playwright/test';
import { expect, test } from '../fixtures/base';
import type { ReaderPage } from '../pages/ReaderPage';

async function enableAssistant(page: Page, configureSwipes = false) {
  // Configure before opening a book because Reader persists its live settings
  // during beforeunload.
  await page.goto('/library');
  await expect(page.getByRole('button', { name: 'Import Books' }).first()).toBeVisible();
  // Seed the same local settings file edited by the app. The model route is
  // intercepted below and receives no real credentials or external traffic.
  await page.evaluate(async (configureSwipes) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('AppFileSystem', 1);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('files', 'readwrite');
      const files = tx.objectStore('files');
      const path = 'Settings/settings.json';
      const request = files.get(path);
      request.onsuccess = () => {
        const current = JSON.parse(request.result?.content ?? '{}');
        files.put({
          path,
          content: JSON.stringify({
            ...current,
            ...(configureSwipes
              ? {
                  globalViewSettings: {
                    ...current.globalViewSettings,
                    swipeLeftAction: 'open-ai',
                    swipeRightAction: 'open-ai',
                  },
                }
              : {}),
            aiSettings: {
              enabled: true,
              provider: 'openrouter',
              openrouterApiKey: 'fixture',
              openrouterBaseUrl: location.origin + '/fixture-ai/v1',
              openrouterModel: 'fixture',
              spoilerProtection: false,
            },
          }),
        });
      };
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
    db.close();
  }, configureSwipes);
  await page.reload();
}

async function openNotebookAssistant(reader: ReaderPage) {
  await reader.waitForReady();
  await reader.revealHeader();
  await reader.headerBar.getByRole('button', { name: 'Notebook', exact: true }).click();
  await reader.notebook.getByRole('button', { name: 'AI', exact: true }).click();
}

const send = (route: Route, delta: object, finishReason: string) =>
  route.fulfill({
    headers: { 'content-type': 'text/event-stream' },
    body:
      'data: ' +
      JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finishReason }] }) +
      '\n\ndata: [DONE]\n\n',
  });

const toolCall = (route: Route, id: string, name: string, args: object) =>
  send(
    route,
    {
      tool_calls: [
        { index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } },
      ],
    },
    'tool_calls',
  );

test('reads a distant chapter, follows its citation, and reloads its conversation', async ({
  page,
  openBook,
}) => {
  await enableAssistant(page);
  const reader = await openBook();
  const requests: string[] = [];
  await page.route('**/fixture-ai/v1/chat/completions', async (route) => {
    const payload = route.request().postDataJSON() as {
      messages: { role: string; content: string }[];
    };
    const data = payload.messages.findLast(({ role }) => role === 'tool')?.content;
    if (!data) return toolCall(route, 'toc', 'get_contents', { title: 'Pool of Tears' });
    requests.push(data);
    const result = JSON.parse(data) as { entries?: { id: string }[]; passages?: { id: string }[] };
    if (result.entries?.length)
      return toolCall(route, 'read', 'read_chapter', { chapter_id: result.entries[0]!.id });
    return send(
      route,
      { content: 'Alice questions her changing size [' + result.passages?.[0]?.id + '].' },
      'stop',
    );
  });
  await reader.revealFooter();
  const initialPage = await reader.readingProgress();
  await openNotebookAssistant(reader);
  const ask = reader.notebook.getByRole('textbox', { name: 'Question for AI Assistant' });
  await ask.fill('What happens in The Pool of Tears?');
  await reader.notebook.getByRole('button', { name: 'Send', exact: true }).click();
  const citation = reader.notebook.getByRole('button', { name: 'S1', exact: true });
  await expect(reader.notebook.getByRole('button', { name: 'Regenerate' })).toBeVisible();
  await expect(citation).toBeVisible();
  expect(requests.join(' ')).toMatch(/Curiouser/i);
  await citation.click();
  await expect(reader.notebook).toBeHidden();
  await expect.poll(() => reader.readingProgress()).toBeGreaterThan(initialPage);
  await page.reload();
  await openNotebookAssistant(reader);
  await reader.notebook.getByRole('combobox', { name: 'Conversations' }).selectOption({
    label: 'What happens in The Pool of Tears?',
  });
  await expect(citation).toBeVisible();
});

test('attaches nearby text when asking from the selection toolbar', async ({ page, openBook }) => {
  await enableAssistant(page);
  const reader = await openBook();
  const requests: string[] = [];
  await page.route('**/fixture-ai/v1/chat/completions', (route) => {
    requests.push(route.request().postData() ?? '');
    return send(route, { content: 'This passage shows a change in perspective [S1].' }, 'stop');
  });
  await expect(page.getByRole('button', { name: 'Open AI Assistant', exact: true })).toHaveCount(0);
  const selectedWord = await reader.selectWord();
  await expect(reader.popupTool('Copy')).toBeAttached();
  await expect(reader.popupTool('Search')).toBeAttached();
  await reader.popupTool('Ask AI about selection').click();
  const attached = reader.notebook.locator('blockquote');
  await expect(attached).toBeVisible();
  const excerpt = (await attached.textContent())?.trim();
  expect(excerpt).toBe(selectedWord);
  await reader.notebook
    .getByRole('textbox', { name: 'Question for AI Assistant' })
    .fill('Explain this passage.');
  await reader.notebook.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(reader.notebook.getByRole('button', { name: 'Regenerate' })).toBeVisible();
  await expect(reader.notebook.getByRole('button', { name: 'S1', exact: true })).toBeVisible();
  const sent = JSON.parse(requests[0]!) as { messages: { role: string; content: string }[] };
  const content = sent.messages.findLast(({ role }) => role === 'user')?.content ?? '';
  expect(content).toContain(excerpt);
  expect(content).toMatch(/"(preceding|following)":"[^"]{12}/);
});

test.describe('phone touch', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  for (const direction of ['left', 'right'] as const) {
    test(`opens the assistant from a configured ${direction} swipe on the reading surface`, async ({
      page,
      openBook,
    }) => {
      await enableAssistant(page, true);
      const reader = await openBook();
      const bounds = await reader.viewer.boundingBox();
      if (!bounds) throw new Error('Reading surface has no bounds');
      const x = Math.round(bounds.x + bounds.width / 2);
      const y = Math.round(bounds.y + bounds.height / 2);
      await expect
        .poll(() =>
          reader.viewer.evaluate(
            (viewer, point) => viewer.contains(document.elementFromPoint(point.x, point.y)),
            { x, y },
          ),
        )
        .toBe(true);
      const pageStatus = page.locator('[role="status"]').filter({ hasText: /^Page \d+$/ });
      await expect(pageStatus).toHaveCount(1);
      const initialPage = (await pageStatus.textContent())!;
      const touch = await page.context().newCDPSession(page);
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      for (const distance of [15, 35, 70, 100]) {
        await touch.send('Input.dispatchTouchEvent', {
          type: 'touchMove',
          touchPoints: [{ x: x + (direction === 'left' ? -distance : distance), y }],
        });
      }
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await expect(
        reader.notebook.getByRole('textbox', { name: 'Question for AI Assistant' }),
      ).toBeVisible();
      await expect(pageStatus).toHaveText(initialPage);
      await expect(
        page.getByRole('button', { name: 'Open AI Assistant', exact: true }),
      ).toHaveCount(0);
    });
  }
});
