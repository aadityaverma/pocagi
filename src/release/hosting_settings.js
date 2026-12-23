// "Help host pocagi" settings bridge (R0 9.5, 9.6, 12.6; D2: off by default, opt-in only).
//
// globalThis.pocagiHosting is what the egui settings panel talks to. It stores the
// user's choice in localStorage and pushes it into the bundle hub (`pocagiBundle`,
// created by `installBundlePeers` in peer.js) through `hub.configure(...)`. The hub
// may be created after this module loads, so `pocagiBundle` is watched and configured
// the moment it appears. Nothing here serves anything: with no stored choice the
// effective state is `enabled: false`.
//
//   get()      -> settings {enabled, dailyMB, maxUploads, notOnMobileData}
//   set(patch) -> settings (validated, persisted, applied)
//   status()   -> {enabled, serving, reason, build, peers, servedToday, dailyCap, ...}
//   consent    -> the D2 text shown next to the toggle
//
// The user's "not on mobile data" option is on top of peer.js's own mobile rule: when
// it is on, the hub is switched off while `navigator.connection.type` is "cellular" or
// Save-Data is set, on any device. Unknown connection types are not blocked here
// (peer.js already refuses unknown types on mobile).

export const STORAGE_KEY = "pocagi.hosting.v1";
export const MB = 1_000_000;
export const DEFAULTS = Object.freeze({ enabled: false, dailyMB: 500, maxUploads: 2, notOnMobileData: true });
export const LIMITS = Object.freeze({ dailyMB: [10, 5000], maxUploads: [1, 2] });

export const CONSENT_TEXT =
  "Other pocagi visitors will connect to your browser to download pocagi itself from you. " +
  "While this is on, the peers you serve can see your IP address, and they can see that the traffic is pocagi traffic. " +
  "Only the public, signed pocagi app files are shared: never your documents, chats or models. " +
  "You can turn it off at any time. It is off unless you turn it on.";

const clamp = (v, [lo, hi], dflt) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
};

/** Validate a stored or incoming object into a full settings object. Unknown or bad fields fall back to defaults. */
export function normalize(o, base = DEFAULTS) {
  const s = o && typeof o === "object" ? o : {};
  const pick = (k) => (s[k] === undefined ? base[k] : s[k]);
  return {
    enabled: pick("enabled") === true,
    dailyMB: clamp(pick("dailyMB"), LIMITS.dailyMB, DEFAULTS.dailyMB),
    maxUploads: clamp(pick("maxUploads"), LIMITS.maxUploads, DEFAULTS.maxUploads),
    notOnMobileData: pick("notOnMobileData") !== false,
  };
}

/** True when the connection looks metered: cellular type or Save-Data. */
export function onMobileData(nav) {
  const c = nav?.connection;
  return !!c && (c.type === "cellular" || c.saveData === true);
}

export function createHostingSettings({ storage, getHub, nav, meter, doc } = {}) {
  let settings = { ...DEFAULTS };
  try {
    const raw = storage?.getItem?.(STORAGE_KEY);
    if (raw) settings = normalize(JSON.parse(raw));
  } catch {
    settings = { ...DEFAULTS };
  }
  const subs = new Set();

  const effectiveEnabled = () => settings.enabled && !(settings.notOnMobileData && onMobileData(nav));
  const capsFor = () => ({
    enabled: effectiveEnabled(),
    dailyBytes: settings.dailyMB * MB,
    maxUploads: settings.maxUploads,
  });
  const apply = (hub = getHub?.()) => {
    try {
      hub?.configure?.(capsFor());
    } catch {
      /* the hub is best effort */
    }
  };
  const emit = () => {
    for (const fn of [...subs]) {
      try {
        fn(api.get());
      } catch {
        /* subscriber bug */
      }
    }
  };

  const api = {
    consent: CONSENT_TEXT,
    defaults: { ...DEFAULTS },
    get: () => ({ ...settings }),
    set(patch) {
      settings = normalize(patch, settings);
      try {
        storage?.setItem?.(STORAGE_KEY, JSON.stringify(settings));
      } catch {
        /* private mode: the choice lasts for this page only */
      }
      apply();
      emit();
      return api.get();
    },
    apply,
    subscribe(fn) {
      subs.add(fn);
      return () => subs.delete(fn);
    },
    status() {
      const hub = getHub?.();
      const m = meter?.snapshot?.().hosting;
      let servedToday = 0;
      let peers = 0;
      let build = null;
      let serving = false;
      try {
        if (hub) {
          hub.rollDay?.();
          servedToday = Number(hub.budget?.total) || 0;
          const list = hub.committed?.() || [];
          build = list[0]?.build ?? null;
          for (const p of hub.peers?.values?.() || []) if (!p.bad) peers++;
          serving = !!hub.caps?.enabled && list.length > 0 && servedToday < settings.dailyMB * MB;
        }
      } catch {
        /* partial status is fine */
      }
      let reason = "ready";
      if (!settings.enabled) reason = "off";
      else if (settings.notOnMobileData && onMobileData(nav)) reason = "mobile-data";
      else if (!hub) reason = "no-hub";
      else if (servedToday >= settings.dailyMB * MB) reason = "daily-cap";
      else if (!(hub.committed?.() || []).length) reason = "no-build";
      else if (doc && doc.visibilityState === "hidden") reason = "hidden";
      return {
        enabled: settings.enabled,
        serving: serving && reason === "ready",
        reason,
        build,
        peers,
        servedToday,
        servedSession: Number(m?.sent) || 0,
        dailyCap: settings.dailyMB * MB,
      };
    },
  };
  return api;
}

/**
 * Browser wiring: publishes `globalThis.pocagiHosting` and configures `pocagiBundle`
 * whenever it appears (an accessor on the global catches a later `installBundlePeers`).
 */
export function installHostingSettings(g = globalThis) {
  if (g.pocagiHosting) return g.pocagiHosting;
  let hub = g.pocagiBundle;
  const api = createHostingSettings({
    storage: (() => {
      try {
        return g.localStorage;
      } catch {
        return undefined;
      }
    })(),
    getHub: () => hub,
    nav: g.navigator,
    meter: g.pocagiMeter,
    doc: g.document,
  });
  try {
    Object.defineProperty(g, "pocagiBundle", {
      configurable: true,
      enumerable: true,
      get: () => hub,
      set: (h) => {
        hub = h;
        api.apply(h);
      },
    });
  } catch {
    /* frozen global: the settings still apply on the next set() */
  }
  try {
    g.navigator?.connection?.addEventListener?.("change", () => api.apply());
  } catch {
    /* not available */
  }
  g.pocagiHosting = api;
  api.apply();
  return api;
}

if (typeof document !== "undefined" && typeof globalThis.window !== "undefined" && !globalThis.__POCAGI_NO_HOSTING) {
  try {
    installHostingSettings(globalThis);
  } catch {
    /* never break the page */
  }
}
