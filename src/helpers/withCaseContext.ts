import type { Browser, BrowserContextOptions, Page, PlaywrightWorkerOptions, TestInfo } from '@playwright/test';

export async function withCaseContext(
  browser: Browser,
  contextOptions: BrowserContextOptions,
  video: PlaywrightWorkerOptions['video'],
  testInfo: TestInfo,
  caseId: string,
  action: (page: Page) => Promise<void>,
): Promise<void> {
  const mode = typeof video === 'string' ? video : video.mode;
  const record = mode !== 'off'
    && (mode !== 'on-first-retry' || testInfo.retry === 1)
    && (!['on-all-retries', 'retry-with-video'].includes(mode) || testInfo.retry > 0);
  const videoOptions = typeof video === 'object' ? { size: video.size, fps: video.fps } : {};
  const context = await browser.newContext({
    ...contextOptions,
    recordVideo: record ? {
      ...videoOptions,
      dir: testInfo.outputPath('videos'),
    } : undefined,
  });
  let page: Page | undefined;
  let failed = true;

  try {
    page = await context.newPage();
    await action(page);
    failed = false;
  } finally {
    // El archivo de video se termina de escribir al cerrar el contexto.
    await context.close();
    const recording = page?.video();
    if (recording) {
      const retain = mode === 'on'
        || mode === 'on-first-retry'
        || mode === 'on-all-retries'
        || mode === 'retry-with-video'
        || (mode === 'retain-on-failure' && failed)
        || (mode === 'retain-on-first-failure' && failed && testInfo.retry === 0)
        || (mode === 'retain-on-failure-and-retries' && (failed || testInfo.retry > 0));
      if (retain) {
        await testInfo.attach(`video-${caseId}`, {
          path: await recording.path(),
          contentType: 'video/webm',
        });
      } else {
        await recording.delete();
      }
    }
  }
}
