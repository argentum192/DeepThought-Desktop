// Minimal DOM + in-memory IndexedDB + localStorage harness to execute the REAL public/daily.js.
// Adapted from acceptance-w-local.test.mjs pattern, with tracked timer cleanup on restore.

const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

export class FakeElement {
  constructor(tag = 'div', id = '') {
    this.tagName = tag.toUpperCase();
    this.id = id;
    this.children = [];
    this.listeners = {};
    this.style = {};
    this.dataset = {};
    this.textContent = '';
    this.value = '';
    this.defaultValue = '';
    this.className = '';
    this.disabled = false;
    this.hidden = false;
    this.open = false;
    this.files = [];
    this.title = '';
    this.src = '';
    this.naturalWidth = 0;
    this.classList = {
      _set: new Set(),
      add: (...c) => c.forEach((x) => this.classList._set.add(x)),
      remove: (...c) => c.forEach((x) => this.classList._set.delete(x)),
      toggle: (c, force) => {
        const next = force === undefined ? !this.classList._set.has(c) : force;
        if (next) this.classList._set.add(c);
        else this.classList._set.delete(c);
      },
      contains: (c) => this.classList._set.has(c),
    };
  }
  get valueAsNumber() {
    return Number.parseFloat(this.value);
  }
  append(...nodes) {
    for (const n of nodes) if (n !== undefined && n !== null) this.children.push(n);
  }
  appendChild(n) {
    if (n) this.children.push(n);
    return n;
  }
  add(node) { this.append(node); }
  showModal() { this.open = true; }
  close() { this.open = false; }
  focus() {}
  replaceChildren(...nodes) {
    this.children = [...nodes].filter((n) => n !== undefined && n !== null);
  }
  addEventListener(type, fn) {
    (this.listeners[type] ||= []).push(fn);
  }
  removeEventListener(type, fn) {
    this.listeners[type] = (this.listeners[type] || []).filter((f) => f !== fn);
  }
  dispatch(type, ev = {}) {
    for (const fn of this.listeners[type] || []) {
      const r = fn({ target: this, ...ev });
      if (r && typeof r.catch === 'function') r.catch(() => {});
    }
  }
  setAttribute(k, v) {
    this[k] = v;
  }
  getAttribute(k) {
    return this[k] ?? null;
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, width: 800, height: 600 };
  }
  querySelector() {
    return new FakeElement('div');
  }
  scrollIntoView() {}
  remove() {}
  click() {}
}

export function makeFakeIndexedDB(backingMaps) {
  return {
    open(name, version) {
      const req = {};
      let maps = backingMaps.get(name);
      const isNew = !maps;
      if (!maps) {
        maps = new Map();
        backingMaps.set(name, maps);
      }
      queueMicrotask(() => {
        const db = {
          createObjectStore(storeName) {
            if (!maps.has(storeName)) maps.set(storeName, new Map());
            return maps.get(storeName);
          },
          transaction(storeName) {
            if (!maps.has(storeName)) maps.set(storeName, new Map());
            const m = maps.get(storeName);
            let pending = 0;
            const writes = new Map();
            const tx = {
              error: null, oncomplete: null, onabort: null, aborted: false,
              abort() {
                this.aborted = true;
                queueMicrotask(() => this.onabort?.());
              },
            };
            function schedule(fn) {
              pending++;
              queueMicrotask(() => {
                if (tx.aborted) return;
                fn();
                if (--pending || tx.aborted) return;
                for (const [key, value] of writes) m.set(key, value);
                tx.oncomplete?.();
              });
            }
            tx.objectStore = () => ({
              get(key) {
                const r = { result: undefined };
                const compound = JSON.stringify(key);
                schedule(() => {
                  r.result = structuredClone(m.get(compound));
                  r.onsuccess?.();
                });
                return r;
              },
              put(value, key) {
                const compound = JSON.stringify(key);
                schedule(() => writes.set(compound, structuredClone(value)));
                return { result: key };
              },
            });
            return tx;
          },
        };
        req.result = db;
        if (version && isNew && req.onupgradeneeded) req.onupgradeneeded({ target: req });
        queueMicrotask(() => {
          if (req.onsuccess) req.onsuccess();
        });
      });
      return req;
    },
  };
}

