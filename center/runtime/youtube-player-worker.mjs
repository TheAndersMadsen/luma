// INFERRED: Luma's YouTube player evaluator. It runs in a disposable process
// with no inherited credentials. The parent enforces the whole-process deadline.
import { getQuickJS } from "quickjs-emscripten";

// QuickJS implements modern ES natively but has no browser URL/base64 globals.
// Supplying only URL, URLSearchParams, atob, and btoa avoids parsing 273 KiB
// of unrelated core-js polyfills inside the WASM interpreter on every track,
// which previously consumed ~760-1000 ms on ARM64 servers and raced the 1 s cap.
const MINIMAL_BROWSER_SHIM = `
(function () {
  const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  globalThis.btoa = function btoa(value) {
    const str = String(value);
    let out = "";
    for (let i = 0; i < str.length; i += 3) {
      const a = str.charCodeAt(i);
      const b = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      const c = i + 2 < str.length ? str.charCodeAt(i + 2) : 0;
      if (a > 255 || b > 255 || c > 255) throw new Error("InvalidCharacterError");
      const n = (a << 16) | (b << 8) | c;
      out +=
        B64[(n >> 18) & 63] +
        B64[(n >> 12) & 63] +
        (i + 1 < str.length ? B64[(n >> 6) & 63] : "=") +
        (i + 2 < str.length ? B64[n & 63] : "=");
    }
    return out;
  };
  globalThis.atob = function atob(value) {
    let str = String(value).replace(/[\\t\\n\\f\\r ]+/g, "");
    if (str.length % 4 === 1) throw new Error("InvalidCharacterError");
    str = str.replace(/=+$/, "");
    let out = "";
    let buf = 0;
    let bits = 0;
    for (let i = 0; i < str.length; i += 1) {
      const idx = B64.indexOf(str[i]);
      if (idx < 0) throw new Error("InvalidCharacterError");
      buf = (buf << 6) | idx;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        out += String.fromCharCode((buf >> bits) & 255);
      }
    }
    return out;
  };
  function safeDecodeComponent(part) {
    const replaced = part.replace(/\\+/g, " ");
    try {
      return decodeURIComponent(replaced);
    } catch {
      return replaced;
    }
  }
  function encodeParam(value) {
    return encodeURIComponent(value)
      .replace(/%20/g, "+")
      .replace(/[!'()~]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
  }
  class URLSearchParams {
    constructor(init = "") {
      this._entries = [];
      this._onChange = null;
      if (typeof init === "string") {
        const s = init.startsWith("?") ? init.slice(1) : init;
        if (s) {
          for (const part of s.split("&")) {
            if (!part) continue;
            const eq = part.indexOf("=");
            const key = eq < 0 ? part : part.slice(0, eq);
            const val = eq < 0 ? "" : part.slice(eq + 1);
            this._entries.push([safeDecodeComponent(key), safeDecodeComponent(val)]);
          }
        }
      } else if (init && typeof init[Symbol.iterator] === "function") {
        for (const pair of init) {
          const items = Array.from(pair);
          if (items.length !== 2) throw new TypeError("Invalid URLSearchParams tuple");
          this._entries.push([String(items[0]), String(items[1])]);
        }
      } else if (init && typeof init === "object") {
        for (const [k, v] of Object.entries(init)) {
          this._entries.push([String(k), String(v)]);
        }
      }
    }
    get size() { return this._entries.length; }
    _sync() { if (this._onChange) this._onChange(); }
    append(name, value) {
      this._entries.push([String(name), String(value)]);
      this._sync();
    }
    delete(name, value) {
      const k = String(name);
      const hasVal = value !== undefined;
      const v = hasVal ? String(value) : "";
      this._entries = this._entries.filter(([ek, ev]) =>
        ek !== k || (hasVal && ev !== v),
      );
      this._sync();
    }
    get(name) {
      const k = String(name);
      const found = this._entries.find(([ek]) => ek === k);
      return found ? found[1] : null;
    }
    getAll(name) {
      const k = String(name);
      return this._entries.filter(([ek]) => ek === k).map(([, ev]) => ev);
    }
    has(name, value) {
      const k = String(name);
      const hasVal = value !== undefined;
      const v = hasVal ? String(value) : "";
      return this._entries.some(([ek, ev]) => ek === k && (!hasVal || ev === v));
    }
    set(name, value) {
      const k = String(name);
      const v = String(value);
      let updated = false;
      const next = [];
      for (const [ek, ev] of this._entries) {
        if (ek === k) {
          if (!updated) {
            next.push([k, v]);
            updated = true;
          }
        } else {
          next.push([ek, ev]);
        }
      }
      if (!updated) next.push([k, v]);
      this._entries = next;
      this._sync();
    }
    sort() {
      this._entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      this._sync();
    }
    forEach(callback, thisArg) {
      for (const [k, v] of this._entries) callback.call(thisArg, v, k, this);
    }
    entries() { return this._entries[Symbol.iterator](); }
    keys() { return this._entries.map(([k]) => k)[Symbol.iterator](); }
    values() { return this._entries.map(([, v]) => v)[Symbol.iterator](); }
    [Symbol.iterator]() { return this.entries(); }
    toString() {
      return this._entries.map(([k, v]) => encodeParam(k) + "=" + encodeParam(v)).join("&");
    }
  }
  class URL {
    constructor(input, base) {
      let raw = String(input);
      let match = /^([a-zA-Z][a-zA-Z0-9+.-]*):\\/\\/([^\\/?#]*)([^?#]*)(\\?[^#]*)?(#.*)?$/.exec(raw);
      if (!match && base !== undefined) {
        const b = base instanceof URL ? base : new URL(base);
        if (raw.startsWith("//")) raw = b.protocol + raw;
        else if (raw.startsWith("/")) raw = b.origin + raw;
        else if (raw.startsWith("?")) raw = b.origin + b.pathname + raw;
        else if (raw.startsWith("#")) raw = b.origin + b.pathname + b.search + raw;
        else raw = b.origin + b.pathname.replace(/[^/]*$/, "") + raw;
        match = /^([a-zA-Z][a-zA-Z0-9+.-]*):\\/\\/([^\\/?#]*)([^?#]*)(\\?[^#]*)?(#.*)?$/.exec(raw);
      }
      if (!match) throw new TypeError("Invalid URL");
      this.protocol = match[1].toLowerCase() + ":";
      let authority = match[2];
      this.username = "";
      this.password = "";
      const at = authority.lastIndexOf("@");
      if (at >= 0) {
        const creds = authority.slice(0, at);
        authority = authority.slice(at + 1);
        const colon = creds.indexOf(":");
        if (colon >= 0) {
          this.username = creds.slice(0, colon);
          this.password = creds.slice(colon + 1);
        } else {
          this.username = creds;
        }
      }
      this.host = authority.toLowerCase();
      const portColon = this.host.lastIndexOf(":");
      if (portColon >= 0 && !this.host.endsWith("]")) {
        this.hostname = this.host.slice(0, portColon);
        this.port = this.host.slice(portColon + 1);
      } else {
        this.hostname = this.host;
        this.port = "";
      }
      this.origin = this.protocol + "//" + this.host;
      this.pathname = match[3] || "/";
      this._search = match[4] || "";
      this.hash = match[5] || "";
      this.searchParams = new URLSearchParams(this._search);
      this._bindParams();
    }
    _bindParams() {
      this.searchParams._onChange = () => {
        const qs = this.searchParams.toString();
        this._search = qs ? "?" + qs : "";
      };
    }
    get search() { return this._search; }
    set search(value) {
      const s = String(value);
      this._search = s ? (s.startsWith("?") ? s : "?" + s) : "";
      this.searchParams = new URLSearchParams(this._search);
      this._bindParams();
    }
    get href() {
      const auth = this.username || this.password
        ? this.username + (this.password ? ":" + this.password : "") + "@"
        : "";
      return this.protocol + "//" + auth + this.host + this.pathname + this._search + this.hash;
    }
    set href(value) {
      const parsed = new URL(value);
      this.protocol = parsed.protocol;
      this.username = parsed.username;
      this.password = parsed.password;
      this.host = parsed.host;
      this.hostname = parsed.hostname;
      this.port = parsed.port;
      this.origin = parsed.origin;
      this.pathname = parsed.pathname;
      this._search = parsed._search;
      this.hash = parsed.hash;
      this.searchParams = parsed.searchParams;
      this._bindParams();
    }
    toString() { return this.href; }
    toJSON() { return this.href; }
  }
  globalThis.URLSearchParams = URLSearchParams;
  globalThis.URL = URL;
})();
`;

