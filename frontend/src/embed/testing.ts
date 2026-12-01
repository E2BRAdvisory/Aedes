/** Test helpers of the embed modules (not part of any bundle: only tests import this file). */

interface FrameSettings {
  enableIframePageLoading: boolean;
  fetch: { interceptor?: unknown };
}

/**
 * happy-dom reports every `<iframe src>` as a failed page load unless page loading is on. This turns it on and answers every
 * page with an empty one (never the network); returns the restore function.
 */
export function stubFramePages(): () => void {
  const settings = (window as unknown as { happyDOM: { settings: FrameSettings } }).happyDOM.settings;
  const before = { enable: settings.enableIframePageLoading, interceptor: settings.fetch.interceptor };
  settings.enableIframePageLoading = true;
  settings.fetch.interceptor = { beforeAsyncRequest: () => Promise.resolve(new Response('', { status: 200, headers: { 'content-type': 'text/html' } })) };
  return () => {
    settings.enableIframePageLoading = before.enable;
    settings.fetch.interceptor = before.interceptor;
  };
}