export function installDailyDomEnvironment({ htmlText, baseUrl, idbBacking, localStorageMap, downloads }) {
  const elements = new Map();
  const idRe = /<([a-zA-Z0-9]+)\b[^>]*\bid="([^"]+)"[^>]*>/g;
  let m;
  while ((m = idRe.exec(htmlText))) {
    const tag = m[1].toLowerCase();
    const id = m[2];
    const el = new FakeElement(tag, id);
    const valMatch = m[0].match(/\bvalue="([^"]*)"/);
    if (valMatch) {
      el.value = valMatch[1];
      el.defaultValue = valMatch[1];
    }
    if (/\bdisabled\b/.test(m[0])) el.disabled = true;
    elements.set(id, el);
  }

  const doc = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, new FakeElement('div', id));
      return elements.get(id);
    },
    createElement(tag) {
      const el = new FakeElement(tag);
      if (tag === 'canvas') {
        el.getContext = () => ({ drawImage() {}, save() {}, restore() {}, setTransform() {}, fillRect() {} });
        el.toDataURL = () => TINY_PNG_DATA_URL;
      } else if (tag === 'a') {
        el.click = () => {
          const blob = downloads.blobsByUrl.get(el.href);
          downloads.items.push({ name: el.download, blob });
        };
      }
      return el;
    },
    createTextNode(text) {
      return { textContent: text, nodeType: 3 };
    },
    body: new FakeElement('body'),
  };

  const localStorage = {
    getItem: (k) => (localStorageMap.has(k) ? localStorageMap.get(k) : null),
    setItem: (k, v) => localStorageMap.set(k, String(v)),
    removeItem: (k) => localStorageMap.delete(k),
  };

  let urlCounter = 0;
  const blobMap = new Map();
  downloads.blobsByUrl = blobMap;
  const prevCreateObjectURL = URL.createObjectURL;
  const prevRevokeObjectURL = URL.revokeObjectURL;
  URL.createObjectURL = (blob) => {
    const key = `blob:m8-synthetic-${++urlCounter}`;
    blobMap.set(key, blob);
    return key;
  };
  URL.revokeObjectURL = (key) => {
    blobMap.delete(key);
  };

  const prev = {
    document: globalThis.document,
    indexedDB: globalThis.indexedDB,
    localStorage: globalThis.localStorage,
    fetch: globalThis.fetch,
    createImageBitmap: globalThis.createImageBitmap,
    Option: globalThis.Option,
    setTimeout: globalThis.setTimeout,
  };
  const realFetch = globalThis.fetch;
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const pendingTimers = new Set();
  const setTimeoutShim = (fn, ms, ...args) => {
    const id = realSetTimeout((...a) => {
      pendingTimers.delete(id);
      fn(...a);
    }, ms, ...args);
    pendingTimers.add(id);
    if (ms >= 10000) id.unref?.();
    return id;
  };

  globalThis.setTimeout = setTimeoutShim;
  globalThis.document = doc;
  globalThis.indexedDB = makeFakeIndexedDB(idbBacking);
  globalThis.localStorage = localStorage;
  globalThis.fetch = (input, init) => {
    const s = String(input);
    const url = s.startsWith('http') ? s : baseUrl + s;
    return realFetch(url, init);
  };
  globalThis.createImageBitmap = async () => ({ width: 800, height: 600, close() {} });
  globalThis.Option = class Option {
    constructor(text, value) {
      this.text = text;
      this.value = value;
    }
  };

  return {
    elements,
    pendingTimerCount: () => pendingTimers.size,
    restore() {
      for (const id of pendingTimers) realClearTimeout(id);
      pendingTimers.clear();
      URL.createObjectURL = prevCreateObjectURL;
      URL.revokeObjectURL = prevRevokeObjectURL;
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete globalThis[k];
        else globalThis[k] = v;
      }
    },
  };
}

export function collectInputs(node, out = []) {
  if (!node) return out;
  if (node.tagName === 'INPUT') out.push(node);
  for (const c of node.children || []) collectInputs(c, out);
  return out;
}

export async function waitForCondition(fn, message, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const v = fn();
      if (v) return v;
    } catch {}
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for: ${typeof message === 'function' ? message() : message}`);
}
