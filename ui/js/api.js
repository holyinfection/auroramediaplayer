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

  /**
   * Read a newline-delimited JSON stream, calling onItem for every object as
   * soon as its line arrives.
   *
   * A search can take seconds at the source; this is what lets the list fill
   * in instead of leaving the window empty until the last result.
   */
  async stream(path, params, onItem, { signal } = {}) {
    const qs = Object.entries(params || {})
      .filter(([, v]) => v !== undefined && v !== null && v !== '')
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join('&');
    const url = `${this.base}${path}${qs ? `?${qs}` : ''}`;
    const res = await fetch(url, { signal, headers: { Accept: 'application/x-ndjson' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    if (!res.body) {
      // No streaming support: fall back to reading the whole body.
      const text = await res.text();
      text.split('\n').forEach((line) => {
        const trimmed = line.trim();
        if (trimmed) onItem(JSON.parse(trimmed));
      });
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        try {
          onItem(JSON.parse(line));
        } catch {
          /* a partial line is not an error; it will complete next read */
        }
      }
    }
    const tail = buffer.trim();
    if (tail) {
      try {
        onItem(JSON.parse(tail));
      } catch {
        /* ignore a truncated tail */
      }
    }
  }
}