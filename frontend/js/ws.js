/**
 * WebSocket client with automatic reconnection (exponential back-off).
 */
export class SubFlowWS {
  /**
   * @param {string}   url      — ws:// or wss:// URL
   * @param {object}   handlers — { onMessage, onOpen, onClose, onError }
   * @param {object}   opts     — { maxRetries, baseDelay }
   */
  constructor(url, handlers = {}, opts = {}) {
    this.url        = url;
    this.handlers   = handlers;
    this.maxRetries = opts.maxRetries ?? 10;
    this.baseDelay  = opts.baseDelay  ?? 500;   // ms

    this._ws        = null;
    this._retries   = 0;
    this._closed    = false;   // user-initiated close
  }

  connect() {
    if (this._closed) return;
    this._ws = new WebSocket(this.url);

    this._ws.onopen = (e) => {
      this._retries = 0;
      this.handlers.onOpen?.(e);
    };

    this._ws.onmessage = (e) => {
      let data;
      try { data = JSON.parse(e.data); } catch { data = e.data; }
      this.handlers.onMessage?.(data);
    };

    this._ws.onerror = (e) => {
      this.handlers.onError?.(e);
    };

    this._ws.onclose = (e) => {
      this.handlers.onClose?.(e);
      if (!this._closed && this._retries < this.maxRetries) {
        const delay = Math.min(this.baseDelay * 2 ** this._retries, 30_000);
        this._retries++;
        setTimeout(() => this.connect(), delay);
      }
    };
  }

  send(obj) {
    if (this._ws?.readyState === WebSocket.OPEN) {
      this._ws.send(typeof obj === 'string' ? obj : JSON.stringify(obj));
    }
  }

  close() {
    this._closed = true;
    this._ws?.close();
  }

  get readyState() { return this._ws?.readyState ?? WebSocket.CLOSED; }
}
