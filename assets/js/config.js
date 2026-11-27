// A temporary API URL can be passed without editing/committing this file:
// https://username.github.io/RetinaDemo/?api=https%3A%2F%2Fxxxx.trycloudflare.com
// A fixed service URL can instead be set in the line below.
(() => {
  const queryApi = new URLSearchParams(window.location.search).get('api');
  const isLocalPage = ['localhost', '127.0.0.1'].includes(window.location.hostname);
  const configuredApi = queryApi || (isLocalPage ? 'http://127.0.0.1:8000' : '');
  try {
    const parsed = configuredApi ? new URL(configuredApi) : null;
    const localHttp = parsed && parsed.protocol === 'http:' &&
      ['localhost', '127.0.0.1'].includes(parsed.hostname);
    window.RETINA_API_BASE_URL = parsed && (parsed.protocol === 'https:' || localHttp)
      ? parsed.origin
      : '';
  } catch (_) {
    window.RETINA_API_BASE_URL = '';
  }
})();
