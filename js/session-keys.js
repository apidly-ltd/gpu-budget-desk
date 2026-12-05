// Keeps the visitor's LLM key in this tab's sessionStorage only.
//
// The browser runtime (runtime/byok.js, kept unchanged as the spec asks) saves setups in
// localStorage, and on localhost also in a cookie. This site never wants a key to outlive
// the tab, so before the runtime loads, this module:
//  - sends the runtime's saved-setup store to sessionStorage instead of localStorage,
//  - drops the runtime's loopback cookie, so no request ever carries a key,
//  - removes any setup an older visit left in localStorage or in that cookie.
// "Forget my key" (SessionKeys.forget) clears all of it at once.
// The key goes only from this tab to the LLM provider the visitor picks. This site has no
// server that could receive it.

/** Names the runtime uses (runtime/byok.js). */
const STORE_KEY = "nsweb-byok-profiles-v1";
const COOKIE_NAME = "nsweb_byok_profiles_v1";
const TAB_ITEMS = ["nsweb-byok-tab-key", "nsweb-byok-key", "nsweb-byok-router", "nsweb-byok-model"];

export class SessionKeys {
  static installed = false;

  /** Redirect the runtime's key storage to sessionStorage. Safe to call more than once. */
  static install() {
    if (SessionKeys.installed || typeof window === "undefined") return;
    SessionKeys.installed = true;
    let local = null;
    let session = null;
    try {
      local = window.localStorage;
      session = window.sessionStorage;
    } catch {
      return;
    }
    // An older visit's saved setup, keys included, goes away.
    try { local.removeItem(STORE_KEY); } catch {}
    SessionKeys.expireCookie();

    const proto = Object.getPrototypeOf(local);
    const setItem = proto.setItem;
    const getItem = proto.getItem;
    const removeItem = proto.removeItem;
    proto.setItem = function patchedSetItem(key, value) {
      if (this === local && key === STORE_KEY) return setItem.call(session, key, value);
      return setItem.call(this, key, value);
    };
    proto.getItem = function patchedGetItem(key) {
      if (this === local && key === STORE_KEY) return getItem.call(session, key);
      return getItem.call(this, key);
    };
    proto.removeItem = function patchedRemoveItem(key) {
      if (this === local && key === STORE_KEY) return removeItem.call(session, key);
      return removeItem.call(this, key);
    };

    // The runtime mirrors setups to a cookie on localhost. Drop those writes.
    const descriptor = Object.getOwnPropertyDescriptor(Document.prototype, "cookie");
    if (descriptor?.configurable !== false && descriptor?.set) {
      Object.defineProperty(document, "cookie", {
        configurable: true,
        get() {
          return descriptor.get.call(document);
        },
        set(value) {
          if (String(value).startsWith(`${COOKIE_NAME}=`) && !/Max-Age=0/i.test(String(value))) return;
          descriptor.set.call(document, value);
        },
      });
    }
  }

  /** Remove the runtime's loopback cookie, if a visit before this page set one. */
  static expireCookie() {
    try {
      document.cookie = `${COOKIE_NAME}=; Path=/; Max-Age=0; SameSite=Lax`;
    } catch {}
  }

  /** Clear every copy of the key and setup this site's runtime keeps, then reload. */
  static forget({ reload = true } = {}) {
    for (const name of [STORE_KEY, ...TAB_ITEMS]) {
      try { window.sessionStorage.removeItem(name); } catch {}
    }
    try { window.localStorage.removeItem(STORE_KEY); } catch {}
    SessionKeys.expireCookie();
    // The running engine still holds the key in memory until the page reloads.
    if (reload) window.location.reload();
  }

  /** True when this tab holds a key or saved setup. */
  static hasKey() {
    try {
      return [STORE_KEY, ...TAB_ITEMS].some((name) => Boolean(window.sessionStorage.getItem(name)));
    } catch {
      return false;
    }
  }
}
