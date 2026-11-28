// api: thin wrapper around the local service

export class Api {
  constructor(base) {
    this.base = base.replace(/\/$/, '');
  }

  async request(path, options = {}) {
    const url = `${this.base}${path}`;
    const init = { method: options.method || 'GET', headers: {} };
    if (options.body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(options.body);
    }
    if (options.signal) init.signal = options.signal;
    const res = await fetch(url, init);
    let payload = null;
    const text = await res.text();
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = { raw: text };
      }
    }
    if (!res.ok) {
      const message = (payload && (payload.error || payload.raw)) || `HTTP ${res.status}`;
      const error = new Error(message);
      error.status = res.status;
      throw error;
    }
    return payload;
  }

  get(path, params) {
    if (!params) return this.request(path);
    const qs = Object.entries(params)
      .filter(([, v]) => v !== undefined && v !== null && v !== '')
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join('&');
    return this.request(qs ? `${path}?${qs}` : path);
  }

  post(path, body) {
    return this.request(path, { method: 'POST', body: body ?? {} });
  }

  streamUrl(token) {
    return `${this.base}/stream/${token}`;
  }
}