const HARDEN_PLAYER_REALM = `
for (const value of [
  Function,
  (async function() {}).constructor,
  (function*() {}).constructor,
]) {
  Object.defineProperty(value.prototype, "constructor", {
    value: undefined,
    writable: false,
    configurable: false,
  });
}
for (const name of [
  "eval",
  "Function",
  "XMLHttpRequest",
  "WebSocket",
  "Worker",
  "SharedWorker",
]) {
  Object.defineProperty(globalThis, name, {
    value: undefined,
    writable: false,
    configurable: false,
  });
}
`;

process.stdin.setEncoding("utf8");
let input = "";
for await (const bytes of process.stdin) {
  input += bytes.toString();
  if (Buffer.byteLength(input) > 13 * 1024 * 1024) process.exit(1);
}
const { script, values } = JSON.parse(input);
try {
  // QuickJS has no host objects or filesystem/network APIs. The minimal shim
  // supplies URL, URLSearchParams, atob, and btoa inside that interpreter.
  const runtime = await getQuickJS();
  const deadline = Date.now() + 1_800;
  const result = runtime.evalCode(`
    ${MINIMAL_BROWSER_SHIM}
    ${HARDEN_PLAYER_REALM}
    for (const [name, value, absent] of ${JSON.stringify(values)}) {
      Object.defineProperty(globalThis, name, { value: absent ? undefined : value });
    }
    const result = (function() {\n${script}\n})();
    if (typeof result !== "object" || result === null || Array.isArray(result)) {
      throw new Error("invalid result");
    }
    const output = {};
    for (const name of ["n", "sig"]) {
      const value = Reflect.get(result, name);
      if (value !== undefined) {
        if (typeof value !== "string" || value.length > 16 * 1024 || /["\\\\\\u0000-\\u001f\\u007f\\u2028\\u2029]/u.test(value)) {
          throw new Error("invalid result");
        }
        output[name] = value;
      }
    }
    JSON.stringify(output);
  `, {
    memoryLimitBytes: 32 * 1024 * 1024,
    maxStackSizeBytes: 512 * 1024,
    shouldInterrupt: () => Date.now() >= deadline,
  });
  if (typeof result !== "string") throw new Error("invalid result");
  process.stdout.write(result);
} catch {
  process.exitCode = 1;
}
