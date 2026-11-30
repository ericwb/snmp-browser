/* Thin promise-based client for the snmp_browser_host native helper.
 *
 * Every SnmpHost owns one native port, which the browser backs with its own
 * helper process, so each browser tab has an independent SNMP session.
 *
 * Works in Chrome (chrome.*, reports disconnects in runtime.lastError) and
 * Firefox (browser.*, reports them in port.error).
 */

export const HOST_NAME = "snmp_browser_host";

/** The WebExtension API object: `browser` in Firefox, `chrome` in Chromium. */
export const ext = globalThis.browser ?? globalThis.chrome;

export class HostMissingError extends Error {}

export class SnmpHost {
  constructor() {
    this.port = null;
    this.nextId = 1;
    this.pending = new Map();
    this.chunks = new Map();
    this.onclose = null;
  }

  _ensurePort() {
    if (this.port) return this.port;
    const port = ext.runtime.connectNative(HOST_NAME);
    port.onMessage.addListener((msg) => this._onMessage(msg));
    port.onDisconnect.addListener((p) => {
      // Firefox puts the reason on the port; Chrome uses runtime.lastError
      // (reading it here also stops Chrome logging it as "unchecked").
      const why =
        (p && p.error && p.error.message) ||
        (ext.runtime.lastError && ext.runtime.lastError.message) ||
        "The SNMP helper exited.";
      this._fail(classify(why));
    });
    this.port = port;
    return port;
  }

  _fail(err) {
    for (const { reject } of this.pending.values()) reject(err);
    this.pending.clear();
    this.chunks.clear();
    this.port = null;
    if (this.onclose) this.onclose(err);
  }

  _onMessage(msg) {
    if (msg && typeof msg.chunk === "number") {
      const parts = this.chunks.get(msg.id) || [];
      parts[msg.chunk] = msg.data;
      this.chunks.set(msg.id, parts);
      if (parts.filter((p) => p !== undefined).length < msg.of) return;
      this.chunks.delete(msg.id);
      msg = JSON.parse(parts.join(""));
    }
    const waiter = this.pending.get(msg.id);
    if (!waiter) return;
    this.pending.delete(msg.id);
    if (msg.ok) waiter.resolve(msg.result);
    else waiter.reject(new Error(msg.error || "Unknown error"));
  }

  request(op, params = {}) {
    let port;
    try {
      port = this._ensurePort();
    } catch (err) {
      // Firefox throws synchronously when the permission or host is missing.
      return Promise.reject(classify(err.message || String(err)));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      port.postMessage({ id, op, ...params });
    });
  }

  close() {
    if (this.port) {
      this.port.disconnect();
      this.port = null;
    }
  }
}

/** Turn a browser's native-messaging failure text into an Error. */
export function classify(why) {
  const id = ext && ext.runtime && ext.runtime.id;
  if (/forbidden|not allowed|does not have permission/i.test(why)) {
    // The helper is registered, but for another extension ID.
    return new HostMissingError(
      `${why} The helper is registered for a different extension ID; re-run the installer ` +
        `with --extension-id ${id}.`,
    );
  }
  if (/not found|no such native application|manifest|not installed/i.test(why)) {
    return new HostMissingError(why);
  }
  return new Error(why);
}
