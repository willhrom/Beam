// Beam web client. Also runs inside the Mac app, which adds a native bridge
// (window.webkit.messageHandlers.beam) for notifications and saving to Downloads.
"use strict";

const CHUNK = 256 * 1024;            // the largest message every browser accepts
const HIGH_WATER = 8 * 1024 * 1024;  // how far ahead of the network we read
const OFFER_TIMEOUT = 120000;
// Native hosts: the Mac app (WKWebView) or the Windows app (WebView2).
const native = (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.beam) ||
  (window.chrome && window.chrome.webview && new URLSearchParams(location.search).get("app") === "windows" ? { postMessage: (o) => window.chrome.webview.postMessage(o) } : null);
const nativeKind = native ? (window.webkit ? "mac" : "windows") : null;
const revealLabel = nativeKind === "windows" ? "Show in folder" : "Show in Finder";
const $ = (s) => document.querySelector(s);
if (nativeKind) document.body.classList.add("native-" + nativeKind);

// ---------- small utils ----------
const enc = new TextEncoder();
// Beam's server. In a browser that's where this page came from; the Mac and Windows apps carry their
// own copy of the page (so the window works with no internet) and tell it where the server is.
const SERVER = (/^(https:\/\/[\w.-]+|http:\/\/(localhost|127\.0\.0\.1))(:\d+)?$/.test(window.beamServer || "") ? window.beamServer : location.origin).replace(/\/$/, "");
// Messages from the server or another device: anything that isn't a JSON object is ignored, not thrown.
const parseMsg = (s) => { try { const m = JSON.parse(s); return m && typeof m === "object" ? m : null; } catch { return null; } };
const b64 = (buf) => {
  const u = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
  return btoa(s);
};
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha256 = async (bytes) => new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
const randId = () => hex(crypto.getRandomValues(new Uint8Array(8)));
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
// The progress ring around a device you're sending to. Its box is a fixed 80×80 px centred on the 68 px
// avatar (see .avatar .ring in style.css), and the arc is drawn in the same 80-unit space, so the ring
// sits exactly on the avatar in every browser. The arc starts at 12 o'clock and is hidden at rest, so a
// zero-length round cap never shows as a stray dot.
const RING_R = 37, RING_C = 2 * Math.PI * RING_R;
const RING = `<svg class="ring" viewBox="0 0 80 80" width="80" height="80" aria-hidden="true"><circle class="track" cx="40" cy="40" r="${RING_R}"/><circle class="arc" cx="40" cy="40" r="${RING_R}" transform="rotate(-90 40 40)" stroke-dasharray="${RING_C.toFixed(2)}" stroke-dashoffset="${RING_C.toFixed(2)}"/></svg>`;
// Things leave the screen the way they arrived instead of vanishing: a short fade-and-drop, then
// removed. Ids are taken off first so nothing finds the element while it goes.
const motionOff = () => !window.matchMedia || window.matchMedia("(prefers-reduced-motion: reduce)").matches || document.documentElement.classList.contains("away");
function leave(el, frames, ms = 200) {
  if (!el || el._leaving) return;
  el._leaving = true;
  el.removeAttribute("id");
  delete el.dataset.id; delete el.dataset.tid;
  el.style.pointerEvents = "none";
  if (!el.isConnected || motionOff() || !el.animate) return el.remove();
  el.animate(frames || [{ opacity: 1 }, { opacity: 0, transform: "translateY(6px) scale(.97)" }],
    { duration: ms, easing: "cubic-bezier(.4, 0, 1, 1)", fill: "forwards" }).onfinish = () => el.remove();
}
const fmtSize = (n) => (n < 1024 ? n + " B" : n < 1048576 ? (n / 1024).toFixed(0) + " KB" : n < 1073741824 ? (n / 1048576).toFixed(1) + " MB" : (n / 1073741824).toFixed(2) + " GB");
// A received file's name, made safe: no folders, no characters Windows can't use, no invisible
// direction/zero-width characters (which can disguise "evil.exe" as "evil-exe.png"), and not a Windows
// device name like CON or NUL.
const cleanName = (n) => {
  let s = String(n || "file").replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g, "").replace(/[\/\\:*?"<>|\u0000-\u001f\u007f]/g, "_").replace(/^[.\s]+/, "").replace(/[.\s]+$/, "").slice(0, 180);
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(s)) s = "_" + s;
  return s || "file";
};
// A folder path inside a transfer, like "Trip/Day 1": each part cleaned, nothing that climbs out.
const cleanPath = (p) => String(p || "").split(/[\/\\]+/).filter((x) => x && x !== "." && x !== "..").map((x) => cleanName(x)).slice(0, 20).join("/");
// The relative path a browser gives a file picked or dropped as part of a folder.
// How far a transfer really is: on the sending side, bytes still queued in the connection don't count yet.
const shownDone = (t) => Math.max(0, t.done - (t.dir === "out" && t.dc && t.dc.readyState === "open" ? t.dc.bufferedAmount : 0));
const relPathOf = (f) => (f.beamPath !== undefined ? f.beamPath : f.webkitRelativePath || "").split("/").slice(0, -1).join("/");
const store = {
  get: (k, d) => { try { const v = localStorage.getItem("beam." + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set: (k, v) => { try { localStorage.setItem("beam." + k, JSON.stringify(v)); backupSettings(); } catch {} },
};
// The Mac and Windows apps keep a copy of these settings (name, pairings, pinned devices…) in their
// own folder, so a cleared web storage can't reset them. History stays here; it's only a log.
let backupTimer = 0;
function backupSettings() {
  if (!native || GUEST) return;
  clearTimeout(backupTimer);
  backupTimer = setTimeout(() => {
    const kv = {};
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith("beam.") && k !== "beam.history" && k !== "beam.guestName") kv[k] = localStorage.getItem(k);
    }
    native.postMessage({ op: "saveKv", kv: JSON.stringify(kv) });
  }, 800);
}
// Ask the app for what it kept: this device's login key and the settings copy.
function nativeBoot() {
  return new Promise((res) => {
    if (!native || GUEST) return res(null);
    const timer = setTimeout(() => res(null), 3000);   // an older app that doesn't know: carry on as before
    window.__beamBoot = (d) => { clearTimeout(timer); window.__beamBoot = null; res(d || {}); };
    native.postMessage({ op: "getBoot" });
  });
}

function guessKind() {
  if (nativeKind) return nativeKind;
  const ua = navigator.userAgent;
  if (/iPhone|iPod/.test(ua)) return "iphone";
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return "ipad";
  if (/Android/.test(ua)) return "android";
  if (/Macintosh/.test(ua)) return "mac";
  if (/Windows/.test(ua)) return "windows";
  if (/CrOS/.test(ua)) return "chromebook";
  return "web";
}
// What this device physically is. The Mac and Windows apps know for sure (a built-in battery means a
// laptop) and tell the page through window.beamForm; a browser can tell phones and tablets apart.
function guessForm() {
  if (native) return ["laptop", "desktop", "tablet", "allinone", "mini", "studio", "tower"].includes(window.beamForm) ? window.beamForm : null;
  const ua = navigator.userAgent;
  if (/iPhone|iPod/.test(ua)) return "phone";
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return "tablet";
  if (/Android/.test(ua)) return /Mobile/.test(ua) ? "phone" : "tablet";
  return null; // a computer's browser can't tell a laptop from a desktop
}
function defaultName(kind) {
  return { iphone: "iPhone", ipad: "iPad", android: "Android", mac: "Mac", windows: "Windows PC", chromebook: "Chromebook" }[kind] || "Browser";
}

// ---------- identity (ECDSA P-256 key kept in IndexedDB, private part not extractable) ----------
function idb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open("beam", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("kv");
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function idbGet(k) {
  const db = await idb();
  return new Promise((res) => { const r = db.transaction("kv").objectStore("kv").get(k); r.onsuccess = () => res(r.result); r.onerror = () => res(undefined); });
}
async function idbSet(k, v) {
  const db = await idb();
  return new Promise((res, rej) => { const t = db.transaction("kv", "readwrite"); t.objectStore("kv").put(v, k); t.oncomplete = res; t.onerror = () => rej(t.error); });
}

const EC = { name: "ECDSA", namedCurve: "P-256" };
const Id = {
  keys: null, pub: "", id: "", pending: null,
  async use(k) { this.keys = k; this.pub = k.pub; this.id = await idFromPub(k.pub); },
  async load(boot) {
    // In the Mac and Windows apps the login key lives with the app (it survives restarts, updates and
    // cleared web storage). The page only ever holds a copy it can sign with.
    if (boot) {
      if (boot.identity) {
        try {
          const j = JSON.parse(boot.identity);
          const priv = await crypto.subtle.importKey("jwk", j, EC, false, ["sign"]);
          const pubKey = await crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", x: j.x, y: j.y, ext: true }, EC, true, ["verify"]);
          return this.use({ priv, pub: b64(await crypto.subtle.exportKey("spki", pubKey)) });
        } catch (e) { console.warn("saved login key unreadable", e); }
      }
      const kp = await crypto.subtle.generateKey(EC, true, ["sign", "verify"]);
      const jwk = await crypto.subtle.exportKey("jwk", kp.privateKey);
      const fresh = { priv: await crypto.subtle.importKey("jwk", jwk, EC, false, ["sign"]), pub: b64(await crypto.subtle.exportKey("spki", kp.publicKey)), jwk };
      const old = await idbGet("identity").catch(() => null);   // the apps' own copy of the page may have no browser database
      // Already set up here with the old kind of key: keep using it until the account has moved to the new one.
      if (old && old.priv) { this.pending = fresh; return this.use(old); }
      native.postMessage({ op: "saveIdentity", jwk: JSON.stringify(jwk) });
      return this.use(fresh);
    }
    let k = await idbGet("identity");
    if (!k) {
      const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
      k = { priv: kp.privateKey, pub: b64(await crypto.subtle.exportKey("spki", kp.publicKey)) };
      await idbSet("identity", k);
    }
    this.keys = k;
    this.pub = k.pub;
    this.id = await idFromPub(k.pub);
  },
  async sign(text, keys = this.keys) {
    return b64(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.priv, enc.encode(text)));
  },
  // Switch to the app-kept key (after the server moved this device's sign-in to it).
  async adopt() {
    const k = this.pending;
    if (!k) return;
    native.postMessage({ op: "saveIdentity", jwk: JSON.stringify(k.jwk) });
    try { await idbSet("identity", null); } catch {}
    this.pending = null;
    await this.use({ priv: k.priv, pub: k.pub });
  },
};
async function idFromPub(pubB64) { return hex(await sha256(unb64(pubB64))).slice(0, 32); }
async function verifySig(pubB64, sigB64, text) {
  try {
    const key = await crypto.subtle.importKey("spki", unb64(pubB64), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, unb64(sigB64), enc.encode(text));
  } catch { return false; }
}
// Six digits both devices show while pairing. If the server tampered with keys, they won't match.
async function safetyCode(pubA, pubB) {
  const [x, y] = [pubA, pubB].sort();
  const h = await sha256(enc.encode(x + "|" + y));
  const n = (((h[0] << 24) >>> 0) + (h[1] << 16) + (h[2] << 8) + h[3]) % 1000000;
  const s = String(n).padStart(6, "0");
  return s.slice(0, 3) + " " + s.slice(3);
}
const shortId = (id) => (id.slice(0, 4) + "-" + id.slice(4, 8)).toUpperCase();

// ---------- state ----------
const kind = guessKind();
const form = guessForm();
const myModel = native && typeof window.beamModel === "string" ? window.beamModel.slice(0, 40) : "";
const myLook = lookFor(kind, form, native && typeof window.beamMaker === "string" ? window.beamMaker : "", myModel);
// Opened from a guest QR code / link: no account, just send to the device that made it.
const GUEST = new URLSearchParams(location.search).get("g") || null;
if (GUEST) document.documentElement.classList.add("guest-mode");
const S = {
  name: store.get("name", defaultName(kind)),
  autoAccept: store.get("autoAccept", true),
  convert: store.get("convert", true),
  openLinks: store.get("openLinks", true),
  paired: store.get("paired", {}), // id -> {pub, name, kind}
  peers: [],
  offline: [], // my account's devices that aren't connected right now
  ice: [{ urls: ["stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"] }],
  online: false,
  tx: new Map(), // tid -> transfer
  pairing: null,
};
const savePaired = () => store.set("paired", S.paired);
const sameDevice = (a, b) => a && b && String(a.name || "").trim().toLowerCase() === String(b.name || "").trim().toLowerCase() && (a.kind || "") === (b.kind || "");
// Pair (or re-pair) a device. A re-pair after a reinstall or sign-in trouble comes with a new device
// key, so the old entry with the same name and kind is replaced instead of piling up.
function addPaired(id, entry) {
  for (const [oid, o] of Object.entries(S.paired)) if (oid !== id && sameDevice(o, entry)) delete S.paired[oid];
  S.paired[id] = { ...entry, at: Date.now() };
}
// Leftovers from devices that came back with a new key: older pairings of the same device, pairings
// with my own devices (they don't need one), and my account's offline copies of a device I still have.
function duplicates() {
  const online = new Map(S.peers.map((p) => [p.id, p]));
  const mine = new Set(S.peers.concat(S.offline || [], S.offlineAll || []).filter((p) => p.mine !== false && (p.mine || p.offline)).map((p) => p.id));
  const pairs = [];
  const entries = Object.entries(S.paired);
  for (const [id, p] of entries) {
    if (mine.has(id)) { pairs.push(id); continue; }
    const twins = entries.filter(([oid, o]) => oid !== id && sameDevice(o, p));
    if (!twins.length) continue;
    const score = ([oid, o], i) => (online.has(oid) ? 1e15 : 0) + (o.at || 0) + i;   // online now, then newest
    const ranked = entries.map((e, i) => [e, score(e, i)]).filter(([[oid, o]]) => oid === id || sameDevice(o, p)).sort((a, b) => b[1] - a[1]);
    if (ranked[0][0][0] !== id) pairs.push(id);
  }
  const all = (S.offlineAll || []).filter((d) => d.id !== Id.id);
  const devices = all.filter((d) => {
    if (isFav(d.id)) return false;
    return S.peers.some((p) => p.mine && sameDevice(p, d)) || all.some((o) => o.id !== d.id && sameDevice(o, d) && (o.seen || 0) > (d.seen || 0));
  }).map((d) => d.id);
  return { pairs: [...new Set(pairs)], devices };
}

// ---------- server connection ----------
let ws, wsTimer, backoff = 1000;
// One connection at a time. Opening a second one from the same device made the server swap them, each
// close made the page reconnect, and the two kicked each other off forever ("Looking for devices" on loop).
function connect(force) {
  clearTimeout(wsTimer);
  if (!force && ws && (ws.readyState === 0 || ws.readyState === 1)) return; // already connected or connecting
  if (ws) { const old = ws; old.onclose = old.onmessage = null; try { old.close(); } catch {} }
  S.replaced = false;
  const url = SERVER.replace(/^http/, "ws") + "/ws";
  const sock = (ws = new WebSocket(url));
  sock.onmessage = (e) => { if (sock !== ws || e.data === "pong") return; const m = parseMsg(e.data); if (m) onServer(m).catch((err) => console.error(err)); };
  sock.onclose = (e) => {
    if (sock !== ws) return; // an old connection closing: nothing to do with the current one
    S.online = false;
    S.peers = [];
    render();
    if (S.guestGone) return; // the guest link expired or was turned off: don't keep knocking
    // 4000: this same device connected again somewhere else (Beam open twice). Don't fight over it.
    if (e && e.code === 4000) { S.replaced = true; render(); return; }
    wsTimer = setTimeout(connect, backoff);
    backoff = Math.min(backoff * 2, 30000);
  };
}
const wsSend = (o) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); };
setInterval(() => { if (ws && ws.readyState === 1) ws.send("ping"); }, 30000);
// Relay credentials last a day; refresh them on devices that stay connected for days.
setInterval(() => { if (S.online && Date.now() - (S.iceAt || 0) > 4 * 3600 * 1000) wsSend({ t: "ice" }); }, 10 * 60 * 1000);
// Nothing to animate while the window can't be seen (the desktop apps spend most of their life hidden).
const markAway = () => document.documentElement.classList.toggle("away", document.hidden);
document.addEventListener("visibilitychange", markAway);
markAway();
document.addEventListener("visibilitychange", () => { if (!document.hidden && !S.replaced && (!ws || ws.readyState > 1)) { backoff = 1000; connect(); } });
window.addEventListener("online", () => { if (S.replaced) return; backoff = 1000; connect(); });

async function onServer(m) {
  switch (m.t) {
    case "rekey-ok":
      // The server moved this device's sign-in to the new key: reconnect with it.
      await Id.adopt();
      backoff = 1000;
      try { ws.close(); } catch {}
      break;
    case "challenge":
      // Beam was updated on the server: reload to pick up the new version (once nothing is moving).
      if (m.v) {
        if (S.serverVersion && m.v !== S.serverVersion) return reloadWhenIdle();
        S.serverVersion = m.v;
      }
      if (GUEST) { wsSend({ t: "hello", pub: Id.pub, sig: await Id.sign("beam-hello:" + m.nonce), name: store.get("guestName", "") || "Guest", kind, guest: GUEST }); break; }
      wsSend({ t: "hello", pub: Id.pub, sig: await Id.sign("beam-hello:" + m.nonce), name: S.name, kind, form, look: myLook, model: myModel || undefined, nearby: false, watch: Object.keys(S.paired), caps: ["offline", "inbox"] });
      break;
    case "welcome":
      if (m.id !== Id.id) console.warn("server id mismatch");
      // Moving to the app-kept login key: signed in, so ask the server to move the sign-in over; otherwise just switch.
      if (Id.pending && !m.guest) {
        if (m.login) { await Id.adopt(); try { ws.close(); } catch {} return; }
        wsSend({ t: "rekey", pub: Id.pending.pub, sig: await Id.sign("beam-rekey:" + Id.id + ":" + Id.pending.pub, Id.pending) });
      }
      if (m.guest) {
        S.guest = m.guest;
        S.user = null;
        S.online = true;
        backoff = 1000;
        if (Array.isArray(m.ice) && m.ice.length) S.ice = m.ice;
        S.iceAt = Date.now();
        if (store.get("guestName", "")) S.name = store.get("guestName", "") + " (guest)";
        if (!store.get("guestName", "")) guestWelcome(); else render();
        break;
      }
      if (m.login) {
        // This device isn't signed in to a Beam account yet.
        S.user = null;
        S.online = false;
        S.needSetup = !!m.setup;
        render();
        // Keep whatever is already typed if the same screen is showing (e.g. after a reconnect).
        const want = S.needSetup ? "setup" : S.signInMode === "code" && !S.pendingLogin ? "signin" : S.signInMode && S.signInMode !== "setup" ? S.signInMode : "signin";
        if (!S.authOpen || want !== S.signInMode) showSignIn(want);
        else authBusy(false);
        break;
      }
      S.user = m.user || null;
      S.signInMode = "signin";
      if (S.joinPrefill) { S.joinPrefill = null; toast("This device is already signed in. Open the invite link on the new person's device."); }
      if (S.authOpen) { hideSignIn(); toast("Signed in as " + (S.user ? S.user.name : "")); }
      S.online = true;
      backoff = 1000;
      if (Array.isArray(m.ice) && m.ice.length) S.ice = m.ice;
      S.iceAt = Date.now();
      render();
      restoreKept();
      break;
    case "relay-use":
      S.relayUse = m;
      renderRelayUse();
      break;
    case "ice":
      if (Array.isArray(m.ice) && m.ice.length) { S.ice = m.ice; S.iceAt = Date.now(); }
      break;
    case "inbox":
      onInbox(m);
      break;
    case "shortcut-key":
      renderShortcutKey(m);
      break;
    case "guest-link":
      renderGuestLink(m);
      break;
    case "pong":
      if (S.pingWait && S.pingWait.n === m.n) { S.pingWait.res(m); S.pingWait = null; }
      break;
    case "peers":
      // Devices you can send to now, and (separately) your account's devices that are offline.
      S.peers = (m.peers || []).filter((p) => !p.offline);
      S.offlineAll = (m.peers || []).filter((p) => p.offline);
      S.offline = rememberedDevices(S.peers, S.offlineAll);
      autoPairMine();
      if (S.pickOpen && S.pickRefresh) S.pickRefresh();
      // keep paired names fresh
      for (const p of S.peers) if (S.paired[p.id] && S.paired[p.id].pub === p.pub && S.paired[p.id].name !== p.name) { S.paired[p.id].name = p.name; savePaired(); }
      render();
      resumeWaiting();
      break;
    case "signal":
      await onSignal(m.from, m.data || {});
      break;
    case "error":
      if (m.code === "offline" && m.ref && S.tx.has(m.ref)) {
        const t = S.tx.get(m.ref);
        if (t.state === "reconnecting") dropped(t, t.gen); // keep trying until the resume window runs out
        else if (!["paused", "done", "failed"].includes(t.state)) fail(t, "Device went offline");
      }
      if (m.code === "busy" && m.ref && S.tx.has(m.ref)) {
        const t = S.tx.get(m.ref);
        if (!["paused", "done", "failed"].includes(t.state)) fail(t, "Too many sends at once. Wait a minute and try again");
      }
      break;
    case "pair-code":
      if (S.pairing && S.pairing.mode === "show") { S.pairing.code = m.code; showPairShow(); }
      break;
    case "pair-found":
      if (S.pairing && S.pairing.mode === "join") {
        S.pairing.peer = { id: m.id, pub: m.pub, name: m.name, kind: m.kind };
        if ((await idFromPub(m.pub)) !== m.id) return pairDone(false, "Key check failed");
        S.pairing.safety = await safetyCode(Id.pub, m.pub);
        showPairWaiting();
      }
      break;
    case "login-error":
      if (S.authOpen) authError(m.reason);
      break;
    case "login-2fa":
      // Right PIN; this account also wants a code from the authenticator app.
      if (S.authOpen && S.pendingLogin) showSignIn("code");
      break;
    case "account-tfa":
      if (S.user) { S.user.tfa = !!m.tfa; S.user.rc = m.rc || 0; }
      if (S.tfaOpen && !S.tfaStep) showTfa();
      break;
    case "2fa-setup":
      if (S.tfaOpen) showTfa({ setup: m });
      break;
    case "2fa-on":
      if (S.user) S.user.tfa = true;
      if (S.tfaOpen) showTfa({ codes: m.recovery, renewed: m.renewed });
      break;
    case "2fa-off":
      clearTimeout(S.tfaTimer);
      if (S.user) { S.user.tfa = false; S.user.rc = 0; }
      if (S.tfaOpen) showTfa();
      toast("Two-step sign-in is off");
      break;
    case "2fa-error":
      clearTimeout(S.tfaTimer);
      if (S.tfaOpen && $("#tfaErr")) { $("#tfaErr").textContent = m.reason; $("#tfaErr").hidden = false; const b = $("#tfaGo"); if (b) b.disabled = false; }
      else toast(m.reason);
      break;
    case "account-joined": {
      // Someone just used an invite. If it wasn't who it was meant for, the owner can remove them on the spot.
      const who = String(m.name || m.user || "Someone").slice(0, 40), dev = String(m.device || "a device").slice(0, 40);
      notify("account-joined", `${who} joined Beam`, `${who} used their invite on "${dev}". If that wasn't them, remove them in Settings › Account › Manage people.`, false);
      if (S.adminOpen) { wsSend({ t: "admin-list" }); break; }
      if (!$("#sheet").hidden) { toast(`${who} joined Beam on "${dev}"`); break; }
      openSheet(`<h2>${esc(who)} joined Beam</h2>
        <p>${esc(who)} (<b>${esc(m.user)}</b>) just used their invite on <b>${esc(dev)}</b>.</p>
        <p class="hint">If that wasn't them, the invite got out. Remove them now, then send a new invite privately.</p>
        <div class="actions"><button class="btn danger" id="jrm">Wasn't them: remove</button><button class="btn primary" id="jok">That's them</button></div>`);
      $("#jok").onclick = closeSheet;
      $("#jrm").onclick = () => { wsSend({ t: "admin-remove", user: m.user }); closeSheet(); toast(`Removed ${who}`); };
      break;
    }
    case "guest-expired":
      S.guestGone = true;
      guestGone("This link has expired");
      break;
    case "signed-out":
      if (GUEST) { S.guestGone = true; guestGone(m.reason || "This link was turned off"); break; }
      S.user = null;
      toast(m.reason || "Signed out");
      break;
    case "account-error":
      if (S.tfaOpen && $("#tfaErr")) { clearTimeout(S.tfaTimer); $("#tfaErr").textContent = m.reason; $("#tfaErr").hidden = false; const b = $("#tfaGo"); if (b) b.disabled = false; break; }
      toast(m.reason);
      break;
    case "account-alert": {
      // Someone signed in to this account on another device.
      const msg = `"${String(m.device || "A device").slice(0, 40)}" just signed in to your Beam account.`;
      notify("account-alert", "New sign-in to your account", msg + " If this wasn't you, change your PIN in Settings and ask the admin to sign that device out.", false);
      toast(msg);
      break;
    }
    case "account-ok":
      closeSheet();
      toast(m.message);
      break;
    case "admin-list":
      S.adminList = m.users;
      if (S.adminOpen && !S.inviteOpen) showPeople();
      break;
    case "admin-invite":
      showInvite(m);
      break;
    case "pair-error":
      if (S.pairing) { S.pairing.error = m.reason; showPairJoin(); }
      break;
  }
}
function reloadWhenIdle() {
  const busy = [...S.tx.values()].some((t) => !["done", "failed"].includes(t.state));
  if (busy) return setTimeout(reloadWhenIdle, 5000);
  location.reload();
}
function updateServer() { wsSend({ t: "update", name: S.name, nearby: false, watch: Object.keys(S.paired) }); }

// ---------- signaling between devices ----------
const RESUME_WINDOW = 2 * 3600 * 1000; // how long a dropped transfer waits to pick back up (laptop asleep, out of range…)
const BIG = 100 * 1024 * 1024;        // above this, browsers that can save straight to disk do so

async function onSignal(from, d) {
  if (d.k === "offer") return onOffer(from, d);
  if (d.k === "resume") return onResume(from, d);
  const t = S.tx.get(d.tid);
  if (d.k === "answer") {
    if (!t || t.dir !== "out" || t.peer.id !== from || !["waiting", "reconnecting"].includes(t.state) || d.gen !== t.gen) return;
    if (!(await trustedKey(from, d.pub))) return fail(t, "Device key didn't match");
    if (!(await verifySig(d.pub, d.sig, `beam-answer|${t.tid}|${Id.id}|${d.sdp}`))) return fail(t, "Signature check failed");
    if (t.state === "waiting") t.state = "connecting";
    renderTx(t);
    await t.pc.setRemoteDescription({ type: "answer", sdp: d.sdp });
    return;
  }
  if (d.k === "complete") {
    if (!t || t.dir !== "out" || t.peer.id !== from) return;
    // Only the receiving device can say it has everything (older versions didn't sign this).
    const signed = typeof d.sig === "string" && (await trustedKey(from, d.pub)) && (await verifySig(d.pub, d.sig, `beam-complete|${t.tid}|${Id.id}`));
    if (signed || (!d.sig && !signsOffers(from))) finish(t);
    return;
  }
  if (d.k === "decline" || d.k === "cancel") {
    if (t && t.peer.id === from && !["done", "failed"].includes(t.state)) fail(t, d.k === "decline" ? "Declined" : "Cancelled");
    if (t && t.dir === "in") closePrompt(t.tid);
    return;
  }
  if (["sync-invite", "sync-accept", "sync-decline", "sync-stop", "sync-check", "sync-need"].includes(d.k)) return onSyncSignal(from, d);
  if (d.k === "pair") {
    if ((await idFromPub(d.pub)) !== from) return;
    if (!S.pairing || S.pairing.mode !== "show") return wsSend({ t: "signal", to: from, data: { k: "pair-no" } });
    S.pairing.peer = { id: from, pub: d.pub, name: String(d.name || "Device").slice(0, 40), kind: d.kind };
    S.pairing.safety = await safetyCode(Id.pub, d.pub);
    showPairConfirm();
    return;
  }
  if (d.k === "pair-ok") {
    const p = S.pairing && S.pairing.peer;
    if (!p || S.pairing.mode !== "join" || p.id !== from || d.pub !== p.pub) return;
    addPaired(from, { pub: p.pub, name: String(d.name || p.name).slice(0, 40), kind: d.kind || p.kind });
    savePaired();
    updateServer();
    return pairDone(true);
  }
  if (d.k === "pair-no") {
    if (S.pairing && S.pairing.peer && S.pairing.peer.id === from) pairDone(false, "Pairing was declined");
  }
}

// For paired devices the key must match the one saved at pairing; others must at least hash to their ID.
async function trustedKey(id, pub) {
  if (!pub || (await idFromPub(pub)) !== id) return false;
  if (S.paired[id]) return S.paired[id].pub === pub;
  return true;
}

function gathered(pc, ms = 2500) {
  return new Promise((res) => {
    if (pc.iceGatheringState === "complete") return res();
    const done = () => { if (pc.iceGatheringState === "complete") { pc.removeEventListener("icegatheringstatechange", done); res(); } };
    pc.addEventListener("icegatheringstatechange", done);
    setTimeout(res, ms);
  });
}

// Browsers hide this computer's local address behind a made-up "….local" name. Many networks (offices above
// all) don't pass those names along, so two computers side by side can't find each other and end up on the
// relay. The Mac and Windows apps know the real local addresses, so Beam adds them to its connection details,
// which are signed and only go to the device it's connecting to.
let lanWait = null;
function lanIps() {
  if (!native) return Promise.resolve([]);
  return new Promise((res) => {
    const prev = lanWait;
    const done = (list) => { clearTimeout(timer); if (lanWait === done) lanWait = null; if (prev) prev(list); res(list); };
    const timer = setTimeout(() => done([]), 800); // an older app that doesn't answer
    lanWait = done;
    native.postMessage({ op: "lanIps" });
  });
}
function withLan(sdp, ips) {
  const good = [...new Set(ips)].filter((ip) => /^\d{1,3}(\.\d{1,3}){3}$/.test(ip)).slice(0, 6);
  if (!good.length) return sdp;
  const out = [];
  for (const line of sdp.split("\r\n")) {
    out.push(line);
    const m = /^(a=candidate:\S+ \d+ udp )(\d+) \S+\.local (\d+ typ host.*)$/i.exec(line);
    if (m) good.forEach((ip, i) => out.push(`${m[1]}${Math.max(1, m[2] - i - 1)} ${ip} ${m[3]}`));
  }
  return out.join("\r\n");
}
/** This side's connection details, ready to sign and send. */
async function localSdp(pc) {
  const [ips] = await Promise.all([lanIps(), gathered(pc)]);
  return pc.localDescription ? withLan(pc.localDescription.sdp, ips) : "";
}
/** True when both devices reach the internet from the same address, so they're on the same network. */
function sameNetwork(pc) {
  const pub = (d) => new Set([...((d && d.sdp) || "").matchAll(/^a=candidate:\S+ \d+ udp \d+ (\S+) \d+ typ srflx/gim)].map((m) => m[1]));
  const a = pub(pc && pc.localDescription), b = pub(pc && pc.remoteDescription);
  return [...a].some((x) => b.has(x));
}

function closePc(t) {
  try { t.pc && t.pc.close(); } catch {}
  t.pc = null;
  t.dc = null;
  if (t.relayWatch) { clearInterval(t.relayWatch); t.relayWatch = 0; }
}

// ---------- sending ----------
async function sendItems(peer, files, text, opts = {}) {
  if (files.length > MAX_ITEMS - 1) { toast(`Sending the first ${MAX_ITEMS - 1} files. Send the rest separately`); files = files.slice(0, MAX_ITEMS - 1); }
  // Check every file can actually be read first. A file that was moved, deleted or is still locked would
  // otherwise break the transfer partway and leave it retrying the same file over and over.
  if (files.length) {
    const okList = new Array(files.length).fill(true);
    for (let i = 0; i < files.length; i += 24) {
      await Promise.all(files.slice(i, i + 24).map(async (f, k) => { try { if (f.size > 0) await f.slice(0, 1).arrayBuffer(); } catch { okList[i + k] = false; } }));
    }
    const bad = okList.filter((x) => !x).length;
    if (bad) {
      files = files.filter((_, i) => okList[i]);
      toast(bad === 1 ? "Skipped 1 file that couldn't be found or read" : `Skipped ${bad} files that couldn't be found or read`);
      if (!files.length && !text) return;
    }
  }
  const items = files.map((f) => { const it = { name: cleanName(f.name), size: f.size, type: f.type || "application/octet-stream" }; const p = cleanPath(relPathOf(f)); if (p) it.path = p; if (f.beamMtime) it.mtime = f.beamMtime; if (f.beamCtime) it.ctime = f.beamCtime; return it; });
  const blobs = files.slice();
  // Where each file lives on this computer (Mac/Windows only), so a restart can reopen it.
  const srcs = files.map((f) => f.beamSrc || null);
  if (text) {
    const b = new Blob([text], { type: "text/plain" });
    items.push({ name: "Text", size: b.size, type: "text/plain", text: true });
    blobs.push(b);
  }
  if (!items.length) return;
  const t = { tid: randId(), dir: "out", peer, items, blobs, srcs, total: items.reduce((a, b) => a + b.size, 0), done: 0, state: "preparing", gen: 0, sentText: text || "", sync: opts.sync || undefined,
    auto: !!(opts.sync || opts.drop) }; // auto: sent by a synced or drop folder, with nobody there to ask
  S.tx.set(t.tid, t);
  keepOut(t);
  renderTx(t);
  setTimeout(() => { if (t.state === "waiting") { wsSend({ t: "signal", to: peer.id, data: { k: "cancel", tid: t.tid } }); fail(t, "No response"); } }, OFFER_TIMEOUT);
  connectOut(t, "offer").catch(() => fail(t, "Couldn't connect"));
  return t;
}

// Opens a new connection for a transfer: the first offer, or a resume after a drop.
async function connectOut(t, mode) {
  const gen = ++t.gen;
  closePc(t);
  const live = () => t.gen === gen && !["done", "failed"].includes(t.state);
  const pc = (t.pc = new RTCPeerConnection({ iceServers: S.ice }));
  const dc = (t.dc = pc.createDataChannel("beam", { ordered: true }));
  dc.binaryType = "arraybuffer";
  dc.bufferedAmountLowThreshold = 2 * 1024 * 1024;
  dc.onmessage = (e) => {
    if (!live() || typeof e.data !== "string") return;
    const m = parseMsg(e.data);
    if (!m) return;
    if (m.t === "from") {
      if (t.pumping === gen) return; // one sender loop per connection
      t.pumping = gen;
      // Before any data moves: is this connection going through the relay? If so, ask first.
      relayGate(t, pc).then((go) => {
        if (!live()) return;
        if (go) pump(t, gen, m.i | 0, Math.max(0, Number(m.off) || 0)).catch(() => { if (live()) dropped(t, gen); });
        else fail(t, "You chose not to send it through the relay");
      });
    }
    else if (m.t === "ok") finish(t);
    else if (m.t === "cancel") fail(t, "Cancelled");
  };
  // Tell the receiver we're listening, in case its first message was sent before we could hear it.
  dc.onopen = () => { if (live()) try { dc.send(JSON.stringify({ t: "ready" })); } catch {} };
  dc.onclose = () => { if (live()) dropped(t, gen); };
  pc.onconnectionstatechange = () => { if (live() && pc.connectionState === "failed") dropped(t, gen); };
  await pc.setLocalDescription(await pc.createOffer());
  const sdp = await localSdp(pc);
  if (!live() || !sdp) return;
  const data = { k: mode, tid: t.tid, gen, sdp, sig: await Id.sign(`beam-${mode}|${t.tid}|${t.peer.id}|${sdp}`), pub: Id.pub };
  if (mode === "offer") {
    // The file list, names and sizes, sender name and synced-folder label are signed too (sig2 over
    // "meta"), so nobody in between, not even the server, can relabel a transfer. The plain copies stay
    // for older Beam versions that don't read meta yet.
    const packed = await packFiles(t.items);
    const meta = JSON.stringify({ name: S.name, kind, ...(packed.files ? { files: packed.files } : { fz: hex(await sha256(enc.encode(packed.filesZ))), count: packed.count }), ...(t.sync ? { sync: t.sync } : {}) });
    Object.assign(data, { name: S.name, kind }, packed, t.sync ? { sync: t.sync } : {}, {
      meta, sig2: await Id.sign(`beam-offer2|${t.tid}|${t.peer.id}|${sdp}|${hex(await sha256(enc.encode(meta)))}`),
    });
  }
  if (t.state === "preparing") t.state = "waiting";
  renderTx(t);
  wsSend({ t: "signal", to: t.peer.id, data });
  if (mode === "resume") setTimeout(() => { if (t.gen === gen && t.state === "reconnecting") dropped(t, gen); }, 20000);
}

async function pump(t, gen, i0, off0) {
  if (i0 > t.items.length || (i0 < t.items.length && off0 > t.items[i0].size)) throw new Error("bad resume point");
  const dc = t.dc;
  const live = () => t.gen === gen && t.state === "sending" && dc.readyState === "open";
  t.state = "sending";
  t.everOpen = true;
  t.pausedAt = null;
  t.done = off0;
  for (let k = 0; k < i0; k++) t.done += t.items[k].size;
  renderTx(t);
  clearInterval(t.tick);
  t.tick = setInterval(() => { if (t.gen === gen && (t.state === "sending" || t.state === "finishing")) renderProgress(t); else clearInterval(t.tick); }, 250);
  const waitLow = () => new Promise((res) => { dc.onbufferedamountlow = () => { dc.onbufferedamountlow = null; res(); }; });
  for (let i = i0; i < t.items.length; i++) {
    const blob = t.blobs[i];
    let off = i === i0 ? off0 : 0;
    dc.send(JSON.stringify({ t: "file", i, off }));
    while (off < blob.size) {
      let slab;
      try { slab = new Uint8Array(await blob.slice(off, off + 16 * CHUNK).arrayBuffer()); }
      catch {
        // The file went missing or got locked while sending. Stop clearly rather than retrying it forever.
        if (live()) { fail(t, `Couldn't read "${t.items[i].name}". It may have been moved or deleted`); }
        return;
      }
      for (let p = 0; p < slab.length; p += CHUNK) {
        if (!live()) return;
        if (dc.bufferedAmount > HIGH_WATER) await waitLow();
        if (!live()) return;
        const part = slab.subarray(p, p + CHUNK);
        dc.send(part);
        t.done += part.length;
      }
      off += slab.length;
      countRelay(t, slab.length);
      renderProgress(t);
    }
    dc.send(JSON.stringify({ t: "eof", i }));
  }
  dc.send(JSON.stringify({ t: "done" }));
  t.state = "finishing";
  renderTx(t);
}

// The connection dropped (WiFi blip, walked out of range, switched networks…).
function dropped(t, gen) {
  if (t.gen !== gen || ["done", "failed", "asking"].includes(t.state)) return;
  if (t.dir === "out" && !t.everOpen) return fail(t, "Couldn't connect");
  closePc(t);
  t.state = "paused";
  t.pausedAt = t.pausedAt || Date.now();
  renderTx(t);
  if (t.dir === "out") { clearTimeout(t.retryTimer); t.retryTimer = setTimeout(() => retry(t), Math.min(30000, 2000 * 2 ** Math.min(t.tries || 0, 4)) + Math.random() * 1000); }
  else waitForSender(t);
}

function retry(t) {
  clearTimeout(t.retryTimer);
  if (t.state !== "paused") return;
  if (Date.now() - t.pausedAt > windowFor(t)) return fail(t, "Connection lost");
  // Wait quietly until we're online and the other device is back, instead of knocking on a closed door.
  const back = S.online && S.peers.some((p) => p.id === t.peer.id);
  if (!back) { t.retryTimer = setTimeout(() => retry(t), 5000); return; }
  t.tries = (t.tries || 0) + 1;
  t.state = "reconnecting";
  renderTx(t);
  connectOut(t, "resume").catch(() => dropped(t, t.gen));
}
// The other device just showed up again: pick paused transfers to it straight back up.
function resumeWaiting() {
  for (const t of S.tx.values()) if (t.dir === "out" && t.state === "paused" && S.peers.some((p) => p.id === t.peer.id)) retry(t);
}
// A transfer that failed for good: send the same things again, from the start.
function sendAgain(t) {
  if (!t.blobs) return;
  const peer = S.peers.find((p) => p.id === t.peer.id) || t.peer;
  const files = [], textIdx = t.items.findIndex((i) => i.text);
  t.items.forEach((it, i) => {
    if (it.text) return;
    const b = t.blobs[i];
    const f = b instanceof File && b.name === it.name ? b : new File([b], it.name, { type: it.type });
    if (it.path && f.beamPath === undefined) try { Object.defineProperty(f, "beamPath", { value: it.path + "/" + it.name }); } catch {}
    files.push(f);
  });
  S.tx.delete(t.tid);
  renderTxList();
  sendItems(peer, files, textIdx >= 0 ? t.sentText : "");
}

// Big batches: the file list goes gzipped so the offer stays small (thousands of names fit).
const MAX_ITEMS = 5000;
async function packFiles(items) {
  const files = items.map((it) => { const o = { name: it.name, size: it.size, type: it.type }; if (it.text) o.text = true; if (it.path) o.path = it.path; if (it.mtime) o.mtime = it.mtime; if (it.ctime) o.ctime = it.ctime; return o; });
  const json = JSON.stringify(files);
  if (json.length < 40000 || typeof CompressionStream === "undefined") return { files };
  const z = await new Response(new Blob([json]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
  return { filesZ: b64(z), count: files.length };
}
async function unpackFiles(d) {
  if (Array.isArray(d.files)) return d.files;
  if (typeof d.filesZ !== "string" || typeof DecompressionStream === "undefined") return [];
  try {
    const bytes = Uint8Array.from(atob(d.filesZ), (c) => c.charCodeAt(0));
    const text = await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
    if (text.length > 4 * 1048576) return [];
    const list = JSON.parse(text);
    return Array.isArray(list) ? list : [];
  } catch { return []; }
}

// ---------- receiving ----------
// The signed details of an offer (file list, sender name, synced folder). null: tampered with, drop it.
// undefined: an older Beam that doesn't sign them yet (allowed, until that device is seen signing).
async function signedMeta(from, d) {
  if (typeof d.meta === "string" && typeof d.sig2 === "string" && d.meta.length < 600000) {
    if (!(await verifySig(d.pub, d.sig2, `beam-offer2|${d.tid}|${Id.id}|${d.sdp}|${hex(await sha256(enc.encode(d.meta)))}`))) return null;
    let meta;
    try { meta = JSON.parse(d.meta); } catch { return null; }
    if (!meta || typeof meta !== "object" || Array.isArray(meta)) return null;
    if (meta.fz) {
      // A big list travels compressed next to meta; meta carries its fingerprint.
      if (typeof d.filesZ !== "string" || hex(await sha256(enc.encode(d.filesZ))) !== meta.fz) return null;
      meta.filesZ = d.filesZ;
    }
    signsOffers(from, true);
    return meta;
  }
  return signsOffers(from) ? null : undefined; // this device signs its offers: an unsigned one was tampered with
}
// Devices seen signing their offers' details: from then on, unsigned offers from them are refused.
function signsOffers(id, yes) {
  const all = store.get("signers", {});
  if (yes && !all[id]) { all[id] = 1; store.set("signers", all); }
  return !!all[id];
}

async function onOffer(from, d) {
  if (S.tx.has(d.tid)) return;
  if (!(await trustedKey(from, d.pub))) return;
  if (!(await verifySig(d.pub, d.sig, `beam-offer|${d.tid}|${Id.id}|${d.sdp}`))) return;
  const meta = await signedMeta(from, d);
  if (meta === null) return;
  const sd = meta || d; // signed details if there are any; otherwise (older Beam) the plain ones
  const items = (await unpackFiles(sd)).slice(0, MAX_ITEMS).map((f) => ({
    name: cleanName(f.name), size: Math.max(0, Number(f.size) || 0), type: String(f.type || "application/octet-stream").slice(0, 100), text: !!f.text,
    path: cleanPath(f.path) || undefined, mtime: Number(f.mtime) > 0 ? Number(f.mtime) : undefined, ctime: Number(f.ctime) > 0 ? Number(f.ctime) : undefined,
  }));
  if (!items.length) return;
  const paired = !!S.paired[from];
  const peerName = paired ? S.paired[from].name : String(sd.name || "Device").slice(0, 40);
  const t = {
    tid: d.tid, dir: "in", peer: { id: from, name: peerName, kind: String(sd.kind || "").slice(0, 20), paired }, items, total: items.reduce((a, b) => a + b.size, 0),
    done: 0, state: "asking", sdp: d.sdp, gen: d.gen | 0, received: [], cur: -1, curDone: true, got: 0, q: Promise.resolve(),
  };
  // A synced folder on this computer, paired with the sender: always accept, save into that folder.
  if (sd.sync) {
    const sync = native && (S.syncs || []).find((x) => x.id === String(sd.sync) && x.peer === from);
    // Not (or no longer) synced here: say no, so it never lands in Downloads by surprise.
    if (!sync) return wsSend({ t: "signal", to: from, data: { k: "decline", tid: d.tid } });
    t.sync = sync.id; S.tx.set(t.tid, t); return accept(t, false);
  }
  S.tx.set(t.tid, t);
  // Auto-accept from my devices, unless it's big and this browser would have to hold it in memory.
  if (paired && S.autoAccept && (native || t.total < BIG || (await savedFolder(false)))) return accept(t, false);
  renderTx(t);
  promptIncoming(t);
}

function describeItems(items) {
  const tops = new Set(items.filter((i) => i.path).map((i) => i.path.split("/")[0]));
  if (tops.size === 1 && items.every((i) => i.path)) return `the folder "${[...tops][0]}"`;
  if (tops.size > 1 && items.every((i) => i.path)) return tops.size + " folders";
  if (items.length === 1) return items[0].text ? "some text" : items[0].name;
  const photos = items.every((i) => /^image\//.test(i.type));
  return items.length + (photos ? " photos" : " files") + (tops.size ? " and folders" : "");
}
function topFolder(items) {
  const tops = new Set(items.filter((i) => i.path).map((i) => i.path.split("/")[0]));
  return tops.size === 1 && items.every((i) => i.path) ? [...tops][0] : null;
}

// Chrome and Edge can write straight into a folder on disk, so size is only limited by disk space.
const canSaveToDisk = !native && "showDirectoryPicker" in window;
async function savedFolder(ask) {
  if (!canSaveToDisk) return null;
  const h = await idbGet("saveDir");
  if (!h) return null;
  let p = await h.queryPermission({ mode: "readwrite" });
  if (p !== "granted" && ask) p = await h.requestPermission({ mode: "readwrite" }).catch(() => "denied");
  return p === "granted" ? h : null;
}
async function pickFolder() {
  const h = await window.showDirectoryPicker({ id: "beam-save", mode: "readwrite", startIn: "downloads" });
  await idbSet("saveDir", h);
  store.set("saveDirName", h.name);
  return h;
}

// `gesture` = the person just clicked Accept, so we may show a folder picker.
async function accept(t, gesture) {
  closePrompt(t.tid);
  if (t.state !== "asking") return;
  t.state = "connecting";
  renderTx(t);
  t.sink = "memory";
  if (native) t.sink = "native";
  else if (canSaveToDisk) {
    let dir = await savedFolder(gesture).catch(() => null);
    if (!dir && gesture && (t.total >= BIG || topFolder(t.items))) dir = await pickFolder().catch(() => null);
    if (dir) { t.sink = "fs"; t.dirHandle = dir; }
  }
  if (t.inbox) return downloadInbox(t);
  t.created = Date.now();
  t.dCur = -1; t.dDone = true; t.dReceived = [];
  keepIn(t);
  await answerConn(t, t.sdp, t.gen);
}

// ----- sent from iPhone (the Shortcut) -----
// The file waits on the server; we download it into the usual place, then tell the server to delete it.
function onInbox(m) {
  if (S.tx.has(m.id)) return;
  const peer = { id: "iphone", name: m.from || "iPhone", kind: "phone", paired: true, mine: true };
  if (typeof m.text === "string") {
    const text = m.text.slice(0, 64 * 1024);
    const t = { tid: m.id, dir: "in", peer, items: [{ name: "Text", size: text.length, type: "text/plain", text: true }], total: text.length, done: text.length, state: "receiving", received: [{ text }], fromMine: true };
    S.tx.set(t.tid, t);
    finish(t);
    renderTx(t);
    notify(t.tid, "From " + peer.name, text.trim().slice(0, 200), false);
    return;
  }
  const item = { name: cleanName(m.name || "File"), size: Math.max(0, Number(m.size) || 0), type: String(m.type || "application/octet-stream").slice(0, 100), text: false };
  const t = {
    tid: m.id, dir: "in", peer, items: [item], total: item.size, done: 0, state: "asking", gen: 0, received: [], cur: -1, curDone: true, got: 0,
    q: Promise.resolve(), inbox: { id: m.id, dl: m.dl }, fromMine: true,
  };
  S.tx.set(t.tid, t);
  (async () => {
    if (S.autoAccept && (native || t.total < BIG || (await savedFolder(false)))) return accept(t, false);
    renderTx(t);
    promptIncoming(t);
  })();
}
async function downloadInbox(t) {
  t.state = "receiving";
  renderTx(t);
  const it = t.items[0];
  let w = null;
  try {
    const r = await fetch(`${SERVER}/api/inbox/${encodeURIComponent(t.inbox.id)}?t=${encodeURIComponent(t.inbox.dl)}`, { cache: "no-store" });
    if (!r.ok || !r.body) throw new Error("gone");
    w = makeWriter(t, it, 0);
    const reader = r.body.getReader();
    for (;;) {
      if (t.state !== "receiving") { await w.abort(); return; } // cancelled
      const { done, value } = await reader.read();
      if (done) break;
      await w.write(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
      t.done += value.byteLength;
      renderProgress(t);
    }
    if (t.done !== it.size) throw new Error("short");
    await w.close();
    wsSend({ t: "inbox-done", id: t.inbox.id });
    finish(t);
    renderTx(t);
  } catch {
    try { if (w) await w.abort(); } catch {}
    fail(t, "Couldn't download it. Send it again");
  }
}

async function answerConn(t, sdp, gen) {
  t.gen = gen;
  closePc(t);
  const live = () => t.gen === gen && !["done", "failed"].includes(t.state);
  const pc = (t.pc = new RTCPeerConnection({ iceServers: S.ice }));
  pc.onconnectionstatechange = () => { if (live() && pc.connectionState === "failed") dropped(t, gen); };
  pc.ondatachannel = (e) => setupReceive(t, e.channel, gen);
  await pc.setRemoteDescription({ type: "offer", sdp });
  await pc.setLocalDescription(await pc.createAnswer());
  const mine = await localSdp(pc);
  if (!live() || !mine) return;
  wsSend({ t: "signal", to: t.peer.id, data: { k: "answer", tid: t.tid, gen, sdp: mine, sig: await Id.sign(`beam-answer|${t.tid}|${t.peer.id}|${mine}`), pub: Id.pub } });
}

async function onResume(from, d) {
  const t = S.tx.get(d.tid);
  if (!t || t.dir !== "in" || t.peer.id !== from) return;
  if (!(await trustedKey(from, d.pub))) return;
  if (!(await verifySig(d.pub, d.sig, `beam-resume|${d.tid}|${Id.id}|${d.sdp}`))) return;
  if (t.state === "done") return wsSend({ t: "signal", to: from, data: { k: "complete", tid: t.tid, pub: Id.pub, sig: await Id.sign(`beam-complete|${t.tid}|${from}`) } });
  if (!["paused", "receiving", "connecting", "reconnecting"].includes(t.state)) return;
  // After a restart: open the half-received file again and continue at its end.
  if (t.needReopen && !(await reopenWriter(t))) return fail(t, "Couldn't continue the half-received file");
  t.state = "reconnecting";
  t.pausedAt = t.pausedAt || Date.now();
  renderTx(t);
  await answerConn(t, d.sdp, d.gen | 0);
}

function decline(t) {
  closePrompt(t.tid);
  if (t.inbox) wsSend({ t: "inbox-done", id: t.inbox.id }); // sent from iPhone: delete it from the server
  else wsSend({ t: "signal", to: t.peer.id, data: { k: "decline", tid: t.tid } });
  t.state = "failed";
  t.reason = "Declined";
  S.tx.delete(t.tid);
  renderTxList();
}

// Where a received file goes: memory (then a Save link), a folder on disk, or the Mac/Windows app.
function makeWriter(t, it, index, opts = {}) {
  if (it.text || t.sink === "memory") {
    let parts = [];
    return {
      write: (b) => parts.push(b),
      close: async () => {
        // The type comes from the sender: anything a browser could run as a page (HTML, SVG, XML…) is kept as
        // plain data, so a received file can only ever be downloaded, never shown inside Beam.
        const risky = /html|svg|xml|javascript|ecmascript|xsl/i.test(it.type || "") || /\.(html?|xht(ml)?|svgz?|xml|xsl)$/i.test(it.name || "");
        const blob = new Blob(parts, { type: risky ? "application/octet-stream" : it.type });
        parts = [];
        if (it.text) t.received.push({ text: await blob.text() });
        else t.received.push({ name: it.name, path: it.path, url: URL.createObjectURL(blob), size: it.size });
      },
      abort: () => { parts = []; },
    };
  }
  if (t.sink === "native") {
    const nid = t.tid + ":" + index;
    // keep: the app remembers this half-received file so it can continue after a restart.
    // (When resuming, the app has already reopened it: see reopenWriter.)
    if (!opts.resume) native.postMessage({ op: "saveBegin", id: nid, name: it.name, path: it.path || "", sync: t.sync || undefined, mtime: it.mtime || undefined, ctime: it.ctime || undefined, keep: !!t.keep || undefined });
    // Batch chunks into ~1 MB messages: far fewer hops across the bridge.
    let pend = [], pendBytes = 0;
    const flush = () => {
      if (!pendBytes) return;
      const all = new Uint8Array(pendBytes);
      let o = 0;
      for (const p of pend) { all.set(new Uint8Array(p), o); o += p.byteLength; }
      pend = []; pendBytes = 0;
      native.postMessage({ op: "saveChunk", id: nid, b64: b64(all.buffer) });
    };
    return {
      write: (b) => { pend.push(b); pendBytes += b.byteLength; if (pendBytes >= 1048576) flush(); },
      close: () => { flush(); t.received.push({ name: it.name, nid }); native.postMessage({ op: "saveEnd", id: nid }); },
      abort: () => { pend = []; pendBytes = 0; native.postMessage({ op: "saveAbort", id: nid }); },
    };
  }
  // straight to disk (inside the item's folder path, created as needed)
  let ws = null, name = it.name, at = 0;
  const ready = (async () => {
    let dir = t.dirHandle;
    for (const part of (it.path || "").split("/").filter(Boolean)) dir = await dir.getDirectoryHandle(part, { create: true });
    // Picking up after a restart: keep what's already in the file and write on from its end.
    if (opts.resumeName) {
      try {
        const fh = await dir.getFileHandle(opts.resumeName);
        const size = (await fh.getFile()).size;
        name = opts.resumeName;
        ws = await fh.createWritable({ keepExistingData: true });
        at = Math.min(size, opts.upTo || 0);
        await ws.truncate(at);
        await ws.seek(at);
        return;
      } catch { ws = null; name = it.name; at = 0; }
    }
    const dot = it.name.lastIndexOf(".");
    const base = dot > 0 ? it.name.slice(0, dot) : it.name, ext = dot > 0 ? it.name.slice(dot) : "";
    for (let n = 2; ; n++) {
      try { await dir.getFileHandle(name); name = `${base} (${n})${ext}`; } catch { break; }
    }
    const fh = await dir.getFileHandle(name, { create: true });
    ws = await fh.createWritable();
  })();
  let pend = [], pendBytes = 0;
  const flush = async () => {
    if (!pendBytes) return;
    const parts = pend; pend = []; pendBytes = 0;
    await ready;
    await ws.write(parts.length === 1 ? parts[0] : new Blob(parts));
  };
  return {
    ready, fileName: () => name, at: () => at,
    write: async (b) => { pend.push(b); pendBytes += b.byteLength; if (pendBytes >= 1048576) await flush(); },
    close: async () => { await flush(); await ready; await ws.close(); t.received.push({ name, folder: t.dirHandle.name }); },
    abort: async () => { try { await ready; await ws.abort(); await t.dirHandle.removeEntry(name); } catch {} },
  };
}

function setupReceive(t, dc, gen) {
  const live = () => t.gen === gen && !["done", "failed"].includes(t.state);
  dc.binaryType = "arraybuffer";
  let sentFrom = false, started = false;
  // Tell the sender where to start: the beginning, or wherever we got to before a drop.
  const sendFrom = () => { try { dc.send(JSON.stringify(t.curDone ? { t: "from", i: t.cur + 1, off: 0 } : { t: "from", i: t.cur, off: t.got })); } catch {} };
  const opened = () => {
    if (!live() || sentFrom) return;
    sentFrom = true;
    // Show "via relay" on the card when the sender couldn't reach us directly.
    if (t.pc) viaRelay(t.pc).then((r) => { if (r !== t.relay) { t.relay = r; renderTx(t); } });
    t.state = "receiving";
    t.pausedAt = null;
    renderTx(t);
    sendFrom();
    // The first message on a brand-new connection can get lost, so repeat it until the sender starts.
    // (The sender ignores repeats.)
    let tries = 0;
    const again = setInterval(() => {
      if (started || !live() || dc.readyState !== "open" || ++tries > 6) return clearInterval(again);
      sendFrom();
    }, 1500);
  };
  dc.onopen = opened;
  if (dc.readyState === "open") opened();
  dc.onclose = () => { if (live() && ["receiving", "reconnecting", "connecting"].includes(t.state)) dropped(t, gen); };
  // Counters update immediately (so a resume point is always right); disk writes run in order behind them.
  // Work is queued without a promise per chunk: one loop drains the queue as fast as the sink allows.
  const queue = [];
  let draining = false;
  const drain = async () => {
    if (draining) return;
    draining = true;
    try {
      while (queue.length) {
        const fn = queue.shift();
        const r = fn();
        if (r && typeof r.then === "function") await r;
      }
    } catch (e) {
      fail(t, e && e.message ? e.message : "Couldn't save");
    } finally {
      draining = false;
      if (queue.length) drain();
    }
  };
  const later = (fn) => { queue.push(fn); if (!draining) drain(); };
  dc.onmessage = (e) => {
    if (!live()) return;
    if (typeof e.data === "string") {
      const m = parseMsg(e.data);
      if (!m) return;
      if (m.t === "ready") { if (!started) sendFrom(); return; }
      if (m.t === "file") {
        started = true;
        if (m.i === t.cur && !t.curDone && m.off === t.got) return; // resuming the same file
        if (!(t.curDone && m.i === t.cur + 1 && m.off === 0 && m.i < t.items.length)) return fail(t, "Bad data");
        t.cur = m.i; t.got = 0; t.curDone = false;
        const it = t.items[t.cur], idx = t.cur;
        const w = (t.w = makeWriter(t, it, idx));
        // Remember (once the file really exists) which file is half-done, for a restart.
        later(async () => { if (w.ready) await w.ready; t.curName = w.fileName ? w.fileName() : ""; t.dCur = idx; t.dDone = false; keepIn(t); });
      } else if (m.t === "eof") {
        const it = t.items[t.cur];
        if (m.i !== t.cur || t.curDone || t.got !== it.size) return fail(t, "File was incomplete");
        t.curDone = true;
        const w = t.w;
        t.w = null;
        later(() => w.close());
        // Only once it's closed on disk does it count as finished (a restart in between redoes it).
        later(() => { t.dDone = true; t.dReceived = t.received.slice(); keepIn(t); });
        later(() => renderTx(t));
      } else if (m.t === "done") {
        if (!t.curDone || t.cur !== t.items.length - 1) return fail(t, "File was incomplete");
        later(() => { try { dc.send(JSON.stringify({ t: "ok" })); } catch {} finish(t); });
      } else if (m.t === "cancel") fail(t, "Cancelled");
      return;
    }
    if (t.curDone || !t.w) return fail(t, "Bad data");
    const it = t.items[t.cur];
    t.got += e.data.byteLength;
    t.done += e.data.byteLength;
    if (t.got > it.size) return fail(t, "Too much data");
    const w = t.w, buf = e.data;
    later(() => w.write(buf));
    if (t.keep && Date.now() - (t.keptAt || 0) > 3000) { t.keptAt = Date.now(); later(() => keepIn(t)); }
    renderProgress(t);
  };
}

// ----- iPhone Shortcut -----
// On any signed-in device: make the personal key and show a QR code that opens the setup steps on the iPhone.
function shortcutSheet() {
  S.scOpen = true;
  openSheet(`<h2>Send from iPhone</h2>
    <p>Add Beam to the iPhone share sheet with a Shortcut. It sends photos, videos (up to 100 MB each), files, text and links to any of your devices that are online.</p>
    <p class="hint">iPhone Shortcuts can't make Beam's direct connection, so files from the Shortcut pass through the Beam server: they're stored briefly and deleted as soon as your device has them (or after a day). Text and links aren't stored.</p>
    <div id="scBody"><div class="actions"><button class="btn primary" id="scMake">Set up the Shortcut</button></div></div>`, () => { S.scOpen = false; });
  $("#scMake").onclick = () => wsSend({ t: "shortcut-key" });
}
async function renderShortcutKey(m) {
  if (!S.scOpen || !$("#scBody")) return;
  if (!m.key) { $("#scBody").innerHTML = '<p>The Shortcut is turned off. Any iPhone set up before can\'t send any more.</p><div class="actions"><button class="btn primary" id="scDone">Done</button></div>'; $("#scDone").onclick = closeSheet; return; }
  const url = SERVER + "/?sc=" + m.key;
  if (!window.qrcode) await new Promise((res, rej) => { const sc = document.createElement("script"); sc.src = "/qrcode.js"; sc.onload = res; sc.onerror = rej; document.head.appendChild(sc); }).catch(() => {});
  let svg = "";
  if (window.qrcode) { const q = qrcode(0, "M"); q.addData(url); q.make(); svg = q.createSvgTag({ cellSize: 6, margin: 3, scalable: true }); }
  $("#scBody").innerHTML = `<div class="qr">${svg}</div>
    <p class="hint center">Scan this with the iPhone's camera. It opens the setup steps with everything ready to copy. This code is a key to sending to your devices: don't share it.</p>
    <div class="actions"><button class="btn danger" id="scOff">Turn off</button><button class="btn primary" id="scDone">Done</button></div>`;
  $("#scDone").onclick = closeSheet;
  $("#scOff").onclick = () => wsSend({ t: "shortcut-revoke" });
}
// On the iPhone: the steps to build the Shortcut, with each value ready to copy.
function shortcutSetup(key) {
  const base = SERVER;
  const devices = `${base}/api/sc/devices?key=${key}`;
  const sendUrl = `${base}/api/sc/send?key=${key}`;
  const copy = (id, label, value) => `<div class="sc-copy"><span>${label}</span><div><input type="text" readonly value="${esc(value)}" id="${id}"><button class="btn ghost small" data-copy-from="${id}">Copy</button></div></div>`;
  openSheet(`<h2>Add Beam to your iPhone share sheet</h2>
    <p>In the <b>Shortcuts</b> app, tap <b>+</b> to make a new Shortcut named <b>Beam</b>, then add these actions in order:</p>
    <ol class="sc-steps">
      <li>Tap the <b>ⓘ</b> (Details) button and turn on <b>Show in Share Sheet</b>. Set it to receive <b>Images, Media, Files, Text and URLs</b>.</li>
      <li>Add <b>Get Contents of URL</b> and paste this as the URL:${copy("scDev", "Your devices", devices)}</li>
      <li>Add <b>Choose from List</b>, choosing from <b>Contents of URL</b>. (It lists your devices that are online.)</li>
      <li>Add <b>Get Dictionary Value</b>: get the value for <b>Chosen Item</b> in <b>Contents of URL</b>.</li>
      <li>Add <b>Repeat with Each</b> item in <b>Shortcut Input</b>.</li>
      <li>Inside the repeat, add <b>Get Contents of URL</b>. Paste this URL, then type <b>&amp;to=</b> and insert <b>Dictionary Value</b>, then <b>&amp;name=</b> and insert <b>Repeat Item</b> (tap it and choose <b>Name</b>):${copy("scSend", "Send to Beam", sendUrl)}
        Tap <b>Show More</b>: set <b>Method</b> to <b>POST</b> and <b>Request Body</b> to <b>File</b>, and choose <b>Repeat Item</b>.</li>
      <li>After the repeat, add <b>Show Notification</b> saying <b>Sent with Beam</b>.</li>
    </ol>
    <p>Now in Photos (or anywhere), tap Share, then <b>Beam</b>, and pick a device. Text and links work too.</p>
    <p class="hint">Keep this page private: these links let anyone send to your devices. You can turn them off in Beam's Settings on any of your devices.</p>`);
  document.querySelectorAll("[data-copy-from]").forEach((b) => (b.onclick = () => { const i = $("#" + b.dataset.copyFrom); i.select(); navigator.clipboard.writeText(i.value).then(() => toast("Copied"), () => document.execCommand("copy")); }));
}

// ----- guests (QR code) -----
function guestWelcome() {
  openSheet(`<h2>Send files to ${esc(S.guest.toName)}</h2>
    <p>${esc(S.guest.toName)} invited you to send them files with Beam. Nothing to install, and nothing is stored on a server: files go straight to their device.</p>
    <label class="gfield"><span>Your name, so they know who's sending</span><input type="text" id="gname" maxlength="40" placeholder="e.g. Sarah" autocomplete="name"></label>
    <div class="actions"><button class="btn primary" id="go">Continue</button></div>`);
  $("#gname").focus();
  const go = () => {
    const n = $("#gname").value.trim().slice(0, 40);
    if (!n) return $("#gname").focus();
    store.set("guestName", n);
    S.name = n + " (guest)"; // what the host sees on the request
    wsSend({ t: "update", name: S.name });
    sheetOnClose = null;
    closeSheet();
    render();
  };
  $("#gname").onkeydown = (e) => { if (e.key === "Enter") go(); };
  $("#go").onclick = go;
}
function guestGone(why) {
  clearTimeout(wsTimer);
  openSheet(`<h2>${esc(why)}</h2><p>Ask for a new QR code or link to send more.</p>`);
}
// The host side: a QR code anyone can scan to send files to this device for a day.
function guestSheet() {
  S.guestLinkOpen = true;
  wsSend({ t: "guest-link-get" });
  openSheet(`<h2>Let a guest send to this device</h2><div id="glink"><p>Getting a code…</p></div>`, () => { S.guestLinkOpen = false; });
}
async function renderGuestLink(m) {
  if (!S.guestLinkOpen || !$("#glink")) return;
  if (!m.token) {
    $("#glink").innerHTML = `<p>Make a QR code that a guest speaker, volunteer or visitor can scan to send files to <b>${esc(S.name)}</b>, without an account or installing anything. It works for 24 hours, only sends to this device, and you still accept each transfer.</p>
      <div class="actions"><button class="btn primary" id="gmake">Make a QR code</button></div>`;
    $("#gmake").onclick = () => wsSend({ t: "guest-link" });
    return;
  }
  const url = SERVER + "/?g=" + m.token;
  if (!window.qrcode) await new Promise((res, rej) => { const sc = document.createElement("script"); sc.src = "/qrcode.js"; sc.onload = res; sc.onerror = rej; document.head.appendChild(sc); }).catch(() => {});
  let svg = "";
  if (window.qrcode) { const q = qrcode(0, "M"); q.addData(url); q.make(); svg = q.createSvgTag({ cellSize: 6, margin: 3, scalable: true }); }
  const until = new Date(m.exp);
  const when = until.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) + (until.toDateString() === new Date().toDateString() ? " today" : " tomorrow");
  $("#glink").innerHTML = `<div class="qr">${svg}</div>
    <p class="hint center">Scan with any phone camera. Works until ${esc(when)} and only sends to ${esc(S.name)}. You'll still be asked to accept.</p>
    <div class="glink-url"><input type="text" readonly value="${esc(url)}" aria-label="Guest link"><button class="btn ghost small" id="gcopy">Copy</button></div>
    <div class="actions"><button class="btn danger" id="goff">Turn off</button>${navigator.share ? '<button class="btn ghost" id="gshare">Share link</button>' : ""}<button class="btn primary" id="gdone">Done</button></div>`;
  $("#gcopy").onclick = () => navigator.clipboard.writeText(url).then(() => toast("Link copied"));
  if ($("#gshare")) $("#gshare").onclick = () => navigator.share({ title: "Send files to " + S.name, url }).catch(() => {});
  $("#goff").onclick = () => { wsSend({ t: "guest-revoke" }); toast("Guest link turned off"); };
  $("#gdone").onclick = closeSheet;
}

// ----- synced folders (Mac and Windows apps) -----
// Two computers of mine each keep a folder with the same name; new and changed files go both ways
// (subfolders too). Nothing is ever deleted. The apps watch the folders; the page carries the files.
async function syncSend(files, to, batch, sid) {
  const peer = S.peers.find((p) => p.id === to);
  if (!peer || !files.length) return native.postMessage({ op: "syncDone", batch, result: peer ? "done" : "offline" });
  // Ask the other computer which of these it actually needs: it may have the same file already
  // (both sides start with it), or a newer one of its own (which it sends this way instead).
  const n = randId();
  const q = files.map((f) => ({ p: cleanPath(f.beamPath || f.name), s: f.size, m: f.beamMtime || 0, c: f.beamCtime || 0 }));
  const reply = await new Promise((res) => {
    S.syncWait = S.syncWait || {};
    S.syncWait[n] = { from: to, res };
    wsSend({ t: "signal", to, data: { k: "sync-check", sid, n, q } });
    setTimeout(() => { if (S.syncWait[n]) { delete S.syncWait[n]; res(null); } }, 20000);
  });
  if (!reply) return native.postMessage({ op: "syncDone", batch, result: "offline" });
  if (reply.none) return native.postMessage({ op: "syncDone", batch, result: "declined" });
  const need = new Set((Array.isArray(reply.need) ? reply.need : []).map(Number));
  const send = files.filter((f, i) => need.has(i));
  if (!send.length) return native.postMessage({ op: "syncDone", batch, result: "done" });
  const t = await sendItems(peer, send, null, { sync: sid });
  if (t) t.syncBatch = batch; else native.postMessage({ op: "syncDone", batch, result: "failed" });
}
function syncSheet() {
  const list = (S.syncs || []);
  const dev = (id) => S.peers.concat(S.offline || []).find((p) => p.id === id);
  const rows = list.map((x, i) => {
    const p = dev(x.peer), online = p && !p.offline;
    const state = !x.active ? "Waiting for " + esc(x.peerName) + " to accept" : online ? "In sync with " + esc(p.name) : "With " + esc(p ? p.name : x.peerName) + ", offline now";
    return `<div class="opt drop-row">
      <i class="ico">${SET_ICONS.sync}</i>
      <span>${esc(x.name)}<small class="drop-to"><span class="dot ${x.active && online ? "on" : ""}"></span>${state}</small><small class="drop-path" title="${esc(x.path)}">${esc(shortPath(x.path))}</small></span>
      <button class="btn ghost small" data-srm="${i}">Stop</button>
    </div>`;
  }).join("");
  settingsPage("Synced folders", `
    <p>Keep a folder the same on two of your computers. Files added or changed on either side show up on the other, subfolders too.</p>
    ${list.length ? `<div class="group">${rows}</div>` : `<div class="drop-empty"><i class="ico big">${SET_ICONS.sync}</i><b>No synced folders yet</b><small>Great for a media folder the booth Mac and lobby PC both use.</small></div>`}
    <div class="group">${navRow("sadd", "sync", "Sync a folder", "Choose the other computer, then the folder")}</div>
    <h3>Good to know</h3>
    <ul class="drop-notes">
      <li>The other computer gets a folder with the same name, wherever you choose to keep it.</li>
      <li>Nothing is deleted automatically. Deleting a file on one side leaves the other copy.</li>
      <li>If the same file changes on both, the newer change wins.</li>
      <li>Only works between your own Macs and PCs, while Beam is running on both.</li>
    </ul>`,
  () => {
    document.querySelectorAll("[data-srm]").forEach((b) => (b.onclick = () => {
      const x = list[+b.dataset.srm];
      if (!confirm("Stop syncing this folder? Both copies stay.")) return;
      native.postMessage({ op: "syncRemove", id: x.id });
      wsSend({ t: "signal", to: x.peer, data: { k: "sync-stop", sid: x.id } });
    }));
    $("#sadd").onclick = () => { sheetOnClose = null; syncPickDevice(); };
  });
  livePage = syncSheet;
}
function syncPickDevice() {
  const devs = byFavorite(S.peers).filter((p) => p.mine && (p.kind === "mac" || p.kind === "windows"));
  settingsPage("Sync with…", `
    <p>Pick your other computer. Then choose the folder on this one to keep in sync.</p>
    ${devs.length ? `<div class="group">${devs.map((p) => `<button class="nav dev-pick" data-sto="${p.id}"><i class="ico dev">${devIcon(p)}</i><span>${esc(p.name)}<small>My device</small></span>${CHEV}</button>`).join("")}</div>`
      : `<div class="drop-empty"><b>No other computer online</b><small>Open the Beam app on your other Mac or PC (signed in as you), then try again.</small></div>`}`,
  () => {
    $("#pgBack").onclick = () => { sheetOnClose = null; syncSheet(); };
    $("#pgBack span").textContent = "Synced folders";
    document.querySelectorAll("[data-sto]").forEach((b) => (b.onclick = () => {
      const p = devs.find((x) => x.id === b.dataset.sto);
      native.postMessage({ op: "syncStart", sid: randId(), peer: p.id, peerName: p.name });
      sheetOnClose = null;
      syncSheet();
    }));
  });
  livePage = syncPickDevice;
}
// This computer picked its folder: ask the other one to make its copy.
function syncInvite(sid, name) {
  const x = (S.syncs || []).find((y) => y.id === sid);
  if (!x) return;
  wsSend({ t: "signal", to: x.peer, data: { k: "sync-invite", sid, name } });
  toast("Sync request sent");
}
function onSyncSignal(from, d) {
  const peer = S.peers.find((p) => p.id === from);
  if (!native || !peer || !peer.mine) return;
  const sid = String(d.sid || "").slice(0, 40);
  if (d.k === "sync-check") {
    const n = String(d.n || "").slice(0, 40);
    const x = (S.syncs || []).find((y) => y.id === sid && y.peer === from);
    if (!x || !Array.isArray(d.q)) return wsSend({ t: "signal", to: from, data: { k: "sync-need", sid, n, none: true } });
    const q = d.q.slice(0, 1000).map((e) => ({ p: cleanPath(String(e && e.p || "")), s: Math.max(0, Number(e && e.s) || 0), m: Math.max(0, Number(e && e.m) || 0), c: Math.max(0, Number(e && e.c) || 0) }));
    return native.postMessage({ op: "syncCheck", sid, n, from, q });
  }
  if (d.k === "sync-need") {
    const w = S.syncWait && S.syncWait[d.n];
    if (!w || w.from !== from) return;
    delete S.syncWait[d.n];
    return w.res({ need: d.need, none: !!d.none });
  }
  if (d.k === "sync-invite") {
    const name = cleanName(d.name || "Synced folder");
    S.inSettings = false;
    openSheet(`<h2>Sync a folder with ${esc(peer.name)}?</h2>
      <div class="sync-folder" title="${esc(name)}"><i class="ico">${SET_ICONS.sync}</i><span>${esc(name)}</span></div>
      <p class="hint">Pick where to keep it on this ${nativeKind === "windows" ? "PC" : "Mac"}.</p>
      <div class="actions"><button class="btn ghost" id="sno">Not now</button><button class="btn primary" id="syes">Choose where…</button></div>`);
    $("#sno").onclick = () => { wsSend({ t: "signal", to: from, data: { k: "sync-decline", sid } }); closeSheet(); };
    $("#syes").onclick = () => { native.postMessage({ op: "syncJoin", sid, name, peer: from, peerName: peer.name }); closeSheet(); };
    S.syncInvite = { sid, from };
    notify("sync-" + sid, "Sync request from " + peer.name, "Open Beam to set it up", false);
    return;
  }
  if (d.k === "sync-accept") return native.postMessage({ op: "syncActivate", id: sid, peer: from });
  if (d.k === "sync-decline") { native.postMessage({ op: "syncRemove", id: sid }); return toast("Sync not set up"); }
  if (d.k === "sync-stop") { native.postMessage({ op: "syncRemove", id: sid }); return toast("Sync stopped"); }
}
// The other side made its folder (or gave up picking one).
function syncAccepted(sid, ok) {
  const x = (S.syncs || []).find((y) => y.id === sid);
  const to = x ? x.peer : S.syncInvite && S.syncInvite.sid === sid ? S.syncInvite.from : null;
  if (!to) return;
  wsSend({ t: "signal", to, data: { k: ok ? "sync-accept" : "sync-decline", sid } });
  if (ok) toast("Folder synced");
}

// ----- drop folders (Mac and Windows apps) -----
// The app watches folders; when new files have settled it hands them here to send to the folder's
// device, and we tell it how that went so it never sends the same file twice.
async function dropSend(files, to, batch, folder) {
  const peer = S.peers.find((p) => p.id === to);
  if (!peer || !files.length) return native && native.postMessage({ op: "dropDone", batch, result: peer ? "done" : "offline" });
  const t = await sendItems(peer, files, null, { drop: true });
  if (t) { t.dropBatch = batch; t.dropFolder = folder; } else native.postMessage({ op: "dropDone", batch, result: "failed" });
}
function dropReport(t, result) {
  if (t.syncBatch && native) { native.postMessage({ op: "syncDone", batch: t.syncBatch, result }); t.syncBatch = null; }
  if (!t.dropBatch || !native) return;
  native.postMessage({ op: "dropDone", batch: t.dropBatch, result });
  t.dropBatch = null;
}
// "/Users/will/Desktop/Graphics" → "~/Desktop/Graphics"; "C:\\Users\\Will\\Desktop" → "~\\Desktop"
function shortPath(p) {
  return String(p || "").replace(/^\/Users\/[^/]+(?=\/|$)/, "~").replace(/^[A-Za-z]:\\Users\\[^\\]+(?=\\|$)/i, "~");
}
function dropFoldersSheet() {
  const list = S.dropFolders || [];
  const device = (d) => S.peers.concat(S.offline || []).find((p) => p.id === d.to);
  const rows = list.map((d, i) => {
    const p = device(d), online = p && !p.offline;
    return `<div class="opt drop-row">
      <i class="ico">${SET_ICONS.drop}</i>
      <span>${esc(d.name)}<small class="drop-to"><span class="dot ${online ? "on" : ""}"></span>Sends to ${esc(p ? p.name : d.toName)}${online ? "" : ", offline now"}</small><small class="drop-path" title="${esc(d.path)}">${esc(shortPath(d.path))}</small></span>
      <button class="btn ghost small" data-drm="${i}">Remove</button>
    </div>`;
  }).join("");
  settingsPage("Drop folders", `
    <p>Anything saved into a drop folder on this ${nativeKind === "windows" ? "PC" : "Mac"} is sent to its device automatically, once the file has finished saving.</p>
    ${list.length ? `<div class="group">${rows}</div>` : `<div class="drop-empty"><i class="ico big">${SET_ICONS.drop}</i><b>No drop folders yet</b><small>Add one for a folder people save graphics, slides or exports into.</small></div>`}
    <div class="group">${navRow("dadd", "drop", "Add a drop folder", "Choose a device, then the folder to watch")}</div>
    <h3>Good to know</h3>
    <ul class="drop-notes">
      <li>Files already in the folder when you add it aren't sent. Only new ones are.</li>
      <li>Files stay where they are, and nothing is sent twice.</li>
      <li>If the device is offline, Beam tries again every minute.</li>
      <li>Files inside subfolders, and half-downloaded files, are skipped.</li>
    </ul>`,
  () => {
    document.querySelectorAll("[data-drm]").forEach((btn) => (btn.onclick = () => {
      const d = list[+btn.dataset.drm];
      if (confirm(`Stop watching "${d.name}"? Nothing in the folder is deleted.`)) native.postMessage({ op: "dropRemove", path: d.path });
    }));
    $("#dadd").onclick = () => { sheetOnClose = null; dropPickDevice(); };
  });
  livePage = dropFoldersSheet;
}
// Step 1 of adding: which device the folder sends to. Step 2 is the app's own folder picker.
function dropPickDevice() {
  const devs = byFavorite(S.peers).concat(S.offline || []);
  settingsPage("Send new files to…", `
    <p>Pick the device. Next, choose the folder on this ${nativeKind === "windows" ? "PC" : "Mac"} to watch.</p>
    ${devs.length ? `<div class="group">${devs.map((p) => `<button class="nav dev-pick" data-dto="${p.id}"><i class="ico dev">${devIcon(p)}</i><span>${esc(p.name)}<small>${p.offline ? "Offline now. Files wait until it's back" : p.mine ? "My device" : "Paired"}</small></span>${CHEV}</button>`).join("")}</div>`
      : `<div class="drop-empty"><b>No devices yet</b><small>Open Beam on the device you want files sent to, then try again.</small></div>`}`,
  () => {
    $("#pgBack").onclick = () => { sheetOnClose = null; dropFoldersSheet(); };
    $("#pgBack span").textContent = "Drop folders";
    document.querySelectorAll("[data-dto]").forEach((btn) => (btn.onclick = () => {
      const p = devs.find((x) => x.id === btn.dataset.dto);
      native.postMessage({ op: "dropAdd", to: p.id, toName: p.name });
      sheetOnClose = null;
      dropFoldersSheet();
    }));
  });
  livePage = dropPickDevice;
}

// ----- links that open themselves -----
// A single link sent from one of my own devices (same account) opens straight in the browser.
function openLinkIfMine(t) {
  if (t.dir !== "in" || S.openLinks === false || !t.received || t.received.length !== 1 || !t.received[0].text) return;
  const url = t.received[0].text.trim();
  if (!/^https?:\/\/\S+$/.test(url)) return;
  const peer = S.peers.find((p) => p.id === t.peer.id);
  if (!t.fromMine && (!peer || !peer.mine)) return;
  if (native) { native.postMessage({ op: "openUrl", url }); return; }
  // A browser tab may block opening a window it wasn't asked to; then the notification opens it.
  const w = window.open(url, "_blank", "noopener");
  if (!w && "Notification" in window && Notification.permission === "granted") {
    const n = new Notification("Link from " + t.peer.name, { body: url + "\nClick to open", tag: "link-" + t.tid, icon: "/icon-192.png" });
    n.onclick = () => { window.open(url, "_blank", "noopener"); n.close(); };
  }
}

// ----- history -----
// The last 200 transfers on this device, kept locally (never sent anywhere).
const HISTORY_MAX = 200;
function historyList() { const h = store.get("history", []); return Array.isArray(h) ? h : []; }
function recordHistory(t) {
  if (t.historyDone) return;
  t.historyDone = true;
  const files = t.items.filter((i) => !i.text);
  const text = t.dir === "in" ? (t.received || []).filter((r) => r.text).map((r) => r.text).join("\n").slice(0, 4000) : "";
  const entry = {
    id: t.tid, at: Date.now(), dir: t.dir, peer: t.peer.name, ok: t.state === "done", reason: t.state === "done" ? "" : t.reason || "",
    count: files.length, names: files.slice(0, 3).map((i) => i.name), folder: topFolder(t.items) || "", size: files.reduce((a, b) => a + b.size, 0),
    text: text || (t.dir === "out" && t.sentText ? t.sentText.slice(0, 4000) : ""), paths: [],
  };
  const h = historyList().filter((e) => e.id !== entry.id);
  h.unshift(entry);
  store.set("history", h.slice(0, HISTORY_MAX));
}
function historyPath(tid, path) {
  const h = historyList(), e = h.find((x) => x.id === tid);
  if (!e || e.paths.length >= 20) return;
  e.paths.push(path);
  store.set("history", h);
}
function whenText(ms) {
  const d = new Date(ms), now = new Date();
  const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (d.toDateString() === now.toDateString()) return "Today " + time;
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return "Yesterday " + time;
  return d.toLocaleDateString([], { month: "short", day: "numeric" }) + ", " + time;
}
function showHistory() {
  const h = historyList();
  const rows = h.map((e, i) => {
    const what = e.folder ? `Folder "${esc(e.folder)}"${e.count > 1 ? ` (${e.count} files)` : ""}`
      : e.count ? esc(e.names[0] || "File") + (e.count > 1 ? ` and ${e.count - 1} more` : "") : e.text ? "Text" : "Nothing";
    const who = (e.dir === "in" ? "From " : "To ") + esc(e.peer);
    const meta = [who, e.size ? fmtSize(e.size) : "", whenText(e.at)].filter(Boolean).join(", ");
    const status = e.ok ? "" : `<small class="bad">${esc(e.reason || "Didn't finish")}</small>`;
    const btns = (native && e.paths.length ? `<button class="btn ghost small" data-hreveal="${i}">Show</button>` : "") +
      (e.text ? `<button class="btn ghost small" data-hcopy="${i}">Copy text</button>` : "");
    return `<div class="item hist ${e.dir}"><span><i>${e.dir === "in" ? "↓" : "↑"}</i><span>${what}<small>${meta}</small>${status}</span></span><span class="row-btns">${btns}</span></div>`;
  }).join("");
  openSheet(`<h2>Transfer history</h2>
    <div class="list">${rows || '<div class="item"><span class="sub">Nothing sent or received on this device yet</span></div>'}</div>
    <p><small>Kept on this device only. The last ${HISTORY_MAX} transfers.</small></p>
    <div class="actions">${h.length ? '<button class="btn ghost" id="hclear">Clear history</button>' : ""}<button class="btn primary" id="done">Done</button></div>`);
  $("#done").onclick = closeSheet;
  if ($("#hclear")) $("#hclear").onclick = () => { if (confirm("Clear the transfer history on this device? Files you received stay where they are.")) { store.set("history", []); showHistory(); } };
  document.querySelectorAll("[data-hreveal]").forEach((b) => (b.onclick = () => native.postMessage({ op: "reveal", path: h[+b.dataset.hreveal].paths[0] })));
  document.querySelectorAll("[data-hcopy]").forEach((b) => (b.onclick = () => navigator.clipboard.writeText(h[+b.dataset.hcopy].text).then(() => toast("Copied"), () => toast("Couldn't copy"))));
}

// Finished transfers stay listed (with Send again / Save) but only the latest 30: the desktop apps run
// for weeks, and drop and synced folders would otherwise pile up thousands, files and all, in memory.
function pruneFinished() {
  const old = [...S.tx.values()].filter((x) => x.state === "done" || x.state === "failed");
  for (const x of old.slice(0, Math.max(0, old.length - 30))) {
    for (const r of x.received || []) if (r.url) try { URL.revokeObjectURL(r.url); } catch {}
    clearInterval(x.tick); clearInterval(x.fxTimer);
    try { if (x.pc) x.pc.close(); } catch {}
    S.tx.delete(x.tid);
    document.querySelector(`[data-tid="${x.tid}"]`)?.remove();
  }
  // In a browser, received files that weren't saved to a folder live in memory until you press Save.
  // Keep at most ~300 MB of them: past that, the oldest let go (their row says to send them again).
  let held = 0;
  const done = [...S.tx.values()].filter((x) => x.state === "done" && x.dir === "in" && x.sink === "memory").reverse(); // newest first
  for (const x of done) {
    let dropped = false;
    for (const r of x.received || []) {
      if (!r.url) continue;
      held += r.size || 0;
      if (held > MEM_KEEP) { try { URL.revokeObjectURL(r.url); } catch {} r.url = null; r.gone = true; dropped = true; }
    }
    if (dropped) renderTx(x);
  }
}
const MEM_KEEP = 300 * 1024 * 1024;

function finish(t) {
  if (t.state === "done" || t.state === "failed") return;
  t.state = "done";
  unkeep(t);
  setTimeout(pruneFinished, 0);
  recordHistory(t);
  if (!t.sync) openLinkIfMine(t);
  dropReport(t, "done");
  renderTx(t);
  progressFinal(t);
  setTimeout(() => { if (t.state === "done") closePc(t); }, 1500);
  if (t.dir === "in" && !t.sync) {
    const texts = t.received.filter((r) => r.text);
    notify(t.tid, "From " + t.peer.name, texts.length && t.items.length === 1 ? "Text received" : "Received " + describeItems(t.items), false);
  }
}
function fail(t, why) {
  if (t.state === "done" || t.state === "failed") return;
  if (t.dc && t.dc.readyState === "open") try { t.dc.send(JSON.stringify({ t: "cancel" })); } catch {}
  t.state = "failed";
  t.reason = why;
  // A restored transfer that never got going again: remove its half-received file, like any failed one.
  if (t.dir === "in" && t.needReopen && t.sink === "native") native.postMessage({ op: "saveAbort", id: t.tid + ":" + t.cur });
  unkeep(t);
  setTimeout(pruneFinished, 0);
  if (t.dir === "out" || t.everOpen || t.got) recordHistory(t);
  dropReport(t, why === "Declined" ? "declined" : "failed");
  closePc(t);
  if (t.w) { const w = t.w; t.w = null; t.q = t.q.then(() => w.abort()).catch(() => {}); }
  renderTx(t);
  progressFinal(t);
}
// ----- the relay (TURN) -----
// When two devices can't reach each other directly (strict office or phone networks), WebRTC falls back
// to the relay. It's still end-to-end encrypted, but slower, and every byte counts toward the relay's
// usage. So before a transfer starts sending through it, Beam says so and asks.

/** Is this connection going through the relay? Looks at the candidate pair WebRTC actually chose. */
async function viaRelay(pc) {
  try {
    const stats = await pc.getStats();
    let pair = null;
    stats.forEach((r) => { if (r.type === "transport" && r.selectedCandidatePairId) pair = stats.get(r.selectedCandidatePairId) || pair; });
    // Safari doesn't always say which pair was chosen: take the nominated pair that works.
    if (!pair) stats.forEach((r) => { if (r.type === "candidate-pair" && r.state === "succeeded" && (r.nominated || r.selected) && !pair) pair = r; });
    if (!pair) return false;
    const local = stats.get(pair.localCandidateId), remote = stats.get(pair.remoteCandidateId);
    return [local, remote].some((c) => c && c.candidateType === "relay");
  } catch {
    return false;
  }
}

/** Resolves true to send, false to stop. Asks once per transfer (a resume over the relay doesn't ask again). */
async function relayGate(t, pc) {
  t.relay = await viaRelay(pc);
  // The relay path often connects first, a moment before the direct one is ready. Give the connection a few
  // seconds to move onto the direct path before calling this a relay transfer (and asking about it).
  for (let i = 0; i < 12 && t.relay; i++) {
    await new Promise((r) => setTimeout(r, 250));
    if (t.pc !== pc) break;
    t.relay = await viaRelay(pc);
  }
  // If it's still on the relay, keep looking: when a direct path opens up later, stop counting it as relay.
  if (t.relay && !t.relayWatch) {
    t.relayWatch = setInterval(async () => {
      if (!t.pc || ["done", "failed"].includes(t.state)) { clearInterval(t.relayWatch); t.relayWatch = 0; return; }
      const r = await viaRelay(t.pc);
      if (!r) { t.relay = false; renderTx(t); clearInterval(t.relayWatch); t.relayWatch = 0; }
    }, 3000);
  }
  renderTx(t);
  if (!t.relay || t.relayOk || !store.get("relayAsk", true)) return true;
  // Sent by a synced or drop folder: nobody's there to ask, so go ahead and say so.
  if (t.auto) { t.relayOk = true; toast(`Sending to ${t.peer.name} through the relay`); return true; }
  return askRelay(t);
}

function askRelay(t) {
  return new Promise((res) => {
    let answered = false;
    const answer = (go) => {
      if (answered) return;
      answered = true;
      t.relayAsking = false;
      if (go) t.relayOk = true;
      if ($("#sheet").dataset.relay === t.tid) { $("#sheet").dataset.relay = ""; closeSheet(); }
      if (native) native.postMessage({ op: "unnotify", tag: "relay-" + t.tid });
      renderTx(t);
      res(go);
    };
    t.relayAsking = true;
    t.relayAnswer = answer;
    renderTx(t);
    // Beam's window may be hidden (Mac/Windows tray, or sent from the right-click menu): bring it up.
    if (native && document.hidden) native.postMessage({ op: "show" });
    notify("relay-" + t.tid, "Send through the relay?", `${t.peer.name} can't be reached directly from this network.`, false);
    openSheet(`<div class="relay-ask">
      <i class="ico big">${SET_ICONS.test}</i>
      <h2>Send through the relay?</h2>
      <p><b>${esc(t.peer.name)}</b> can't be reached directly from this network, so ${t.total ? `these <b>${fmtSize(t.total)}</b> would` : "this would"} go through Beam's relay server instead.</p>
      <p>${sameNetwork(t.pc)
        ? "Both devices are on the same internet connection, but something is keeping them apart. If one is a Mac, check that Beam is on in System Settings → Privacy &amp; Security → Local Network. Otherwise the network or a firewall is blocking it."
        : "They're on different internet connections, and at least one of those networks blocks direct transfers."}</p>
      <ul class="drop-notes">
        <li>It stays end-to-end encrypted: the relay only passes along scrambled data and can't read it.</li>
        <li>It's usually slower than a direct connection.</li>
        <li>Everything sent counts toward the relay's data allowance.</li>
      </ul>
      <label class="opt"><span>Don't ask again<small>Always use the relay when it's the only way</small></span><input type="checkbox" class="toggle" id="rlNo"></label>
      <div class="actions"><button class="btn ghost" id="rlStop">Don't send</button><button class="btn primary" id="rlGo">Send through relay</button></div>
    </div>`, () => answer(false));
    $("#sheet").dataset.relay = t.tid;
    $("#rlGo").onclick = () => { if ($("#rlNo").checked) store.set("relayAsk", false); answer(true); };
    $("#rlStop").onclick = () => answer(false);
    // The transfer was cancelled or failed some other way while we were asking.
    const watch = setInterval(() => { if (["done", "failed"].includes(t.state) || !S.tx.has(t.tid)) { clearInterval(watch); answer(false); } else if (answered) clearInterval(watch); }, 500);
  });
}

// ----- picking up after a restart -----
// Mac and Windows: when Beam (or the whole computer) restarts in the middle of a transfer, it carries on
// where it stopped once both sides are back, for up to a day. The sender asks the app to reopen the same
// files (the app only reopens files it handed to Beam itself, and checks they haven't changed size).
// The receiver keeps the half-received file and continues writing at its end. The details are kept in
// this device's IndexedDB; nothing extra goes to the server.
const RESTART_WINDOW = 24 * 3600 * 1000;
const windowFor = (t) => (t.keep ? RESTART_WINDOW : RESUME_WINDOW);
const reopenWait = {}, resumeWait = {};
let keepQueue = Promise.resolve();
function keepEdit(fn) {
  keepQueue = keepQueue.then(async () => {
    const all = (await idbGet("resume").catch(() => null)) || {};
    fn(all);
    await idbSet("resume", all);
  }).catch(() => {});
  return keepQueue;
}
const peerRec = (p) => ({ id: p.id, name: p.name, kind: p.kind, paired: !!p.paired });
// Sent by hand (not a synced or drop folder) from the Mac or Windows app, with every file's place on disk known.
const canKeepOut = (t) => !!native && !t.sync && !t.auto && Array.isArray(t.srcs) && t.items.some((it) => !it.text) && t.items.every((it, i) => it.text || t.srcs[i]);
// Saved straight to disk (the Mac/Windows app, or a chosen folder in Chrome/Edge), not held in memory.
const canKeepIn = (t) => (t.sink === "native" || t.sink === "fs") && !t.sync && !t.inbox;
function keepOut(t) {
  if (!canKeepOut(t)) return;
  t.keep = true;
  native.postMessage({ op: "keepFiles", tid: t.tid, srcs: t.items.map((it, i) => (it.text ? null : t.srcs[i])) });
  const rec = { tid: t.tid, dir: "out", peer: peerRec(t.peer), items: t.items, sentText: t.sentText, created: Date.now() };
  keepEdit((all) => { all[t.tid] = rec; });
}
function keepIn(t) {
  if (!canKeepIn(t) || ["done", "failed"].includes(t.state)) return;
  t.keep = true;
  const half = t.dCur >= 0 && !t.dDone;
  const rec = {
    tid: t.tid, dir: "in", peer: peerRec(t.peer), items: t.items, sink: t.sink, gen: t.gen | 0, created: t.created || Date.now(),
    cur: t.dCur, curDone: t.dDone, got: half ? t.got : 0, name: half ? t.curName || "" : "",
    received: (t.dReceived || []).map((r) => ({ name: r.name, nid: r.nid, path: r.path, folder: r.folder })),
  };
  keepEdit((all) => { all[t.tid] = rec; });
}
function unkeep(t) {
  if (!t.keep) return;
  t.keep = false;
  keepEdit((all) => { delete all[t.tid]; });
  if (t.dir === "out" && native) native.postMessage({ op: "forgetFiles", tid: t.tid });
}

// Once signed in after starting up: bring back transfers that were interrupted by a restart.
async function restoreKept() {
  if (S.restoredKept) return;
  S.restoredKept = true;
  const all = (await idbGet("resume").catch(() => null)) || {};
  for (const r of Object.values(all)) {
    if (!r || !r.tid || S.tx.has(r.tid)) continue;
    if (Date.now() - (r.created || 0) > 2 * RESTART_WINDOW) { forgetKept(r); continue; }
    try { if (r.dir === "out") await restoreOut(r); else await restoreIn(r); } catch { forgetKept(r); }
  }
}
function forgetKept(r) {
  keepEdit((all) => { delete all[r.tid]; });
  if (r.dir === "out" && native) native.postMessage({ op: "forgetFiles", tid: r.tid });
  if (r.dir === "in" && r.sink === "native" && r.cur >= 0 && !r.curDone) native.postMessage({ op: "saveAbort", id: r.tid + ":" + r.cur });
}
function reopenFiles(tid) {
  return new Promise((res) => {
    const done = (v) => { clearTimeout(timer); delete reopenWait[tid]; res(v); };
    const timer = setTimeout(() => done(null), 15000);
    reopenWait[tid] = done;
    native.postMessage({ op: "reopen", tid });
  });
}
async function restoreOut(r) {
  if (!native) return forgetKept(r);
  const files = await reopenFiles(r.tid);
  const blobs = r.items.map((it, i) => (it.text ? new Blob([r.sentText || ""], { type: "text/plain" }) : files && files[i]));
  // Every file must still be there, the same size: otherwise starting halfway would make a broken copy.
  if (!files || blobs.some((b, i) => !b || b.size !== r.items[i].size)) {
    forgetKept(r);
    toast(`Couldn't pick up sending to ${r.peer.name}: a file was moved or changed`);
    return;
  }
  const t = {
    tid: r.tid, dir: "out", peer: r.peer, items: r.items, blobs, srcs: [], total: r.items.reduce((a, b) => a + b.size, 0), done: 0,
    state: "paused", gen: 0, sentText: r.sentText || "", everOpen: true, pausedAt: Date.now(), keep: true, restored: true, tries: 0,
  };
  S.tx.set(t.tid, t);
  renderTx(t);
  retry(t);
}
async function restoreIn(r) {
  const t = {
    tid: r.tid, dir: "in", peer: r.peer, items: r.items, total: r.items.reduce((a, b) => a + b.size, 0), sink: r.sink, gen: r.gen | 0,
    state: "paused", received: r.received || [], cur: r.cur, curDone: r.curDone, got: r.got || 0, curName: r.name || "",
    q: Promise.resolve(), keep: true, restored: true, pausedAt: Date.now(), created: r.created,
    dCur: r.cur, dDone: r.curDone, dReceived: (r.received || []).slice(), needReopen: r.cur >= 0 && !r.curDone,
  };
  if (t.sink === "fs") {
    t.dirHandle = await savedFolder(false).catch(() => null);
    if (!t.dirHandle) return forgetKept(r);
  } else if (!native) return forgetKept(r);
  t.done = doneBefore(t) + (t.needReopen ? t.got : 0);
  S.tx.set(t.tid, t);
  renderTx(t);
  waitForSender(t);
}
const doneBefore = (t) => t.items.slice(0, Math.max(0, t.curDone ? t.cur + 1 : t.cur)).reduce((a, b) => a + b.size, 0);
// A receiver waits this long for the sender to come back, then gives up.
function waitForSender(t) {
  setTimeout(() => { if (t.state === "paused" && Date.now() - t.pausedAt >= windowFor(t)) fail(t, "Connection lost"); }, windowFor(t) + 1000);
}
function nativeResume(id, upTo) {
  return new Promise((res) => {
    const done = (v) => { clearTimeout(timer); delete resumeWait[id]; res(v); };
    const timer = setTimeout(() => done(-1), 10000);
    resumeWait[id] = done;
    native.postMessage({ op: "saveResume", id, off: upTo });
  });
}
// After a restart: open the half-received file again. Whatever is really on disk decides where to go on from.
async function reopenWriter(t) {
  const idx = t.cur, it = t.items[idx];
  try {
    if (t.sink === "native") {
      const size = await nativeResume(t.tid + ":" + idx, t.got);
      if (size >= 0) { t.w = makeWriter(t, it, idx, { resume: true }); t.got = Math.min(size, it.size); }
      else { t.w = makeWriter(t, it, idx); t.got = 0; } // gone: start that one file again
    } else {
      const w = makeWriter(t, it, idx, { resumeName: t.curName, upTo: t.got });
      await w.ready;
      t.w = w;
      t.got = w.at();
      t.curName = w.fileName();
    }
  } catch { return false; }
  t.done = doneBefore(t) + t.got;
  t.needReopen = false;
  return true;
}

// ----- relay usage -----
// The sending side adds up what went through the relay and tells the server every so often; the server
// keeps a total per month (and per person), shown in Settings → Receiving.
function countRelay(t, bytes) {
  if (!t.relay || !(bytes > 0)) return;
  S.relayPending = (S.relayPending || 0) + bytes;
  if (!S.relayTimer) S.relayTimer = setTimeout(flushRelay, 5000);
}
function flushRelay() {
  clearTimeout(S.relayTimer);
  S.relayTimer = 0;
  const bytes = S.relayPending || 0;
  if (!bytes) return;
  if (S.online && S.user) { wsSend({ t: "relay-use", bytes }); S.relayPending = 0; }
  else S.relayTimer = setTimeout(flushRelay, 15000);
}
function relayUseText() {
  const u = S.relayUse;
  if (!u) return "Checking…";
  if (!u.total) return "Nothing yet: every transfer has gone directly";
  const mine = u.mine && u.mine !== u.total ? ` · you: ${fmtSize(u.mine)}` : "";
  const people = Array.isArray(u.people) && u.people.length > 1 ? ` · ${u.people.map((p) => `${p.name} ${fmtSize(p.bytes)}`).join(", ")}` : mine;
  return `${fmtSize(u.total)} through the relay${people}`;
}
function renderRelayUse() { const el = $("#relayUse"); if (el) el.textContent = relayUseText(); }

// ----- time left -----
// A smoothed speed (recent seconds count most), so the estimate doesn't jump around with every hiccup.
function rateOf(t) {
  if (!["sending", "receiving"].includes(t.state)) { t.rate = null; return 0; }
  const now = performance.now(), d = shownDone(t);
  const r = t.rate;
  if (!r || d < r.d || now - r.at > 10000) { t.rate = { at: now, d, bps: 0, since: now }; return 0; }
  const dt = now - r.at;
  if (dt >= 500) {
    const inst = ((d - r.d) * 1000) / dt;
    const a = 1 - Math.exp(-dt / 4000);
    r.bps = r.bps ? r.bps + a * (inst - r.bps) : inst;
    r.at = now;
    r.d = d;
  }
  return now - r.since > 2500 ? r.bps : 0; // a couple of seconds in, before guessing
}
function secondsLeft(t) {
  const bps = rateOf(t);
  return bps > 0 && t.total ? Math.max(0, t.total - shownDone(t)) / bps : -1;
}
function leftText(sec) {
  if (sec < 10) return "a few seconds left";
  if (sec < 60) return `${Math.ceil(sec / 5) * 5} sec left`;
  if (sec < 3600) { const m = Math.round(sec / 60); return `${m} min left`; }
  const h = Math.floor(sec / 3600), m = Math.round((sec % 3600) / 60);
  return m ? `${h} hr ${m} min left` : `${h} hr left`;
}
function etaText(t) {
  const sec = secondsLeft(t);
  if (sec < 0) return "";
  const txt = leftText(sec);
  return `${txt.charAt(0).toUpperCase() + txt.slice(1)} · ${fmtSize(t.rate.bps)}/s`;
}

function cancelTx(t) {
  if (["waiting", "preparing", "paused", "reconnecting"].includes(t.state)) wsSend({ t: "signal", to: t.peer.id, data: { k: "cancel", tid: t.tid } });
  fail(t, "Cancelled");
}

// ---------- notifications & native bridge ----------
function notify(tag, title, body, actions, extra) {
  if (native) return native.postMessage(Object.assign({ op: "notify", tag, title, body, actions: !!actions }, extra || {}));
  if (document.hidden && "Notification" in window && Notification.permission === "granted") {
    const n = new Notification(title, { body, tag, icon: "/icon-192.png" });
    n.onclick = () => { window.focus(); n.close(); };
  }
}
window.beamNative = {
  boot(d) { if (window.__beamBoot) window.__beamBoot(d); },
  // Drop folders: the app's list changed, or it has new files to send (Mac passes file refs).
  dropFolders(list) { S.dropFolders = Array.isArray(list) ? list : []; if (!$("#sheet").hidden && $("#dadd")) dropFoldersSheet(); },
  dropSend(list, to, batch, folder) { dropSend((list || []).map(macFile), to, batch, folder); },
  // Synced folders: the app's list, new/changed files to send, and a folder it just made or picked.
  syncs(list) { S.syncs = Array.isArray(list) ? list : []; if (!$("#sheet").hidden && $("#sadd")) syncSheet(); },
  syncSend(list, to, batch, sid) { syncSend((list || []).map((f) => { const x = macFile(f); x.beamMtime = f.mtime; x.beamCtime = f.ctime; return x; }), to, batch, sid); },
  syncPicked(sid, name) { syncInvite(sid, name); },
  syncReady(sid, ok) { syncAccepted(sid, ok); },
  // Which of the offered files this computer needs (indices into the list it was asked about).
  syncNeed(n, from, sid, need) { wsSend({ t: "signal", to: from, data: { k: "sync-need", sid, n, need: Array.isArray(need) ? need : [] } }); },
  // Mac and Windows apps: this computer's addresses on its local networks.
  lanIps(list) { if (lanWait) lanWait(Array.isArray(list) ? list.map(String) : []); },
  // Mac and Windows apps report their version (shown in Settings → About).
  appVersion(v) { S.appVersion = String(v || ""); const el = $("#appVer"); if (el) el.textContent = "Version " + S.appVersion; refreshPage(); },
  // Mac and Windows apps: where received files go (the folder picker lives in the app).
  saveDir(path, name, isDefault) {
    const before = S.saveDir;
    S.saveDir = { path, name, isDefault: !!isDefault };
    if (!$("#sheet").hidden && $("#sdPick") && (!before || before.path !== path || before.isDefault !== !!isDefault)) { saveSettings(); sheetOnClose = null; receivingPage(); }
  },
  // Mac app: files from Finder (Services menu, Open With, or dropped on the menu bar icon)
  share(list) { shareFromDesktop((list || []).map(macFile)); },
  // Mac: the files of an interrupted transfer, opened again after a restart (null = gone).
  reopened(tid, list) { const done = reopenWait[tid]; if (done) done((list || []).map((f) => (f ? macFile(f) : null))); },
  // A half-received file was opened again; size is how much of it is on disk (-1: it's gone).
  resumed(id, size) { const done = resumeWait[id]; if (done) done(Number(size)); },
  action(tag, act) {
    const t = S.tx.get(tag);
    if (!t) return;
    if (act === "accept") accept(t, false);
    else if (act === "decline") decline(t);
  },
  saved(id, path) {
    for (const t of S.tx.values()) for (const r of t.received) if (r.nid === id) { r.path = path; renderTx(t); historyPath(t.tid, path); }
  },
  // Windows: an iPhone photo/video is being converted to JPG/MP4 after it arrived.
  converting(id, on) {
    for (const t of S.tx.values()) for (const r of t.received) if (r.nid === id) { r.converting = !!on; renderTx(t); }
  },
  converted(id, path) {
    for (const t of S.tx.values()) for (const r of t.received) if (r.nid === id) {
      const old = r.path;
      r.path = path; r.name = path.split(/[\\/]/).pop(); r.converting = false;
      renderTx(t);
      const h = historyList(), e = h.find((x) => x.id === t.tid);
      if (e) { const i = e.paths.indexOf(old); if (i >= 0) e.paths[i] = path; else e.paths.push(path); store.set("history", h); }
    }
  },
  saveFailed(id) {
    for (const t of S.tx.values()) if (t.dir === "in" && id.startsWith(t.tid + ":")) fail(t, "Couldn't save to " + (S.saveDir ? S.saveDir.name : "Downloads") + ". Check the folder in Settings");
  },
};
if (native) native.postMessage({ op: "getSaveDir" });
if (nativeKind === "windows") native.postMessage({ op: "setConvert", on: S.convert !== false });
// Windows app: files from Explorer arrive as real file handles, so the browser reads them directly.
if (nativeKind === "windows") {
  window.chrome.webview.addEventListener("message", async (e) => {
    if (e.data && e.data.op === "reopened") {
      // The files of an interrupted transfer, opened again after a restart (in the same order).
      const done = reopenWait[e.data.tid];
      if (!done) return;
      const files = new Array(e.data.n | 0).fill(null), hs = e.additionalObjects || [];
      for (let k = 0; k < hs.length; k++) { try { files[e.data.have[k]] = await hs[k].getFile(); } catch {} }
      return done(files);
    }
    if (!e.data || (e.data.op !== "share" && e.data.op !== "dropSend" && e.data.op !== "syncSend" && e.data.op !== "picked")) return;
    const files = [];
    const paths = Array.isArray(e.data.paths) ? e.data.paths : [];
    // base: where the shared folder is on disk, so each file's own place is known (for a restart).
    const walk = async (dir, prefix, base) => {
      if (files.length >= MAX_ITEMS) return;
      for await (const [name, h] of dir) {
        if (h.kind === "file") { try { const f = await h.getFile(); f.beamPath = prefix + "/" + f.name; if (base) f.beamSrc = base + "\\" + f.name; files.push(f); } catch {} }
        else await walk(h, prefix + "/" + name, base ? base + "\\" + name : "");
      }
    };
    const hs = e.additionalObjects || [];
    for (let k = 0; k < hs.length; k++) {
      const h = hs[k], src = typeof paths[k] === "string" ? paths[k] : "";
      try {
        if (h.kind === "directory") await walk(h, h.name, src);
        else { const f = await h.getFile(); if (src) f.beamSrc = src; files.push(f); }
      } catch {}
    }
    if (e.data.op === "picked") { const cb = pickWait[e.data.id]; delete pickWait[e.data.id]; if (cb && files.length) cb(files); return; }
    if (e.data.op === "syncSend") {
      // Same order as the handles: where each file sits inside the synced folder, and when it was changed.
      (e.data.meta || []).forEach((m, i) => { const f = files[i]; if (!f) return; try { f.beamPath = (m.path ? m.path + "/" : "") + f.name; f.beamMtime = m.mtime; f.beamCtime = m.ctime; } catch {} });
      return syncSend(files, e.data.to, e.data.batch, e.data.sync);
    }
    if (e.data.op === "dropSend") return dropSend(files, e.data.to, e.data.batch, e.data.folder);
    shareFromDesktop(files, e.data.text || null, e.data.to || null);
  });
}
function nativeStatus() {
  if (!native) return;
  const busy = [...S.tx.values()].some((t) => !["done", "failed", "asking"].includes(t.state));
  const peers = S.peers.map((p) => ({ id: p.id, name: p.name, kind: p.form || p.kind, look: LOOKS.includes(p.look) ? p.look : lookFor(p.kind, p.form, null, p.model), model: p.model || undefined, mine: !!p.mine || (!!S.paired[p.id] && S.paired[p.id].pub === p.pub) }));
  const key = JSON.stringify([S.online, !!S.user, busy, peers]);
  if (key === nativeStatus.last) return;
  nativeStatus.last = key;
  native.postMessage({ op: "status", online: S.online, signedIn: !!S.user, peers: S.peers.length, devices: peers, busy });
}

// A small progress card in the corner of the screen (Mac and Windows apps), and the tab title in browsers.
const LIVE = ["connecting", "receiving", "sending", "finishing", "paused", "reconnecting"];
let progTimer = 0, progShown = false;
function nativeProgressSoon() { if (!progTimer) progTimer = setTimeout(() => { progTimer = 0; nativeProgress(); }, 250); }
function nativeProgress() {
  const live = [...S.tx.values()].filter((t) => LIVE.includes(t.state));
  const t = live.find((x) => x.dir === "in") || live[0];
  const frac = t && t.total ? Math.min(1, shownDone(t) / t.total) : 0;
  if (!native) { document.title = t ? `Beam (${Math.floor(frac * 100)}%)` : "Beam"; return; }
  if (!t) {
    if (progShown) { progShown = false; native.postMessage({ op: "progress", show: false }); }
    return;
  }
  t.inPopup = progShown = true;
  const paused = t.state === "paused" || t.state === "reconnecting";
  native.postMessage({
    op: "progress", show: true, state: paused ? "paused" : "active", dir: t.dir, pct: frac,
    title: (t.dir === "in" ? "Receiving " : "Sending ") + describeItems(t.items),
    detail: paused ? "Connection lost. Reconnecting…" : (t.dir === "in" ? "From " : "To ") + t.peer.name + (live.length > 1 ? ` and ${live.length - 1} more` : "") + (secondsLeft(t) >= 0 ? " · " + leftText(secondsLeft(t)) : ""),
  });
}
// A transfer just ended: show how it went for a moment, unless another one is still running.
function progressFinal(t) {
  if (!native) return nativeProgressSoon();
  if ([...S.tx.values()].some((x) => x !== t && LIVE.includes(x.state))) return nativeProgressSoon();
  progShown = false;
  const done = t.state === "done";
  const quiet = !t.inPopup || (!done && ["Cancelled", "Declined", "Expired"].includes(t.reason));
  if (quiet) return native.postMessage({ op: "progress", show: false });
  const what = describeItems(t.items);
  native.postMessage({
    op: "progress", show: true, state: done ? "done" : "failed", dir: t.dir, pct: done ? 1 : t.total ? Math.min(1, shownDone(t) / t.total) : 0,
    title: done ? (t.dir === "in" ? "Received " : "Sent ") + what : (t.dir === "in" ? "Didn't receive " : "Didn't send ") + what,
    detail: done ? (t.dir === "in" ? "From " : "To ") + t.peer.name : t.reason || "Something went wrong",
    // On a Mac the system's "Received" notification appears in the same corner, so step aside for it.
    hold: done ? (t.dir === "in" && nativeKind === "mac" ? 0 : 3000) : 5000,
  });
}

// ---------- favorites ----------
// Devices pinned to the top, kept on this device. Pin or unpin from a device's "Send to" sheet.
function favList() { const f = store.get("favs", []); return Array.isArray(f) ? f : []; }
function isFav(id) { return favList().includes(id); }
function toggleFav(id) {
  const f = favList(), i = f.indexOf(id);
  if (i >= 0) f.splice(i, 1); else f.push(id);
  store.set("favs", f);
  render();
}
function byFavorite(peers) {
  const f = favList();
  return peers.slice().sort((a, b) => {
    const fa = f.indexOf(a.id), fb = f.indexOf(b.id);
    if (fa >= 0 || fb >= 0) return (fa < 0 ? 1e9 : fa) - (fb < 0 ? 1e9 : fb);
    return 0;
  });
}

// ---------- UI ----------
const ICONS = {
  many: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M8 7.5V5.5a2 2 0 0 1 2-2h6l4 4v9a2 2 0 0 1-2 2h-2M4 10.5a2 2 0 0 1 2-2h5l4 4v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z"/></svg>',
  starLine: '<svg viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" d="m12 3.6 2.6 5.3 5.8.85-4.2 4.1 1 5.8L12 16.9l-5.2 2.75 1-5.8-4.2-4.1 5.8-.85z"/></svg>',
  phone: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M7.5 4a1.5 1.5 0 0 1 1.5 -1.5h6a1.5 1.5 0 0 1 1.5 1.5v16a1.5 1.5 0 0 1 -1.5 1.5h-6a1.5 1.5 0 0 1 -1.5 -1.5z"/><path d="M11 18.5h2"/></svg>',
  laptop: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5 6.5a1.5 1.5 0 0 1 1.5 -1.5h11a1.5 1.5 0 0 1 1.5 1.5v8h-14z"/><path d="M2.5 17.5h19l-1 1.5h-17z"/></svg>',
  desktop: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 5.5a1.5 1.5 0 0 1 1.5 -1.5h14a1.5 1.5 0 0 1 1.5 1.5v9a1.5 1.5 0 0 1 -1.5 1.5h-14a1.5 1.5 0 0 1 -1.5 -1.5z"/><path d="M12 16v3.5M8.5 20h7"/></svg>',
  tablet: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 4.5a2 2 0 0 1 2 -2h13a2 2 0 0 1 2 2v15a2 2 0 0 1 -2 2h-13a2 2 0 0 1 -2 -2z"/><path d="M10.5 18.5h3"/></svg>',
  allinone: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 4.5a1.5 1.5 0 0 1 1.5 -1.5h15a1.5 1.5 0 0 1 1.5 1.5v10a1.5 1.5 0 0 1 -1.5 1.5h-15a1.5 1.5 0 0 1 -1.5 -1.5z"/><path d="M3 12.5h18"/><path d="M10.5 16l-.8 4h4.6l-.8 -4M8.5 20.5h7"/></svg>',
  mini: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12.5a1.5 1.5 0 0 1 1.5 -1.5h15a1.5 1.5 0 0 1 1.5 1.5v3a1.5 1.5 0 0 1 -1.5 1.5h-15a1.5 1.5 0 0 1 -1.5 -1.5z"/><path d="M3.6 11.3l2.2 -2.8h12.4l2.2 2.8"/><path d="M17 14h.6"/></svg>',
  studio: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 10.5a1.5 1.5 0 0 1 1.5 -1.5h13a1.5 1.5 0 0 1 1.5 1.5v8a1.5 1.5 0 0 1 -1.5 1.5h-13a1.5 1.5 0 0 1 -1.5 -1.5z"/><path d="M4.6 9.3l2.2 -3.3h10.4l2.2 3.3"/><path d="M7.2 16.5h.4M9.2 16.5h.4M13.8 16.5h3"/></svg>',
  tower: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M7 4a1.5 1.5 0 0 1 1.5 -1.5h7a1.5 1.5 0 0 1 1.5 1.5v16a1.5 1.5 0 0 1 -1.5 1.5h-7a1.5 1.5 0 0 1 -1.5 -1.5z"/><path d="M10 6.5h4M10 9h4"/><path d="M12 17.2h.01"/></svg>',
  globe: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0 -18z"/><path d="M3 12h18M12 3c2.5 2.6 3.6 5.6 3.6 9s-1.1 6.4 -3.6 9c-2.5 -2.6 -3.6 -5.6 -3.6 -9s1.1 -6.4 3.6 -9z"/></svg>',
  gear: '<svg viewBox="0 0 24 24"><g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 7h8m6 0h2M4 17h2m6 0h8"/><circle cx="15" cy="7" r="2.5"/><circle cx="9" cy="17" r="2.5"/></g></svg>',
  down: '<svg viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" d="M12 5v14m-6-6 6 6 6-6"/></svg>',
  up: '<svg viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" d="M12 19V5m-6 6 6-6 6 6"/></svg>',
  check: '<svg viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" d="m5 12.5 4.5 4.5L19 7.5"/></svg>',
  star: '<svg viewBox="0 0 24 24"><path fill="currentColor" d="m12 2.8 2.8 5.9 6.4.8-4.7 4.4 1.2 6.4L12 17.2l-5.7 3.1 1.2-6.4-4.7-4.4 6.4-.8z"/></svg>',
  cross: '<svg viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" d="M7 7l10 10M17 7 7 17"/></svg>',
  pause: '<svg viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" d="M9 7v10m6-10v10"/></svg>',
  file: '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zm4 18H6V4h7v5h5z"/></svg>',
  text: '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M5 4v3h5.5v12h3V7H19V4z"/></svg>',
  folder: '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M10 4H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-8z"/></svg>',
};
// ----- device pictures -----
// Every device gets a picture from /icons: the exact look when we know it (a Mac Studio, a ThinkPad,
// a Pixel), otherwise one for its kind of device. Devices work out their own look and tell the server.
const LOOKS = ["macbook", "macbookpro", "macbookair", "imac", "macmini", "macstudio", "macpro", "iphone", "ipad",
  "pixel", "galaxy", "galaxyfold", "galaxyflip", "android", "galaxytab", "androidtablet",
  "thinkpad", "xps", "latitude", "alienware", "spectre", "elitebook", "omen", "yoga", "legion", "zenbookduo", "rog",
  "surfacelaptop", "surfacelaptopstudio", "surfacepro", "razer", "framework", "galaxybook", "predator", "chromebook",
  "gaminglaptop", "pclaptop", "pctower", "pcdesktop", "pcallinone", "minipc", "browser"];
/** The picture for a device, from what it is (kind/form) and, when known, who made it and its model name. */
function lookFor(kind, form, maker, model) {
  const m = String(model || "").toLowerCase(), mk = String(maker || "").toLowerCase();
  const has = (...w) => w.some((x) => m.includes(x));
  if (kind === "mac") {
    if (has("macbook pro")) return "macbookpro";
    if (has("macbook air")) return "macbookair";
    if (has("macbook")) return "macbook";
    if (m.startsWith("imac")) return "imac";
    if (has("mac mini")) return "macmini";
    if (has("mac studio")) return "macstudio";
    if (has("mac pro")) return "macpro";
    return { allinone: "imac", mini: "macmini", studio: "macstudio", tower: "macpro" }[form] || "macbook";
  }
  if (kind === "iphone") return "iphone";
  if (kind === "ipad") return "ipad";
  if (kind === "chromebook") return "chromebook";
  if (kind === "android") return form === "tablet" ? "androidtablet" : "android";
  if (kind === "windows") {
    if (has("surface laptop studio")) return "surfacelaptopstudio";
    if (has("surface laptop")) return "surfacelaptop";
    if (has("surface pro", "surface go", "surface book")) return "surfacepro";
    if (has("thinkpad")) return "thinkpad";
    if (has("legion")) return "legion";
    if (has("yoga")) return "yoga";
    if (has("alienware") || mk.includes("alienware")) return "alienware";
    if (has("xps")) return "xps";
    if (has("latitude", "precision") && form !== "tower" && form !== "desktop") return "latitude";
    if (has("spectre")) return "spectre";
    if (has("elitebook", "probook", "zbook") && form === "laptop") return "elitebook";
    if (has("omen", "victus")) return form === "laptop" ? "omen" : "pctower";
    if (has("zenbook duo")) return "zenbookduo";
    if (has("rog ", "rog-", "zephyrus", "strix", "tuf gaming")) return form === "laptop" ? "rog" : "pctower";
    if (mk.includes("razer")) return "razer";
    if (mk.includes("framework")) return "framework";
    if (has("galaxy book") || (mk.includes("samsung") && form === "laptop")) return "galaxybook";
    if (has("predator", "helios", "nitro")) return form === "laptop" ? "predator" : "pctower";
    if (mk.includes("micro-star") || mk === "msi") return form === "laptop" ? "gaminglaptop" : "pctower";
  }
  return { laptop: "pclaptop", tablet: kind === "windows" ? "surfacepro" : "androidtablet", allinone: "pcallinone", mini: "minipc",
    tower: "pctower", desktop: "pcdesktop", phone: "android", studio: "macstudio" }[form] || (kind === "windows" ? "pcdesktop" : "browser");
}
/** A device's picture as an <img>. Takes a peer (or anything with kind/form/look/model). */
function devIcon(p) {
  p = (p && p.id && peerById(p.id)) || p || {};
  const look = LOOKS.includes(p.look) ? p.look : lookFor(p.kind, p.form, null, p.model);
  return `<img class="dev" src="/icons/${look}.svg" alt="" draggable="false">`;
}
const peerById = (id) => S.peers.concat(S.offline || []).find((x) => x.id === id);
const formOf = (id) => (peerById(id) || {}).form;

function render() {
  refreshPage(); // an open Settings page may show some of this
  document.body.classList.toggle("offline", !S.online);
  document.body.classList.toggle("searching", S.online && !S.peers.length);
  const acct = $("#settingsBtn");
  acct.hidden = !S.user;
  const chip = S.user ? `<span class="initial">${esc((S.user.name || "?").trim().charAt(0).toUpperCase())}</span><span class="who">${esc(S.user.name)}</span>${ICONS.gear}` : "";
  if (acct.dataset.html !== chip) { acct.innerHTML = chip; acct.dataset.html = chip; }
  const box = $("#peers");
  const ids = new Set(S.peers.concat(S.offline || []).map((p) => p.id));
  const fresh = [];
  for (const el of [...box.children]) if (!el._leaving && !ids.has(el.dataset.id)) leave(el, [{ opacity: 1 }, { opacity: 0, transform: "scale(.6) translateY(10px)" }], 240);
  const ordered = byFavorite(S.peers).concat(byFavorite(S.offline || []));
  // Names of my own devices, to catch a stranger's device using one of them ("Will's MacBook").
  const looks = (n) => String(n || "").normalize("NFKC").toLowerCase().replace(/[\s'’`._-]+/g, "");
  const myNames = new Set(ordered.filter((p) => (!!S.paired[p.id] && S.paired[p.id].pub === p.pub) || p.mine).map((p) => looks(p.name)));
  for (const p of ordered) {
    let el = box.querySelector(`[data-id="${p.id}"]`);
    const paired = (!!S.paired[p.id] && S.paired[p.id].pub === p.pub) || p.mine;
    const fav = isFav(p.id);
    const off = !!p.offline;
    const lookalike = !paired && myNames.has(looks(p.name));
    const html = `<div class="avatar">${fav ? `<span class="star" title="Pinned to the top">${ICONS.star}</span>` : ""}${devIcon(p)}${RING}</div>
      <div class="name">${esc(p.name)}</div><div class="tag ${off ? "" : paired ? "paired" : lookalike ? "warn" : ""}">${off ? "Offline" : paired ? "My device" : lookalike ? "Not your device" : p.kind === "guest" ? "Guest" : "Paired"}</div>`;
    if (!el) {
      el = document.createElement("button");
      el.className = "peer";
      el.dataset.id = p.id;
      el.onclick = () => chooseWhat(p.id);
      el.ondragover = (e) => { e.preventDefault(); el.classList.add("drop"); };
      el.ondragleave = () => el.classList.remove("drop");
      el.ondrop = (e) => {
        e.preventDefault();
        el.classList.remove("drop");
        const text = !(e.dataTransfer.files || []).length && (e.dataTransfer.getData("text/uri-list") || e.dataTransfer.getData("text/plain"));
        const entries = [...(e.dataTransfer.items || [])].map((i) => (i.kind === "file" && i.webkitGetAsEntry ? i.webkitGetAsEntry() : null));
        const plain = [...(e.dataTransfer.files || [])];
        (async () => {
          const files = entries.some(Boolean) ? await filesFromEntries(entries.filter(Boolean)) : plain;
          const peer = S.peers.find((x) => x.id === p.id);
          if (peer && (files.length || text)) sendItems(peer, files, text || null);
        })();
      };
      el.style.setProperty("--i", box.children.length);
      box.appendChild(el);
      el.addEventListener("pointerdown", () => FX.pulse(el.querySelector(".avatar"), "tapped", 500));
      fresh.push(el);
    }
    if (el.dataset.html !== html) { el.innerHTML = html; el.dataset.html = html; el.setAttribute("aria-label", "Send to " + p.name); }
    el.title = p.model ? `${p.name} · ${String(p.model).slice(0, 40)}` : p.name; // hover shows e.g. "Mac Studio (2022)"
    el.classList.toggle("mine", paired);
    el.classList.toggle("fav", fav);
    el.classList.toggle("offline", off);
  }
  // Keep the on-screen order matching: pinned devices first.
  ordered.forEach((p, i) => { const el = box.querySelector(`[data-id="${p.id}"]`); if (el && box.children[i] !== el) box.insertBefore(el, box.children[i] || null); });
  // A new device pops in with a little ping from the beam.
  fresh.forEach((el, i) => setTimeout(() => { if (el.isConnected) { FX.pulse(el.querySelector(".avatar"), "ping", 1000); FX.spark(FX.you(), el.querySelector(".avatar"), { ms: 600 }); } }, 120 + i * 90));
  $("#empty").style.display = S.peers.length || (S.offline || []).length ? "none" : "";
  $("#empty").innerHTML = S.replaced ? `Beam is open in another window on this device<small>Only one window can be connected at a time. <a href="#" id="useHere">Use it here</a></small>`
    : S.guest ? `${esc(S.guest.toName)} isn't online right now<small>Ask them to open Beam. This page will connect by itself.</small>`
    : !S.user && !S.online && ws && ws.readyState === 1 ? "Sign in to use Beam" : S.online
    ? "Looking for devices<small>Open Beam on another device that's signed in as you, or on this WiFi.</small>"
    : "Connecting to Beam…";
  $("#me").innerHTML = S.guest ? `<b>${esc(store.get("guestName", "") || "Guest")}</b><span>Tap ${esc(S.guest.toName)} to send them files</span>`
    : S.pending ? `<b>Choose a device to send ${esc(pendingLabel())}</b><a href="#" id="pcx">Cancel</a>`
    : `<b>${esc(S.name)}</b><span>Visible to your devices</span>${S.peers.length > 1 ? `<a href="#" id="many">Send to several devices</a>` : ""}`;
  const useHere = $("#useHere");
  if (useHere) useHere.onclick = (e) => { e.preventDefault(); S.replaced = false; backoff = 1000; connect(true); render(); };
  const many = $("#many");
  if (many) many.onclick = (e) => { e.preventDefault(); chooseWhatMany(); };
  const pcx = $("#pcx");
  if (pcx) pcx.onclick = (e) => { e.preventDefault(); S.pending = null; render(); };
  for (const t of S.tx.values()) if (t.dir === "out") renderRing(t);
  nativeStatus();
}

function pendingLabel() {
  const p = S.pending;
  if (!p) return "";
  const n = (p.files || []).length;
  if (!n) return "what you shared";
  const tops = new Set(p.files.map((f) => cleanPath(relPathOf(f)).split("/")[0]).filter(Boolean));
  if (tops.size === 1 && p.files.every((f) => relPathOf(f))) return `the folder "${[...tops][0]}"`;
  if (n === 1) return p.files[0].name;
  return n + ((p.files || []).every((f) => /^video\//.test(f.type)) ? " videos" : (p.files || []).every((f) => /^image\//.test(f.type)) ? " photos" : " files");
}

// Files handed over by the Mac or Windows app ("Send with Beam"): pick a device and go.
// The device list with checkboxes: pick any number, then one Send. Used whenever something is
// ready to go but no device has been chosen yet (desktop share, drag-drop onto the stage, "Send to several").
function showRecipients(files, text, title) {
  S.pending = { files, text: text || null };
  render();
  const list = () => byFavorite(S.peers).map((p) => `<label class="item pick"><span>${devIcon(p)}<span>${esc(p.name)}<small class="sub">${isFav(p.id) ? "Pinned, " : ""}${S.paired[p.id] || p.mine ? "My device" : "Paired"}</small></span></span><input type="checkbox" class="check" value="${p.id}" ${S.pickSel && S.pickSel.has(p.id) ? "checked" : ""}></label>`).join("")
    || '<div class="item"><span class="sub">Looking for devices… Open Beam on the other device.</span></div>';
  openSheet(`<h2>${esc(title || "Send " + pendingLabel())}</h2>
    <p>${files.length ? fmtSize(files.reduce((a, f) => a + f.size, 0)) + ". " : ""}Pick one device or several.</p>
    <div class="list" id="pickList">${list()}</div>
    <p class="pick-who" id="pickWho"></p>
    <div class="actions"><button class="btn ghost" id="cx">Cancel</button><button class="btn primary" id="go" disabled>Send</button></div>`, () => { S.pickOpen = false; S.pickSel = null; });
  S.pickOpen = true;
  S.pickSel = S.pickSel || new Set();
  const wire = () => {
    document.querySelectorAll("#pickList .check").forEach((c) => (c.onchange = () => { if (c.checked) S.pickSel.add(c.value); else S.pickSel.delete(c.value); update(); }));
    update();
  };
  const update = () => {
    for (const id of [...S.pickSel]) if (!S.peers.some((p) => p.id === id)) S.pickSel.delete(id);
    const n = S.pickSel.size, go = $("#go");
    if (go) { go.disabled = !n; go.textContent = n > 1 ? `Send to ${n} devices` : "Send"; }
    // Spell out who's ticked, full names, so there's no guessing.
    const who = $("#pickWho");
    if (who) {
      const names = [...S.pickSel].map((id) => (S.peers.find((p) => p.id === id) || {}).name).filter(Boolean);
      who.textContent = names.length ? "Sending to " + names.join(", ") : "";
    }
  };
  S.pickRefresh = () => { const box = $("#pickList"); if (box && S.pickOpen) { box.innerHTML = list(); wire(); } };
  wire();
  $("#cx").onclick = () => { S.pending = null; closeSheet(); render(); };
  $("#go").onclick = () => {
    const ids = [...S.pickSel], v = S.pending;
    S.pending = null;
    closeSheet();
    render();
    sendToMany(ids, v.files, v.text);
  };
}

// One send to several devices: a separate transfer to each, from the same files.
function sendToMany(ids, files, text) {
  const peers = ids.map((id) => S.peers.find((p) => p.id === id)).filter(Boolean);
  for (const p of peers) sendItems(p, files, text || null);
  if (peers.length > 1) toast(`Sending to ${peers.length} devices`);
}

function shareFromDesktop(files, text, to) {
  if (!files.length && !text) return;
  // Picked from the app's quick "Send to…" card: send straight away, no need to open Beam.
  if (to) {
    const ids = Array.isArray(to) ? to : [to];
    if (ids.some((id) => S.peers.some((p) => p.id === id))) { S.pending = null; render(); sendToMany(ids, files, text); return; }
  }
  if (native) native.postMessage({ op: "show" });
  showRecipients(files, text);
}

// A file that lives on the Mac: Beam reads it piece by piece from the Mac app as it sends,
// so even huge videos never have to be loaded all at once.
function macFile(f) {
  const reader = window.webkit.messageHandlers.beamFile;
  const slice = (a, b) => ({
    arrayBuffer: async () => {
      const end = Math.min(b, f.size);
      if (end <= a) return new ArrayBuffer(0);
      const b64s = await reader.postMessage({ op: "read", fid: f.fid, off: a, len: end - a });
      return unb64(b64s).buffer;
    },
  });
  return { name: f.name, size: f.size, type: f.type || "application/octet-stream", beamPath: f.path ? f.path + "/" + f.name : "", beamSrc: f.src || "", slice };
}

// Dropped folders come as directory entries; walk them and tag each file with its path inside the drop.
async function filesFromEntries(entries) {
  const out = [];
  const walk = async (entry, prefix) => {
    if (out.length >= MAX_ITEMS) return;
    if (entry.isFile) {
      const f = await new Promise((res, rej) => entry.file(res, rej)).catch(() => null);
      if (f) { f.beamPath = prefix ? prefix + "/" + f.name : ""; out.push(f); }
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      for (;;) {
        const batch = await new Promise((res, rej) => reader.readEntries(res, rej)).catch(() => []);
        if (!batch.length) break;
        for (const e of batch) await walk(e, prefix ? prefix + "/" + entry.name : entry.name);
      }
    }
  };
  for (const e of entries) await walk(e, "");
  return out;
}

function renderRing(t) {
  const el = document.querySelector(`.peer[data-id="${t.peer.id}"] .ring .arc`);
  if (!el) return;
  const active = ["waiting", "connecting", "sending", "finishing", "paused", "reconnecting"].includes(t.state);
  const frac = active ? (t.total ? shownDone(t) / t.total : 0) : 0;
  const ring = el.parentNode;
  ring.classList.toggle("on", active);
  // Waiting for the other side to accept: a short arc chases round the avatar instead of sitting still.
  ring.classList.toggle("wait", active && (t.state === "waiting" || t.state === "connecting" || t.state === "reconnecting") && frac === 0);
  ring.classList.toggle("paused", t.state === "paused");
  el.style.strokeDashoffset = String(RING_C * (1 - Math.min(1, Math.max(0, frac))));
}

// What a transfer is, and one plain sentence about where it stands.
function txTitle(t) {
  if (t.items.length === 1) return t.items[0].text ? "Text" : t.items[0].name;
  return describeItems(t.items);
}
function txLine(t) {
  const line = txLine0(t);
  if (t.relayAsking) return "Waiting for you to allow the relay";
  return t.relay && !["done", "failed"].includes(t.state) ? line + " · via relay" : line;
}
function txLine0(t) {
  const n = t.peer.name;
  switch (t.state) {
    case "preparing": return "Getting ready to send to " + n;
    case "waiting": return "Waiting for " + n + " to accept";
    case "asking": return n + " wants to send you this";
    case "connecting": return "Connecting to " + n;
    case "sending": return "Sending to " + n;
    case "receiving": return "Receiving from " + n;
    case "finishing": return "Finishing up";
    case "paused": return t.dir === "out" && !S.peers.some((p) => p.id === t.peer.id)
      ? `Waiting for ${n} to come back. It picks up where it stopped`
      : "Connection lost. It will pick up where it stopped";
    case "reconnecting": return "Reconnecting to " + n;
    case "done": return (t.dir === "out" ? "Sent to " : "Received from ") + n;
    default: {
      const why = String(t.reason || "Something went wrong");
      return (t.dir === "out" ? "Not sent to " : "Not received from ") + n + ": " + why.charAt(0).toLowerCase() + why.slice(1);
    }
  }
}
function txIcon(t) {
  if (t.state === "done") return ICONS.check;
  if (t.state === "failed") return ICONS.cross;
  if (t.state === "paused" || t.state === "reconnecting") return ICONS.pause;
  return t.dir === "in" ? ICONS.down : ICONS.up;
}

function renderTxList() {
  const box = $("#transfers");
  const tids = new Set(S.tx.keys());
  for (const el of [...box.children]) if (!el._leaving && !tids.has(el.dataset.tid)) leave(el, [{ opacity: 1 }, { opacity: 0, transform: "translateX(14px)" }], 220);
  for (const t of [...S.tx.values()].reverse()) renderTx(t);
}

const SHOW_FILES = 25;
function renderTx(t) {
  nativeStatusSoon();
  nativeProgressSoon();
  const box = $("#transfers");
  let el = box.querySelector(`[data-tid="${t.tid}"]`);
  if (!S.tx.has(t.tid)) { FX.stop(t); if (el) el.remove(); return; }
  if (!el) {
    el = document.createElement("div");
    el.dataset.tid = t.tid;
    box.prepend(el);
  }
  el.className = "tx " + t.state;
  const moving = ["sending", "receiving", "paused", "reconnecting"].includes(t.state);
  const pct = t.total ? Math.floor((100 * shownDone(t)) / t.total) : 0;
  let body = "";
  if (moving) body += `<div class="bar"><i style="width:${t.total ? (100 * shownDone(t)) / t.total : 0}%"></i></div>`;
  const one = t.state === "done" && t.items.length === 1 && t.received && t.received.length === 1 && !t.received[0].text ? t.received[0] : null;
  const folderZip = t.state === "done" && t.sink === "memory" && t.received && t.received.length > 1 && (topFolder(t.items) || t.received.length > SHOW_FILES) && t.received.every((r) => r.url);
  let oneBtn = "";
  if (one) {
    oneBtn = one.url ? `<a class="btn ghost small" href="${one.url}" download="${esc(one.name)}">Save</a>`
      : "folder" in one ? `<span class="size">Saved${one.folder ? " in " + esc(one.folder) : ""}</span>`
      : one.converting ? `<span class="size">Converting…</span>` : one.path ? `<button class="btn ghost small" data-reveal="${esc(one.path)}">${revealLabel}</button>` : `<span class="size">Saving…</span>`;
  } else if (folderZip) {
    body += `<div class="files"><div class="file"><span class="sub">${t.received.length} files</span><button class="btn ghost small" data-zip="${t.tid}">Save as .zip</button></div></div>`;
  } else if (t.received && t.received.length) {
    body += '<div class="files">';
    // Long batches list the first few; drawing thousands of rows on every file would slow receiving down.
    const texts = t.received.filter((r) => r.text), files = t.received.filter((r) => !r.text);
    const more = Math.max(0, files.length - SHOW_FILES);
    for (const r of texts.concat(files.slice(0, SHOW_FILES))) {
      if (r.text) {
        const isUrl = /^https?:\/\/\S+$/.test(r.text.trim());
        body += `<div class="text">${esc(r.text)}</div><div class="row">` +
          (isUrl ? `<a class="btn primary small" href="${esc(r.text.trim())}" target="_blank" rel="noopener noreferrer">Open link</a>` : "<span></span>") +
          `<button class="btn ghost small" data-copy="${esc(r.text)}">Copy</button></div>`;
      } else if (r.url) {
        body += `<div class="file"><span>${r.path ? `<span class="sub">${esc(r.path)}/</span>` : ""}${esc(r.name)}</span><a class="btn ghost small" href="${r.url}" download="${esc(r.name)}">Save</a></div>`;
      } else if (r.gone) {
        body += `<div class="file"><span>${r.path ? `<span class="sub">${esc(r.path)}/</span>` : ""}${esc(r.name)}</span><span class="sub">No longer kept. Ask for it again</span></div>`;
      } else if ("folder" in r) {
        body += `<div class="file"><span>${esc(r.name)}</span><span class="sub">Saved${r.folder ? " in " + esc(r.folder) : ""}</span></div>`;
      } else if (r.nid) {
        body += `<div class="file"><span>${esc(r.name)}</span>${r.converting ? '<span class="sub">Converting…</span>' : r.path ? `<button class="btn ghost small" data-reveal="${esc(r.path)}">${revealLabel}</button>` : '<span class="sub">Saving…</span>'}</div>`;
      }
    }
    if (more) body += `<div class="file"><span class="sub">and ${more} more file${more === 1 ? "" : "s"}</span></div>`;
    body += "</div>";
  }
  let btns = "";
  if (t.state === "asking") btns = `<button class="btn primary small" data-act="accept">Accept</button><button class="btn ghost small" data-act="decline">Decline</button>`;
  else if (t.relayAsking) btns = `<button class="btn primary small" data-act="relay-go">Use relay</button><button class="btn ghost small" data-act="relay-no">Don't send</button>`;
  else if (!["done", "failed"].includes(t.state)) btns = `<button class="btn ghost small" data-act="cancel">Cancel</button>`;
  else btns = (t.state === "failed" && t.dir === "out" && t.blobs && t.reason !== "Declined" ? `<button class="btn ghost small" data-act="again">Send again</button>` : "") +
    `<button class="btn ghost small icon" data-act="clear" aria-label="Remove from list">✕</button>`;
  const side = moving ? `<span class="pct">${pct}%</span>` : t.total && !t.items.every((i) => i.text) ? `<span class="size">${fmtSize(t.total)}</span>` : "";
  const html = `<div class="tx-head"><span class="tx-ico">${txIcon(t)}</span><div class="tx-text"><div class="title">${esc(txTitle(t))}</div><div class="sub">${esc(txLine(t))}</div>${moving ? '<div class="eta"></div>' : ""}</div><div class="tx-side">${one ? oneBtn : side}${btns}</div></div>${body}`;
  if (el.dataset.html !== html) {
    el.innerHTML = html;
    el.dataset.html = html;
    el.querySelectorAll("[data-act]").forEach((b) => (b.onclick = () => {
      const a = b.dataset.act;
      if (a === "accept") accept(t, true);
      else if (a === "decline") decline(t);
      else if (a === "cancel") cancelTx(t);
      else if (a === "relay-go" && t.relayAnswer) t.relayAnswer(true);
      else if (a === "relay-no" && t.relayAnswer) t.relayAnswer(false);
      else if (a === "again") sendAgain(t);
      else if (a === "clear") { for (const r of t.received || []) if (r.url) URL.revokeObjectURL(r.url); S.tx.delete(t.tid); renderTxList(); }
    }));
    el.querySelectorAll("[data-copy]").forEach((b) => (b.onclick = () => { navigator.clipboard.writeText(b.dataset.copy).then(() => toast("Copied")); }));
    el.querySelectorAll("[data-zip]").forEach((b) => (b.onclick = () => saveFolderZip(t, b)));
    el.querySelectorAll("[data-reveal]").forEach((b) => (b.onclick = () => native && native.postMessage({ op: "reveal", path: b.dataset.reveal })));
  }
  if (t.dir === "out") renderRing(t);
  FX.onTx(t, el);
}

// ---------- animations ----------
// Small moments of motion that show what's happening: devices pop in, sparks travel along
// the beam while a transfer runs, and a finished transfer lands with a burst.
// All of it is skipped when the system asks for reduced motion.
const FX = {
  calm: () => !window.matchMedia || window.matchMedia("(prefers-reduced-motion: reduce)").matches,
  layer() {
    let l = document.getElementById("fx");
    if (!l) { l = document.createElement("div"); l.id = "fx"; l.setAttribute("aria-hidden", "true"); document.body.appendChild(l); }
    return l;
  },
  center(el) {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (!r.width && !r.height) return null;
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  },
  you() { return document.querySelector(".you-dot"); },
  peerAvatar(id) { const el = document.querySelector(`#peers [data-id="${id}"] .avatar`); return el; },
  // Moves an element in a straight line from one element to another, following both live (the device
  // circles float gently), so it always lands right in the circle. draw(el, x, y, k) styles each frame.
  fly(el, fromEl, toEl, ms, draw, done) {
    const start = performance.now();
    const ease = (k) => (k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2);
    const step = (now) => {
      const a = this.center(fromEl), b = this.center(toEl);
      const k = Math.min(1, (now - start) / ms);
      if (!a || !b || !el.isConnected) { el.remove(); return; }
      const e = ease(k);
      draw(el, a.x + (b.x - a.x) * e, a.y + (b.y - a.y) * e, k);
      if (k < 1) requestAnimationFrame(step); else { el.remove(); if (done) done(); }
    };
    requestAnimationFrame(step);
  },
  // A glowing spark that travels straight from one element into another.
  spark(fromEl, toEl, opts = {}) {
    if (this.calm() || document.hidden) return;
    if (!this.center(fromEl) || !this.center(toEl)) return;
    const d = document.createElement("i");
    d.className = "spark" + (opts.big ? " big" : "") + (opts.good ? " good" : "");
    d.style.opacity = "0";
    this.layer().appendChild(d);
    this.fly(d, fromEl, toEl, opts.ms || 720, (el, x, y, k) => {
      el.style.transform = `translate(${x}px, ${y}px) scale(${0.7 + Math.sin(k * Math.PI) * 0.5})`;
      el.style.opacity = String(k < 0.1 ? k * 10 : k > 0.92 ? (1 - k) / 0.08 : 1);
    }, opts.onland);
  },
  // A ring of particles bursting out of an element.
  burst(el, opts = {}) {
    if (this.calm() || document.hidden) return;
    const c = this.center(el);
    if (!c) return;
    const n = opts.n || 14, colors = opts.colors || ["#5cc8ff", "#4ade9a", "#ffffff", "#2f6bff"];
    for (let i = 0; i < n; i++) {
      const p = document.createElement("i");
      p.className = "bit" + (i % 3 === 0 ? " long" : "");
      p.style.background = colors[i % colors.length];
      this.layer().appendChild(p);
      const ang = (i / n) * Math.PI * 2 + Math.random() * 0.4, dist = (opts.size || 54) * (0.7 + Math.random() * 0.6);
      const rot = (ang * 180) / Math.PI + 90;
      p.animate([
        { transform: `translate(${c.x}px, ${c.y}px) rotate(${rot}deg) scale(1)`, opacity: 1 },
        { transform: `translate(${c.x + Math.cos(ang) * dist}px, ${c.y + Math.sin(ang) * dist + 10}px) rotate(${rot + 120}deg) scale(.4)`, opacity: 0 },
      ], { duration: 650 + Math.random() * 350, easing: "cubic-bezier(.15,.7,.3,1)" }).onfinish = () => p.remove();
    }
  },
  // Re-runs a one-shot CSS animation class on an element.
  pulse(el, cls, ms = 900) {
    if (!el || this.calm()) return;
    el.classList.remove(cls);
    void el.offsetWidth;
    el.classList.add(cls);
    setTimeout(() => el.classList.remove(cls), ms);
  },
  // Sending starts: a little file card flies straight from you to the device, which catches it.
  launch(t) {
    if (this.calm() || document.hidden) return;
    const from = this.you(), to = this.peerAvatar(t.peer.id);
    if (!this.center(from) || !this.center(to)) return;
    const card = document.createElement("div");
    card.className = "flycard";
    const files = t.items.filter((i) => !i.text);
    card.innerHTML = files.length > 1 ? `<span>${files.length}</span>` : t.items.some((i) => i.text) && !files.length ? "<span>Aa</span>" : "";
    this.layer().appendChild(card);
    let trails = 0;
    this.fly(card, from, to, 650, (el, x, y, k) => {
      el.style.transform = `translate(${x}px, ${y}px) rotate(${-12 + k * 24}deg) scale(${0.5 + Math.sin(k * Math.PI) * 0.6 - k * 0.2})`;
      el.style.opacity = String(k > 0.92 ? (1 - k) / 0.08 : 1);
      if (k > (trails + 1) * 0.15 && k < 0.95) { trails++; this.trail(x, y); }
    }, () => {
      this.pulse(to, "caught", 600);
      this.burst(to, { n: 8, size: 34, colors: ["#5cc8ff", "#ffffff"] });
    });
  },
  trail(x, y) {
    const d = document.createElement("i");
    d.className = "spark";
    this.layer().appendChild(d);
    d.animate([{ transform: `translate(${x}px, ${y}px) scale(.9)`, opacity: .8 }, { transform: `translate(${x}px, ${y}px) scale(.1)`, opacity: 0 }], { duration: 500, easing: "ease-out" }).onfinish = () => d.remove();
  },
  // A glowing beam between you and the other device, flowing the way the data goes.
  beam(t) {
    if (this.calm()) return;
    let svg = document.getElementById("fxBeam");
    if (!svg) {
      svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.id = "fxBeam";
      svg.setAttribute("aria-hidden", "true");
      document.body.appendChild(svg);
    }
    let path = svg.querySelector(`[data-tid="${t.tid}"]`);
    const a = this.center(this.you()), b = this.center(this.peerAvatar(t.peer.id));
    if (!a || !b) { if (path) path.remove(); return; }
    if (!path) {
      path = document.createElementNS("http://www.w3.org/2000/svg", "path");
      path.dataset.tid = t.tid;
      path.setAttribute("class", "beamline " + t.dir);
      svg.appendChild(path);
    }
    const [p, q] = t.dir === "out" ? [a, b] : [b, a];
    path.setAttribute("d", `M${p.x},${p.y} L${q.x},${q.y}`);   // straight, like the sparks
  },
  unbeam(t) { const el = document.querySelector(`#fxBeam [data-tid="${t.tid}"]`); if (el) el.remove(); },
  // A big finish for things you receive: confetti falls from the top of the window.
  confetti(n = 46) {
    if (this.calm() || document.hidden) return;
    const colors = ["#5cc8ff", "#4ade9a", "#ffffff", "#2f6bff", "#ffd166", "#ff8fab"];
    const w = window.innerWidth, h = window.innerHeight;
    for (let i = 0; i < n; i++) {
      const p = document.createElement("i");
      p.className = "bit confetti" + (i % 4 === 0 ? " long" : "");
      p.style.background = colors[i % colors.length];
      this.layer().appendChild(p);
      const x = Math.random() * w, drift = (Math.random() - 0.5) * 160, spin = (Math.random() - 0.5) * 900;
      p.animate([
        { transform: `translate(${x}px, -20px) rotate(0deg)`, opacity: 1 },
        { transform: `translate(${x + drift * 0.5}px, ${h * 0.5}px) rotate(${spin * 0.5}deg)`, opacity: 1, offset: 0.55 },
        { transform: `translate(${x + drift}px, ${h + 20}px) rotate(${spin}deg)`, opacity: 0.2 },
      ], { duration: 1600 + Math.random() * 1200, delay: Math.random() * 300, easing: "cubic-bezier(.25,.6,.5,1)" }).onfinish = () => p.remove();
    }
  },
  // A check mark floats up out of the device you sent to.
  check(el) {
    if (!el || document.hidden) return;
    const r = el.getBoundingClientRect();
    if (!r.width) return;
    const d = document.createElement("div");
    d.className = "done-check";
    d.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 12.5l4 4 8-9"/></svg>';
    d.style.left = r.left + r.width * 0.84 + "px";
    d.style.top = r.top + r.height * 0.84 + "px";
    this.layer().appendChild(d);
    const frames = this.calm()
      ? [{ opacity: 0 }, { opacity: 1, offset: 0.1 }, { opacity: 1, offset: 0.85 }, { opacity: 0 }]
      : [{ transform: "translate(-50%, -50%) scale(.3)", opacity: 0 }, { transform: "translate(-50%, -50%) scale(1.15)", opacity: 1, offset: 0.12 },
         { transform: "translate(-50%, -50%) scale(1)", opacity: 1, offset: 0.2 }, { transform: "translate(-50%, -50%) scale(1)", opacity: 1, offset: 0.85 },
         { transform: "translate(-50%, -50%) scale(.85)", opacity: 0 }];
    d.animate(frames, { duration: 2600, easing: "ease-out", fill: "forwards" }).onfinish = () => d.remove();
  },
  rise(el, text) {
    if (this.calm() || document.hidden) return;
    const c = this.center(el);
    if (!c) return;
    const d = document.createElement("div");
    d.className = "rise";
    d.textContent = text;
    this.layer().appendChild(d);
    d.animate([
      { transform: `translate(${c.x}px, ${c.y - 10}px) translate(-50%, -50%) scale(.4)`, opacity: 0 },
      { transform: `translate(${c.x}px, ${c.y - 44}px) translate(-50%, -50%) scale(1.1)`, opacity: 1, offset: 0.35 },
      { transform: `translate(${c.x}px, ${c.y - 70}px) translate(-50%, -50%) scale(1)`, opacity: 0 },
    ], { duration: 1300, easing: "cubic-bezier(.2,.8,.3,1)" }).onfinish = () => d.remove();
  },
  // While a transfer moves, sparks stream along the beam between you and the other device.
  stream(t) {
    if (t.fxTimer || this.calm()) return;
    const tick = () => {
      if (!S.tx.has(t.tid) || !["sending", "receiving", "finishing"].includes(t.state)) return this.stop(t);
      const peer = this.peerAvatar(t.peer.id), you = this.you();
      this.beam(t);
      if (!peer || !you) return;
      if (t.dir === "out") this.spark(you, peer, { ms: 760 });
      else this.spark(peer, you, { ms: 760 });
    };
    tick();
    t.fxTimer = setInterval(tick, 420);
  },
  stop(t) { if (t.fxTimer) { clearInterval(t.fxTimer); t.fxTimer = 0; } this.unbeam(t); },
  // Called on every transfer redraw: reacts only when the state changes.
  onTx(t, el) {
    const prev = t.fxState;
    if (prev === t.state) return;
    t.fxState = t.state;
    const moving = t.state === "sending" || t.state === "receiving" || t.state === "finishing";
    if (moving) this.stream(t); else this.stop(t);
    if (!prev) this.pulse(el, "enter", 600);
    // You hit send: the file flies to the device.
    if (!prev && t.dir === "out") setTimeout(() => this.launch(t), 30);
    // Someone wants to send you something: their device knocks.
    const peerEl = this.peerAvatar(t.peer.id);
    if (peerEl) peerEl.classList.toggle("knock", t.state === "asking");
    if (t.state === "done" && prev !== "done") {
      const peer = this.peerAvatar(t.peer.id);
      const target = t.dir === "out" ? peer : el.querySelector(".tx-ico");
      if (peer) this.pulse(peer, "landed", 1100);
      this.pulse(el.querySelector(".tx-ico"), "pop", 700);
      // Done: a green check pops onto the device it was with (or the transfer's own icon if that device
      // isn't on screen), holds a moment and fades. No confetti.
      setTimeout(() => this.check(peer || target || el.querySelector(".tx-ico")), 80);
    }
    if (t.state === "failed" && prev && prev !== "asking") this.pulse(el, "shake", 600);
  },
};

let statusTimer = 0;
function nativeStatusSoon() { if (native && !statusTimer) statusTimer = setTimeout(() => { statusTimer = 0; nativeStatus(); }, 500); }
let progressRaf = 0, lastProgress = 0;
function renderProgress(t) {
  // First, and not tied to drawing: the corner card has to keep moving while Beam's window is
  // hidden, and a hidden window never runs the drawing callback below.
  nativeProgressSoon();
  if (progressRaf) return;
  const now = performance.now();
  if (now - lastProgress < 120) return;
  lastProgress = now;
  progressRaf = requestAnimationFrame(() => {
    progressRaf = 0;
    const bar = document.querySelector(`[data-tid="${t.tid}"] .bar i`);
    if (bar) bar.style.width = (t.total ? (100 * shownDone(t)) / t.total : 0) + "%";
    const pct = document.querySelector(`[data-tid="${t.tid}"] .pct`);
    if (pct) pct.textContent = (t.total ? Math.floor((100 * shownDone(t)) / t.total) : 0) + "%";
    // Time left: changes at most once a second, so it's readable.
    const eta = document.querySelector(`[data-tid="${t.tid}"] .eta`);
    if (eta && now - (t.etaAt || 0) > 1000) { t.etaAt = now; eta.textContent = etaText(t); }
    if (t.dir === "out") renderRing(t);
  });
}

// A whole received folder as one download (browsers can't save a folder directly). Stored, not compressed.
async function saveFolderZip(t, btn) {
  btn.disabled = true;
  btn.textContent = "Preparing…";
  try {
    const files = [];
    for (const r of t.received) {
      const blob = await (await fetch(r.url)).blob();
      files.push({ path: (r.path ? r.path + "/" : "") + r.name, blob });
    }
    const zip = await makeZip(files);
    const a = document.createElement("a");
    a.href = URL.createObjectURL(zip);
    a.download = (topFolder(t.items) || "Beam") + ".zip";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    btn.textContent = "Saved";
  } catch (e) {
    btn.textContent = "Couldn't zip";
  }
}
// Minimal ZIP writer (store method), enough for any unzipper.
async function makeZip(files) {
  const te = new TextEncoder();
  const crcTable = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
  const crc32 = (u8, crc = 0xffffffff) => { for (let i = 0; i < u8.length; i++) crc = crcTable[(crc ^ u8[i]) & 0xff] ^ (crc >>> 8); return crc; };
  const parts = [], central = [];
  let offset = 0;
  const u16 = (n) => [n & 255, (n >>> 8) & 255], u32 = (n) => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255];
  const d = new Date(), dosTime = ((d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)) & 0xffff, dosDate = (((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xffff;
  for (const f of files) {
    const name = te.encode(f.path.normalize("NFC"));
    let crc = 0xffffffff, size = 0;
    const chunks = [];
    for (let off = 0; off < f.blob.size; off += 8 * 1048576) {
      const u8 = new Uint8Array(await f.blob.slice(off, off + 8 * 1048576).arrayBuffer());
      crc = crc32(u8, crc); size += u8.length; chunks.push(u8);
    }
    crc = (crc ^ 0xffffffff) >>> 0;
    const head = new Uint8Array([...u32(0x04034b50), ...u16(20), ...u16(0x0800), ...u16(0), ...u16(dosTime), ...u16(dosDate), ...u32(crc), ...u32(size), ...u32(size), ...u16(name.length), ...u16(0), ...name]);
    central.push(new Uint8Array([...u32(0x02014b50), ...u16(20), ...u16(20), ...u16(0x0800), ...u16(0), ...u16(dosTime), ...u16(dosDate), ...u32(crc), ...u32(size), ...u32(size), ...u16(name.length), ...u16(0), ...u16(0), ...u16(0), ...u16(0), ...u32(0), ...u32(offset), ...name]));
    parts.push(head, ...chunks);
    offset += head.length + size;
  }
  const cdSize = central.reduce((a, c) => a + c.length, 0);
  const end = new Uint8Array([...u32(0x06054b50), ...u16(0), ...u16(0), ...u16(files.length), ...u16(files.length), ...u32(cdSize), ...u32(offset), ...u16(0)]);
  return new Blob([...parts, ...central, end], { type: "application/zip" });
}

function toast(msg) {
  // One bubble at a time: a new message replaces the one showing.
  document.querySelectorAll(".toast").forEach((x) => x.remove());
  const d = document.createElement("div");
  d.className = "toast";
  d.textContent = msg;
  document.body.appendChild(d);
  setTimeout(() => leave(d, [{ opacity: 1, transform: "none" }, { opacity: 0, transform: "translateY(-8px) scale(.96)" }], 220), 2400);
}

// ----- sheets -----
let sheetOnClose = null, sheetGen = 0;
// Settings pages keep themselves current: when something they show changes (a name, a device coming online, a
// folder starting to sync), the open page is drawn again in place, without closing it.
let livePage = null, sheetHtml = "", redrawing = false, redrawTimer = 0;
function refreshPage() {
  if (!livePage || redrawTimer) return;
  redrawTimer = setTimeout(() => {
    redrawTimer = 0;
    if (!livePage || $("#sheet").hidden) return;
    // Not while typing in a box or in the middle of a click.
    const at = document.activeElement;
    if (at && $("#sheet").contains(at) && /^(text|password|)$/.test(at.type || "x") && /INPUT|TEXTAREA/.test(at.tagName)) return;
    if ($("#sheet .card button:active, #sheet .card label:active")) return refreshPage();
    const focusId = at && $("#sheet").contains(at) ? at.id : "";
    redrawing = true;
    try { livePage(); } finally { redrawing = false; }
    if (focusId && document.activeElement !== at && $("#" + CSS.escape(focusId))) $("#" + CSS.escape(focusId)).focus({ preventScroll: true });
  }, 60);
}
let settingsAt = 0; // how far down Settings was, for coming back to it
function openSheet(html, onClose) {
  // Nothing new to show? Leave the page alone (a switch the person just flipped already looks right).
  const same = html.replace(/ checked>/g, " >");
  if (redrawing && same === sheetHtml) return;
  sheetHtml = same;
  if (!redrawing) livePage = null;
  sheetGen++;
  const card = $("#sheet .card"), titleNow = () => { const h = $("#sheetBody h2"); return h ? h.textContent : ""; };
  const was = $("#sheet").hidden ? null : titleNow(), wasAt = card.scrollTop;
  if (was === "Settings") settingsAt = wasAt;
  // Pages reached from Settings share one layout: a "‹ Settings" link at the top, the panel stays put
  // (no jumping as pages change height), and Done sits at the bottom.
  const inSet = !!S.inSettings;
  const head = inSet && !html.includes('id="pgBack"') && !html.includes("set-head")
    ? `<div class="page-head"><button class="back" id="pgBack" aria-label="Back to Settings">${CHEV}<span>Settings</span></button></div>` : "";
  $("#sheetBody").innerHTML = head + html;
  $("#sheet").classList.toggle("settings-open", inSet);
  $("#sheet .card").classList.toggle("settings", inSet);
  $("#sheet .card").classList.remove("asking");
  $("#sheet").hidden = false;
  // A new page starts at the top. The same page drawn again keeps its place, and so does going back to Settings.
  const now = titleNow();
  card.scrollTo({ top: was === null ? 0 : now === was ? wasAt : now === "Settings" ? settingsAt : 0, behavior: "instant" });
  sheetOnClose = onClose || null;
  if (head) $("#pgBack").onclick = () => { const f = sheetOnClose; sheetOnClose = null; if (f) f(); showSettings(); };
}
function closeSheet() {
  // Run the close handler first: it may still need to read what's on the sheet (e.g. Settings).
  const f = sheetOnClose, gen = sheetGen;
  sheetOnClose = null;
  if (f) f();
  if (sheetGen !== gen) return; // the handler opened another sheet
  S.inSettings = false;
  livePage = null;
  const sheet = $("#sheet");
  if (!sheet.hidden && !motionOff()) {
    const ghost = sheet.cloneNode(true);
    ghost.querySelectorAll("[id]").forEach((x) => x.removeAttribute("id"));
    ghost.classList.add("leaving");
    ghost.setAttribute("aria-hidden", "true");
    sheet.after(ghost);
    leave(ghost, [{ opacity: 1 }, { opacity: 0 }], 200);
  }
  sheet.hidden = true;
  $("#sheetBody").innerHTML = "";
}
$("#sheet").addEventListener("click", (e) => { if (e.target.id === "sheet") closeSheet(); });

// The "what do you want to send?" menu, laid out like Settings: the device's picture and name at the top
// (with a star to pin it), then three rows. pic is the circle's contents; pinId is null for "several devices".
function sendMenu(pic, name, sub, pinId) {
  const star = (on) => `<button class="send-star ${on ? "on" : ""}" id="pin" aria-label="${on ? "Unpin from the top" : "Pin to the top"}" title="${on ? "Unpin" : "Pin to the top"}">${on ? ICONS.star : ICONS.starLine}</button>`;
  openSheet(`<div class="send-top"><span class="send-pic">${pic}</span><span class="send-name"><small>Send to</small><b>${name}</b>${sub ? `<small>${sub}</small>` : ""}</span>${pinId ? star(isFav(pinId)) : ""}</div>
    <div class="group send-rows">
      <button class="nav" id="pickFiles"><i class="ico">${ICONS.file}</i><span>Files or photos</span>${CHEV}</button>
      <button class="nav" id="pickFolder"><i class="ico">${ICONS.folder}</i><span>A folder</span>${CHEV}</button>
      <button class="nav" id="pickText"><i class="ico">${ICONS.text}</i><span>Text or link</span>${CHEV}</button>
    </div>`);
  if (pinId) $("#pin").onclick = (e) => {
    toggleFav(pinId);
    const on = isFav(pinId), b = e.currentTarget;
    b.outerHTML = star(on);
    const nb = $("#pin"); nb.onclick = b.onclick; nb.animate([{ transform: "scale(1.25)" }, { transform: "scale(1)" }], { duration: 260, easing: "cubic-bezier(.3,1.6,.5,1)" });
    toast(on ? "Pinned to the top" : "Unpinned");
  };
}

// "Send to several devices": pick what to send, then tick the devices.
function chooseWhatMany() {
  sendMenu(ICONS.many, "Several devices", null, null);
  const pick = (folder) => () => {
    closeSheet();
    const inp = $(folder ? "#folderPick" : "#filePick");
    const go = (list) => { if (list.length) showRecipients(list, null); };
    if (folder) return pickFolderToSend(inp, go);
    inp.value = "";
    inp.onchange = () => { if (inp.files.length) go([...inp.files]); };
    inp.click();
  };
  $("#pickFiles").onclick = pick(false);
  $("#pickFolder").onclick = pick(true);
  $("#pickText").onclick = () => {
    openSheet(`<h2>Send text to several devices</h2><textarea id="txt" placeholder="Paste a link or type something"></textarea>
      <div class="actions"><button class="btn ghost" id="cx">Cancel</button><button class="btn primary" id="go">Next</button></div>`);
    $("#txt").focus();
    $("#cx").onclick = closeSheet;
    $("#go").onclick = () => { const v = $("#txt").value; if (v.trim()) showRecipients([], v); };
  };
}

// Choosing a folder to send. The Windows app uses Windows' own folder picker (the browser's folder picker
// pops up a big "Upload N files to this site?" box); everywhere else the page's file input does it.
const pickWait = {};
function pickFolderToSend(input, done) {
  if (nativeKind === "windows") {
    const id = Math.random().toString(36).slice(2);
    pickWait[id] = done;
    native.postMessage({ op: "pickItems", what: "folder", id });
    return;
  }
  input.value = "";
  input.onchange = () => { if (input.files.length) done([...input.files]); };
  input.click();
}
function chooseWhat(peerId) {
  const p = S.peers.find((x) => x.id === peerId);
  if (!p) { const o = (S.offline || []).find((x) => x.id === peerId); if (o) offlineDevice(o); return; }
  if (S.pending) { const v = S.pending; S.pending = null; closeSheet(); render(); return sendItems(p, v.files || [], v.text || null); }
  sendMenu(devIcon(p), esc(p.name), p.model ? esc(p.model) : null, p.id);
  const pick = (folder) => () => {
    closeSheet();
    const inp = $(folder ? "#folderPick" : "#filePick");
    const go = (list) => { const peer = S.peers.find((x) => x.id === peerId); if (peer && list.length) sendItems(peer, list, null); };
    if (folder) return pickFolderToSend(inp, go);
    inp.value = "";
    inp.onchange = () => { if (inp.files.length) go([...inp.files]); };
    inp.click();
  };
  $("#pickFiles").onclick = pick(false);
  $("#pickFolder").onclick = pick(true);
  $("#pickText").onclick = () => {
    openSheet(`<h2>Send text to ${esc(p.name)}</h2><textarea id="txt" placeholder="Paste a link or type something"></textarea>
      <div class="actions"><button class="btn ghost" id="cx">Cancel</button><button class="btn primary" id="go">Send</button></div>`);
    $("#txt").focus();
    $("#cx").onclick = closeSheet;
    $("#go").onclick = () => { const v = $("#txt").value; const peer = S.peers.find((x) => x.id === peerId); closeSheet(); if (peer && v.trim()) sendItems(peer, [], v); };
  };
}

// Which offline devices of mine to show: one per name and type (the same machine signed in again
// shows up as a new device), nothing unseen for 30 days unless pinned, and at most 8.
function rememberedDevices(online, offline) {
  const key = (p) => (p.name || "").trim().toLowerCase() + "|" + (p.kind || "");
  const taken = new Set(online.filter((p) => p.mine).map(key));
  taken.add(key({ name: S.name, kind })); // an old sign-in of this very device
  const favs = favList(), month = Date.now() - 30 * 86400000;
  const out = [];
  for (const p of offline.slice().sort((a, b) => (b.seen || 0) - (a.seen || 0))) {
    const pinned = favs.includes(p.id);
    if (!pinned && ((p.seen || 0) < month || taken.has(key(p)))) continue;
    taken.add(key(p));
    out.push(p);
  }
  return out.filter((p) => favs.includes(p.id)).concat(out.filter((p) => !favs.includes(p.id)).slice(0, 8));
}

// One of my devices that isn't connected right now.
function ago(ms) {
  if (!ms) return "a while ago";
  const m = Math.round((Date.now() - ms) / 60000);
  if (m < 2) return "just now";
  if (m < 60) return m + " minutes ago";
  const h = Math.round(m / 60);
  if (h < 24) return h + (h === 1 ? " hour ago" : " hours ago");
  const d = Math.round(h / 24);
  return d < 30 ? d + (d === 1 ? " day ago" : " days ago") : new Date(ms).toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
}
function offlineDevice(p) {
  openSheet(`<h2>${esc(p.name)} is offline</h2>
    <p>Last seen ${esc(ago(p.seen))}. When Beam is open on it again, it'll be ready to send to here.</p>
    <p class="hint">Replaced this device, or don't use it any more? Forget it to remove it from your account. Signing in on it again brings it back.</p>
    <div class="actions"><button class="btn danger" id="forget">Forget device</button><button class="btn primary" id="done">OK</button></div>`);
  $("#done").onclick = closeSheet;
  $("#forget").onclick = () => {
    wsSend({ t: "forget-device", id: p.id });
    const f = favList().filter((x) => x !== p.id); store.set("favs", f);
    closeSheet();
    toast(p.name + " removed from your account");
  };
}

const prompts = new Set();
// What kind of thing a file is, for the glyph and colour on request cards (here and in the Mac and
// Windows apps, which get the same `kind`).
const FILE_KINDS = {
  photo: { label: "Photo", d: "M4.5 6.5a2 2 0 0 1 2-2h11a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2h-11a2 2 0 0 1-2-2zM4.5 16l4.2-4.2a1.5 1.5 0 0 1 2.1 0L16 17m-2.5-2.5 1.7-1.7a1.5 1.5 0 0 1 2.1 0l2.2 2.2M15 9.25a1.25 1.25 0 1 0 0-.01" },
  video: { label: "Video", d: "M4 7.5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2zM16 10.5l4-2.5v8l-4-2.5" },
  audio: { label: "Audio", d: "M9 17.5V6l10-2v11.5M9 17.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0zM19 15.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0z" },
  doc: { label: "Document", d: "M14 3.5H7a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-10zM14 3.5v5h5M8.5 13h7M8.5 16.5h5" },
  archive: { label: "Archive", d: "M4 7.5h16v11a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2zM3 4.5h18v3H3zM10 11.5h4" },
  folder: { label: "Folder", d: "M3.5 7.5a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z" },
  text: { label: "Text", d: "M5 6.5h14M5 10.5h14M5 14.5h9M5 18.5h6" },
  link: { label: "Link", d: "M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" },
  file: { label: "File", d: "M14 3.5H7a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-10zM14 3.5v5h5" },
  many: { label: "Files", d: "M8 7.5V5.5a2 2 0 0 1 2-2h6l4 4v9a2 2 0 0 1-2 2h-2M4 10.5a2 2 0 0 1 2-2h5l4 4v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z" },
};
function fileKind(i) {
  if (i.text) return /^https?:\/\/\S+$/i.test(String(i.name || "").trim()) ? "link" : "text";
  const ty = String(i.type || ""), ext = (String(i.name || "").split(".").pop() || "").toLowerCase();
  if (/^image\//.test(ty) || /^(heic|heif|jpe?g|png|gif|webp|avif|bmp|tiff?|raw|dng|cr2|nef|arw)$/.test(ext)) return "photo";
  if (/^video\//.test(ty) || /^(mp4|mov|m4v|mkv|webm|avi|hevc|3gp)$/.test(ext)) return "video";
  if (/^audio\//.test(ty) || /^(mp3|m4a|wav|flac|aac|ogg|opus|aiff?)$/.test(ext)) return "audio";
  if (/^(zip|rar|7z|tar|gz|tgz|bz2|xz|dmg|iso|apk|exe|msi|pkg)$/.test(ext)) return "archive";
  if (/pdf|word|document|sheet|excel|presentation|powerpoint|text\//.test(ty) || /^(pdf|docx?|xlsx?|pptx?|key|pages|numbers|odt|ods|odp|rtf|txt|md|csv|epub)$/.test(ext)) return "doc";
  return "file";
}
function itemsKind(items) {
  if (topFolder(items)) return "folder";
  const kinds = new Set(items.map(fileKind));
  return kinds.size === 1 ? [...kinds][0] : "many";
}
const kindGlyph = (k) => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${(FILE_KINDS[k] || FILE_KINDS.file).d}" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

function promptIncoming(t) {
  S.inSettings = false;   // a request from another device isn't a Settings page
  prompts.add(t.tid);
  const what = describeItems(t.items), kind = itemsKind(t.items);
  notify(t.tid, t.peer.name + " wants to send you " + what, (t.total ? fmtSize(t.total) + " · " : "") + "Device " + shortId(t.peer.id), true,
    { from: t.peer.name, device: formOf(t.peer.id) || t.peer.kind || "", what, kind, size: t.total ? fmtSize(t.total) : "", count: t.items.length, mine: !!t.peer.paired });
  if (!$("#sheet").hidden) return; // the transfer card has Accept/Decline too
  const one = t.items.length === 1 ? t.items[0] : null;
  const shown = t.items.slice(0, 4);
  const rows = one ? "" : `<div class="ask-list">${shown.map((i) => { const k = fileKind(i); return `<div class="ask-row k-${k}"><i>${kindGlyph(k)}</i><span>${esc(i.path ? i.path + "/" + i.name : i.text ? (FILE_KINDS[k].label) : i.name)}</span><small>${i.text ? "" : fmtSize(i.size)}</small></div>`; }).join("")}
      ${t.items.length > shown.length ? `<div class="ask-more">and ${t.items.length - shown.length} more</div>` : ""}</div>`;
  const title = one ? (one.text ? (kind === "link" ? "A link" : "Some text") : one.name) : what.replace(/^the folder /, "").replace(/^"|"$/g, "");
  const meta = [t.total ? fmtSize(t.total) : "", one ? FILE_KINDS[kind].label : kind === "folder" ? t.items.length + (t.items.length === 1 ? " file" : " files") : ""].filter(Boolean).join(" · ");
  openSheet(`<div class="ask">
    <div class="ask-from">
      <div class="ask-avatar${t.peer.paired ? " mine" : ""}"><span class="ask-wave"></span><span class="ask-wave"></span>${devIcon(t.peer)}</div>
      <h2>${esc(t.peer.name)}</h2>
      <p class="ask-sub">wants to send you</p>
    </div>
    <div class="ask-what k-${kind}">
      <i class="ask-glyph">${kindGlyph(kind)}</i>
      <span><b>${esc(title)}</b><small>${esc(meta)}</small></span>
    </div>
    ${rows}${sizeNote(t)}
    <p class="ask-trust ${t.peer.paired ? "mine" : ""}">${t.peer.paired ? `${ICONS.check}One of your devices` : `Device ${shortId(t.peer.id)} · not one of yours`}</p>
    <div class="actions ask-actions"><button class="btn ghost" id="dec">${ICONS.cross}Decline</button><button class="btn primary" id="acc">${ICONS.down}Accept</button></div>
  </div>`);
  $("#sheet").dataset.tid = t.tid;
  $("#sheet .card").classList.add("asking");
  $("#acc").onclick = () => accept(t, true);
  $("#dec").onclick = () => decline(t);
  setTimeout(() => { try { $("#acc") && $("#acc").focus({ preventScroll: true }); } catch {} }, 60);
}
// Browsers without save-to-disk keep the whole file in memory until you tap Save.
function sizeNote(t) {
  if (native) return "";
  if (canSaveToDisk) return t.total >= BIG ? `<p><small>Large transfer: you'll pick a folder and it saves straight to disk.</small></p>`
    : topFolder(t.items) && !store.get("saveDirName", null) ? `<p><small>You'll pick where to save it, and the folder is recreated there.</small></p>` : "";
  const limit = /iPhone|iPad|Android/.test(navigator.userAgent) ? 300 * 1048576 : 1500 * 1048576;
  return t.total > limit ? `<p style="color:var(--bad)"><small>This is a lot for a browser tab and may fail. The Beam app, Chrome or Edge can receive any size.</small></p>` : "";
}

function closePrompt(tid) {
  prompts.delete(tid);
  if (native) native.postMessage({ op: "unnotify", tag: tid });
  if (!$("#sheet").hidden && $("#sheet").dataset.tid === tid) { $("#sheet").dataset.tid = ""; closeSheet(); }
}

// ----- settings & pairing -----
// ---------- settings ----------
// A short main page: who you are, this device, then one row per area. Details live on their own pages.
const SI = (d) => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${d}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const SET_ICONS = {
  receive: SI("M12 4v11m0 0-4.5-4.5M12 15l4.5-4.5M5 19h14"),
  pair: SI("M9.5 14.5 14.5 9.5M8 11l-2.2 2.2a3.5 3.5 0 0 0 5 5L13 16m-2-8 2.2-2.2a3.5 3.5 0 0 1 5 5L16 13"),
  drop: SI("M3.5 7.5a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2zM12 10.5v5m0 0-2.2-2.2M12 15.5l2.2-2.2"),
  qr: SI("M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h2.5v2.5H14zM17.5 17.5H20V20h-2.5zM14 18.5h1.5M18.5 14H20"),
  phone: SI("M8 3h8a1.5 1.5 0 0 1 1.5 1.5v15A1.5 1.5 0 0 1 16 21H8a1.5 1.5 0 0 1-1.5-1.5v-15A1.5 1.5 0 0 1 8 3zM10.5 18h3"),
  history: SI("M4 12a8 8 0 1 0 2.4-5.7M4 4v4h4M12 8v4.5l3 1.8"),
  test: SI("M3 12h4l2.5-6 5 12 2.5-6h4"),
  update: SI("M20 11a8 8 0 0 0-14.3-4.9M4 4v4h4M4 13a8 8 0 0 0 14.3 4.9M20 20v-4h-4"),
  people: SI("M16 19v-1.5a3.5 3.5 0 0 0-3.5-3.5h-5A3.5 3.5 0 0 0 4 17.5V19M10 10.5a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM20 19v-1.5a3.5 3.5 0 0 0-2.5-3.3M15.5 4.6a3 3 0 0 1 0 5.8"),
  name: SI("M4 20h4L18.5 9.5a2.8 2.8 0 0 0-4-4L4 16v4zM13.5 6.5l4 4"),
  eye: SI("M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z"),
  sync: SI("M20 8a8 8 0 0 0-14.3-2.4L4 7.5M4 4v3.5h3.5M4 16a8 8 0 0 0 14.3 2.4L20 16.5M20 20v-3.5h-3.5M9 12h6"),
  pin: SI("M7 11V8a5 5 0 0 1 10 0v3M6 11h12v9H6zM12 15v2"),
  shield: SI("M12 3l7 3v5.5c0 4.3-3 7.9-7 9.5-4-1.6-7-5.2-7-9.5V6zM9 12l2.2 2.2L15.5 10"),
  out: SI("M14 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4M10 16l-4-4 4-4M6 12h10"),
};
const CHEV = '<svg class="chev" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
function navRow(id, icon, label, sub, cls = "") {
  return `<button class="nav ${cls}" id="${id}">${icon ? `<i class="ico">${SET_ICONS[icon]}</i>` : ""}<span>${label}${sub ? `<small>${sub}</small>` : ""}</span>${cls.includes("danger") ? "" : CHEV}</button>`;
}
// A page inside Settings, with a back button to the main page.
function settingsPage(title, body, onOpen) {
  openSheet(`<h2>${title}</h2>${body}
    <div class="actions sticky foot"><button class="btn ghost back-btn" id="pgBack" aria-label="Back to Settings">${CHEV}<span>Back</span></button><button class="btn primary" id="done">Done</button></div>`, saveSettings);
  $("#pgBack").onclick = () => { saveSettings(); sheetOnClose = null; showSettings(); };
  $("#done").onclick = closeSheet;
  bindSettingInputs();
  if (onOpen) onOpen();
}
// Switches and the name save as soon as they change.
function bindSettingInputs() {
  document.querySelectorAll("#sheet input.toggle, #nm").forEach((el) => el.addEventListener("change", saveSettings));
  const nm = $("#nm");
  if (nm && !nm.oninput) {
    let wait = 0;
    nm.oninput = () => { clearTimeout(wait); wait = setTimeout(() => { if (nm.isConnected) saveSettings(); }, 900); };
    nm.onkeydown = (e) => { if (e.key === "Enter") nm.blur(); };
    nm.onblur = () => refreshPage();
  }
}
function showSettings() {
  S.inSettings = true;
  const initial = S.user ? esc((S.user.name || S.user.username || "?").trim().charAt(0).toUpperCase()) : "?";
  openSheet(`<div class="set-head"><h2>Settings</h2></div>
    <button class="set-who" id="acctPage"><span class="set-avatar">${initial}</span><span>${S.user ? esc(S.user.name) : "Not signed in"}<small>${!S.user ? "" : String(S.user.name).toLowerCase() === String(S.user.username).toLowerCase() ? "Account, PIN and sign out" : "Signed in as " + esc(S.user.username)}</small></span>${CHEV}</button>

    <h3>This device</h3>
    <div class="group">
      <label class="opt field"><i class="ico">${SET_ICONS.name}</i><span>Name</span><input type="text" id="nm" maxlength="40" value="${esc(S.name)}" aria-label="Device name"></label>
      ${navRow("rxPage", "receive", "Receiving")}
      ${navRow("pairPage", "pair", "Paired devices")}
    </div>

    <h3>Other ways to send</h3>
    <div class="group">
      ${native ? navRow("syncs", "sync", "Synced folders") : ""}
      ${native ? navRow("drops", "drop", "Drop folders", "Keep a shared folder between two devices") : ""}
      ${navRow("guestqr", "qr", "Guest QR code")}
      ${navRow("iphone", "phone", "Send from iPhone")}
    </div>

    <h3>Help</h3>
    <div class="group">
      ${navRow("hist", "history", "Transfer history")}
      ${navRow("ctest", "test", "Test connection")}
      ${native ? navRow("upd", "update", "Check for updates", `<span id="appVer">${S.appVersion ? "Version " + esc(S.appVersion) : "Beam for " + (nativeKind === "windows" ? "Windows" : "Mac")}</span>`) : ""}
    </div>
    <p class="hint">Device code ${shortId(Id.id)}</p>
    <div class="actions sticky foot"><button class="btn primary" id="done">Done</button></div>`, saveSettings);
  bindSettingInputs();
  const go = (id, fn) => { const el = $("#" + id); if (el) el.onclick = () => { saveSettings(); sheetOnClose = null; fn(); }; };
  $("#done").onclick = closeSheet;
  go("acctPage", accountPage);
  go("rxPage", receivingPage);
  go("pairPage", pairedPage);
  go("drops", dropFoldersSheet);
  go("syncs", syncSheet);
  go("guestqr", guestSheet);
  go("iphone", shortcutSheet);
  go("hist", showHistory);
  go("ctest", connectionTest);
  if ($("#upd")) $("#upd").onclick = () => { native.postMessage({ op: "checkUpdates" }); toast("Checking for updates…"); };
  livePage = showSettings;
  if (native && !redrawing) { native.postMessage({ op: "getSyncs" }); native.postMessage({ op: "getDropFolders" }); native.postMessage({ op: "getVersion" }); native.postMessage({ op: "getSaveDir" }); }
}

function receivingPage() {
  const rows = [
    native ? `<div class="opt"><span>Save files to<small id="sdName">${esc(S.saveDir ? S.saveDir.name : "Downloads")}</small></span><span class="row-btns">${S.saveDir && !S.saveDir.isDefault ? '<button class="btn ghost small" id="sdReset">Use Downloads</button>' : ""}<button class="btn ghost small" id="sdPick">Choose…</button></span></div>` : "",
    canSaveToDisk ? `<div class="opt"><span>Save files to<small>${store.get("saveDirName", null) ? esc(store.get("saveDirName")) + " (any size)" : "Downloads. Big transfers ask where to save"}</small></span><button class="btn ghost small" id="sf">Choose…</button></div>` : "",
    nativeKind === "windows" ? `<label class="opt"><span>Convert iPhone photos and videos<small>HEIC to JPG and HEVC to MP4, so every app opens them</small></span><input type="checkbox" class="toggle" id="cv" ${S.convert !== false ? "checked" : ""}></label>` : "",
  ].join("");
  settingsPage("Receiving", `
    ${rows ? `<div class="group">${rows}</div>` : ""}
    <h3>From my devices</h3>
    <div class="group">
      <label class="opt"><span>Auto-accept<small>What they send arrives without asking</small></span><input type="checkbox" class="toggle" id="aa" ${S.autoAccept ? "checked" : ""}></label>
      <label class="opt"><span>Open links automatically<small>A link sent from one of your devices opens in your browser</small></span><input type="checkbox" class="toggle" id="ol" ${S.openLinks !== false ? "checked" : ""}></label>
    </div>
    <h3>Relay</h3>
    <div class="group">
      <label class="opt"><span>Ask before using the relay<small>When a device can't be reached directly, check with you before sending through Beam's relay server</small></span><input type="checkbox" class="toggle" id="ra" ${store.get("relayAsk", true) ? "checked" : ""}></label>
      <div class="opt relay-use"><span>Relay use this month<small id="relayUse">${relayUseText()}</small></span></div>
    </div>
    ${!native && "Notification" in window && Notification.permission !== "granted" ? '<h3>Alerts</h3><div class="group"><div class="opt"><span>Notifications<small>Alerts when this tab is in the background</small></span><button class="btn ghost small" id="nt">Enable</button></div></div>' : ""}`,
  () => {
    if ($("#sdPick")) $("#sdPick").onclick = () => native.postMessage({ op: "pickSaveDir" });
    if ($("#sdReset")) $("#sdReset").onclick = () => native.postMessage({ op: "resetSaveDir" });
    if (native && !redrawing) native.postMessage({ op: "getSaveDir" });
    if ($("#sf")) $("#sf").onclick = () => pickFolder().then(() => { sheetOnClose = null; receivingPage(); }).catch(() => {});
    if ($("#nt")) $("#nt").onclick = () => Notification.requestPermission().then(() => { sheetOnClose = null; receivingPage(); });
    if (!redrawing) { flushRelay(); wsSend({ t: "relay-use-get" }); }
  });
  livePage = receivingPage;
}

function pairedPage() {
  const paired = Object.entries(S.paired);
  const dup = duplicates(), n = new Set([...dup.pairs, ...dup.devices]).size;
  const mineIds = new Set(S.peers.filter((p) => p.mine).map((p) => p.id).concat((S.offlineAll || []).map((p) => p.id)));
  const status = (id) => mineIds.has(id) ? "My device, doesn't need pairing" : S.peers.some((p) => p.id === id) ? "Online now" : dup.pairs.includes(id) ? "Old copy" : "Not online now";
  settingsPage("Paired devices", `
    <p>Your own devices find each other automatically. Pair to send with someone else's device: it's the only way devices on different accounts can see each other.</p>
    ${n ? `<div class="group"><button class="nav" id="dedupe"><i class="ico">${SET_ICONS.sync}</i><span>Remove ${n} duplicate${n === 1 ? "" : "s"}<small>Old copies left by sign-in trouble or re-pairing</small></span>${CHEV}</button></div>` : ""}
    ${paired.length ? `<div class="group">${paired.map(([id, p]) => `<div class="opt"><span>${esc(p.name)}<small>${status(id)}, ${shortId(id)}</small></span><button class="btn danger small" data-unpair="${id}">Remove</button></div>`).join("")}</div>` : ""}
    <h3>Pair a device</h3>
    <div class="group">
      ${navRow("pShow", "qr", "Show a pairing code", "On this device, for someone else to enter")}
      ${navRow("pJoin", "pair", "Enter a pairing code", "From someone else's device")}
    </div>`,
  () => {
    $("#pShow").onclick = () => { S.pairing = { mode: "show" }; wsSend({ t: "pair-code" }); sheetOnClose = null; showPairShow(); };
    $("#pJoin").onclick = () => { S.pairing = { mode: "join" }; sheetOnClose = null; showPairJoin(); };
    if ($("#dedupe")) $("#dedupe").onclick = () => {
      if (!confirm(`Remove ${n} old cop${n === 1 ? "y" : "ies"}? The devices you use now stay paired and signed in.`)) return;
      for (const id of dup.pairs) delete S.paired[id];
      savePaired();
      updateServer();
      for (const id of dup.devices) wsSend({ t: "forget-device", id });
      toast("Duplicates removed");
      sheetOnClose = null;
      setTimeout(pairedPage, 400);
    };
    document.querySelectorAll("[data-unpair]").forEach((b) => (b.onclick = () => {
      delete S.paired[b.dataset.unpair];
      savePaired();
      updateServer();
      sheetOnClose = null;
      pairedPage();
    }));
  });
  livePage = pairedPage;
}

function accountPage() {
  const u = S.user;
  const initial = u ? esc((u.name || u.username || "?").trim().charAt(0).toUpperCase()) : "?";
  const tfaSub = u && u.tfa ? `On · ${u.rc || 0} recovery code${u.rc === 1 ? "" : "s"} left` : "Off";
  settingsPage("Account", `
    <div class="acct-me">
      <span class="acct-avatar">${initial}</span>
      <b>${u ? esc(u.name) : "Not signed in"}</b>
      ${u ? `<small>@${esc(u.username)}</small>` : ""}
      ${u && u.owner ? '<span class="acct-badge">Owner</span>' : u && u.admin ? '<span class="acct-badge">Admin</span>' : ""}
    </div>
    <h3>Sign-in</h3>
    <div class="group">
      ${navRow("cpin", "pin", "Change PIN", "")}
      ${navRow("tfa", "shield", "Two-step sign-in", tfaSub)}
    </div>
    ${u && u.admin ? `<h3>People</h3>
    <div class="group">${navRow("ppl", "people", u.owner ? "Invite and manage people" : "Manage people", u.owner ? "Add people, reset PINs, sign out devices" : "See who uses Beam, sign out devices")}</div>` : ""}
    <div class="group acct-out">${navRow("sout", "out", "Sign out of this device", "", "danger")}</div>`,
  () => {
    if ($("#ppl")) $("#ppl").onclick = () => { sheetOnClose = null; S.adminOpen = true; showPeople(); wsSend({ t: "admin-list" }); };
    $("#cpin").onclick = () => { sheetOnClose = null; showChangePin(); };
    $("#tfa").onclick = () => { sheetOnClose = null; showTfa(); };
    $("#sout").onclick = () => { if (confirm("Sign out of Beam on this device?")) { sheetOnClose = null; closeSheet(); wsSend({ t: "logout" }); } };
  });
  livePage = accountPage;
}

// ----- connection test -----
// Checks each way a transfer can travel: the server, a direct internet path, and the relay.
async function candidatesWith(iceServers, relayOnly) {
  const pc = new RTCPeerConnection({ iceServers, iceTransportPolicy: relayOnly ? "relay" : "all" });
  const types = new Set();
  pc.onicecandidate = (e) => { const m = e.candidate && / typ (\w+)/.exec(e.candidate.candidate); if (m) types.add(m[1]); };
  try {
    pc.createDataChannel("test");
    await pc.setLocalDescription(await pc.createOffer());
    await gathered(pc, 5000);
  } catch {}
  try { pc.close(); } catch {}
  return types;
}
async function connectionTest() {
  const row = (ok, title, detail) => `<div class="item test ${ok === null ? "wait" : ok ? "good" : "bad"}"><span>${title}<small>${detail}</small></span><b>${ok === null ? "…" : ok ? "OK" : "Problem"}</b></div>`;
  const rows = { server: row(null, "Beam server", "Checking…"), direct: row(null, "Direct connection", "Checking…"), relay: row(null, "Relay", "Checking…"), devices: row(null, "Your devices", "Checking…") };
  let summary = "Testing…";
  const draw = () => { if ($("#testRows")) { $("#testRows").innerHTML = Object.values(rows).join(""); $("#testSum").textContent = summary; } };
  openSheet(`<h2>Connection test</h2><p id="testSum">Testing…</p><div class="list" id="testRows"></div>
    <div class="actions"><button class="btn ghost" id="again">Test again</button><button class="btn primary" id="done">Done</button></div>`);
  $("#done").onclick = closeSheet;
  $("#again").onclick = connectionTest;
  draw();

  // 1. Server
  let pong = null, ms = 0;
  if (S.online) {
    const n = randId(), t0 = performance.now();
    pong = await new Promise((res) => { S.pingWait = { n, res }; wsSend({ t: "ping", n }); setTimeout(() => res(null), 6000); });
    ms = Math.round(performance.now() - t0);
    // The answer carries fresh relay details, so the test doesn't use stale ones.
    if (pong && Array.isArray(pong.ice) && pong.ice.length) { S.ice = pong.ice; S.iceAt = Date.now(); }
  }
  rows.server = pong ? row(true, "Beam server", `Connected, ${ms} ms round trip`) : row(false, "Beam server", S.online ? "Not answering" : S.user === null ? "Not signed in" : "Can't reach it. Check the internet connection");
  draw();

  // 2. Direct path (STUN only)
  const stun = S.ice.filter((x) => [].concat(x.urls).some((u) => /^stuns?:/.test(u))).map((x) => ({ urls: [].concat(x.urls).filter((u) => /^stuns?:/.test(u)) }));
  const direct = await candidatesWith(stun, false);
  const publicOk = direct.has("srflx");
  rows.direct = row(publicOk, "Direct connection", publicOk ? "Possible from this network. Whether each device can be reached is checked when you send" : direct.has("host") ? "Only to devices on this same network" : "Blocked on this network");
  draw();

  // 3. Relay (TURN only)
  const turn = S.ice.filter((x) => [].concat(x.urls).some((u) => /^turns?:/.test(u)));
  let relayOk = false;
  if (!turn.length) rows.relay = row(false, "Relay", pong && pong.relay ? "The server couldn't get relay access" + (pong.relayError ? ": " + esc(pong.relayError) : "") : "Not set up yet");
  else {
    relayOk = (await candidatesWith(turn, true)).has("relay");
    rows.relay = row(relayOk, "Relay", relayOk ? "Ready for networks that block direct transfers" : "Can't reach the relay from this network");
  }
  draw();

  // 4. Devices
  const all = S.peers.length;
  rows.devices = row(all > 0, "Your devices", all ? `${all} reachable now` : "None online right now");
  summary = !pong ? "Beam can't send anything until it reaches the server."
    : publicOk || relayOk ? "Transfers should work from this network."
    : "Transfers will only work with devices on this same network.";
  draw();
}

function saveSettings() {
  // Every field is optional: each Settings page has only some of them.
  const nm = $("#nm"), aa = $("#aa"), ol = $("#ol"), cv = $("#cv"), ra = $("#ra");
  if (ra) store.set("relayAsk", ra.checked);
  let changed = false;
  if (nm) { const name = nm.value.trim().slice(0, 40) || S.name; if (name !== S.name) { S.name = name; changed = true; store.set("name", S.name); } }
  if (aa) { S.autoAccept = aa.checked; store.set("autoAccept", S.autoAccept); }
  if (ol) { S.openLinks = ol.checked; store.set("openLinks", S.openLinks); }
  if (cv && cv.checked !== (S.convert !== false)) { S.convert = cv.checked; store.set("convert", S.convert); native.postMessage({ op: "setConvert", on: S.convert }); }
  if (changed) updateServer();
  render();
}
$("#settingsBtn").onclick = showSettings;

function showPairShow() {
  const code = S.pairing && S.pairing.code;
  openSheet(`<h2>Pair a device</h2><p>On your other device, open Beam → Settings → <b>Enter a code</b>, and type:</p>
    <div class="code">${code ? code.slice(0, 3) + " " + code.slice(3) : "······"}</div><p><small>Expires in 10 minutes.</small></p>
    <div class="actions"><button class="btn ghost" id="cx">Cancel</button></div>`, () => { S.pairing = null; });
  $("#cx").onclick = closeSheet;
}
function showPairJoin() {
  const err = S.pairing && S.pairing.error;
  openSheet(`<h2>Enter pairing code</h2><p>Shown on your other device under Settings → Show a code.</p>
    <input type="text" id="pc" inputmode="numeric" autocomplete="one-time-code" maxlength="7" placeholder="123 456" style="font-size:24px;text-align:center;letter-spacing:4px">
    ${err ? `<p style="color:var(--bad)">${esc(err)}</p>` : ""}
    <div class="actions"><button class="btn ghost" id="cx">Cancel</button><button class="btn primary" id="go">Pair</button></div>`, () => { S.pairing = null; });
  $("#pc").focus();
  $("#cx").onclick = closeSheet;
  $("#go").onclick = () => { const c = $("#pc").value.replace(/\D/g, ""); if (c.length === 6) { S.pairing.error = null; wsSend({ t: "pair-join", code: c }); } };
}
function showPairWaiting() {
  const p = S.pairing;
  openSheet(`<h2>Pairing with ${esc(p.peer.name)}</h2><p>Check that ${esc(p.peer.name)} shows this same number, then accept there:</p>
    <div class="code safety">${p.safety}</div>
    <div class="actions"><button class="btn ghost" id="cx">Cancel</button></div>`, () => { S.pairing = null; });
  $("#cx").onclick = closeSheet;
}
function showPairConfirm() {
  const p = S.pairing;
  openSheet(`<h2>Pair with ${esc(p.peer.name)}?</h2><p>Make sure ${esc(p.peer.name)} shows this same number:</p>
    <div class="code safety">${p.safety}</div>
    <div class="actions"><button class="btn ghost" id="no">Doesn't match</button><button class="btn primary" id="yes">Pair</button></div>`, () => { S.pairing = null; });
  $("#no").onclick = () => { wsSend({ t: "signal", to: p.peer.id, data: { k: "pair-no" } }); closeSheet(); };
  $("#yes").onclick = () => {
    addPaired(p.peer.id, { pub: p.peer.pub, name: p.peer.name, kind: p.peer.kind });
    savePaired();
    wsSend({ t: "signal", to: p.peer.id, data: { k: "pair-ok", pub: Id.pub, name: S.name, kind } });
    updateServer();
    pairDone(true);
  };
}
function pairDone(ok, why) {
  const name = S.pairing && S.pairing.peer ? S.pairing.peer.name : "device";
  S.pairing = null;
  sheetOnClose = null;
  closeSheet();
  toast(ok ? "Paired with " + name : why || "Pairing failed");
}

// ---------- accounts ----------
// Devices signed in to the same account link up automatically (their keys get pinned like a pairing).
function autoPairMine() {
  let changed = false;
  for (const p of S.peers) {
    if (!p.mine || !p.pub) continue;
    if (S.paired[p.id]) continue; // never overwrite a key we already trust
    addPaired(p.id, { pub: p.pub, name: p.name, kind: p.kind });
    changed = true;
  }
  if (changed) { savePaired(); updateServer(); }
}

// Signing in is a full screen of its own: nothing else in Beam works until it's done.
const AUTH = {
  signin: {
    title: "Sign in", lede: "Use your Beam username and PIN. This device stays signed in.", cta: "Sign in", busy: "Signing in…",
    switchTo: "invite", switchLead: "New here?", switchLabel: "Use an invite code",
  },
  invite: {
    title: "Join with an invite", lede: "Enter the username and code from your invite, then choose a PIN you'll remember.", cta: "Join Beam", busy: "Joining…",
    switchTo: "signin", switchLead: "Already have a PIN?", switchLabel: "Sign in",
  },
  setup: {
    title: "Set up Beam", lede: "You're the first one here. Create the admin account, then invite everyone else from Settings.", cta: "Create admin account", busy: "Creating…",
  },
  code: {
    title: "Two-step sign-in", lede: "Enter the 6-digit code from your authenticator app.", cta: "Sign in", busy: "Checking…",
    switchTo: "signin", switchLead: "Not you?", switchLabel: "Start over",
  },
};
function showSignIn(mode) {
  const A = AUTH[mode] || AUTH.signin;
  S.signInMode = mode;
  S.authOpen = true;
  if (!$("#sheet").hidden) { sheetOnClose = null; closeSheet(); }
  const text = (id, label, attrs = "", hint = "") => `<label class="field"><span class="label">${label}</span><input type="text" id="${id}" ${attrs}>${hint ? `<span class="hint">${hint}</span>` : ""}</label>`;
  const pin = (id, label, ac, hint = "") => `<label class="field"><span class="label">${label}</span><span class="pin-wrap"><input type="password" id="${id}" inputmode="numeric" pattern="[0-9]*" maxlength="12" autocomplete="${ac}"><button type="button" class="reveal" data-for="${id}">Show</button></span>${hint ? `<span class="hint">${hint}</span>` : ""}</label>`;
  const user = 'autocapitalize="none" autocorrect="off" spellcheck="false" autocomplete="username"';
  const fields = mode === "setup"
    ? text("su_code", "Setup code", 'autocomplete="off" autocapitalize="characters" spellcheck="false"', "The one-time code you got when Beam was put on its server.") +
      text("su_name", "Your name", 'autocomplete="name"') + text("su_user", "Username", user, "Short and lowercase, like will.") +
      pin("su_pin", "Choose a PIN", "new-password", "6 to 12 digits.") + pin("su_pin2", "Confirm PIN", "new-password")
    : mode === "invite"
    ? text("in_user", "Username", user) + text("in_code", "Invite code", 'autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="ABCD-EFGH-JKLM-NPQR"', "It works once, for 24 hours.") +
      pin("in_pin", "Choose a PIN", "new-password", "6 to 12 digits.") + pin("in_pin2", "Confirm PIN", "new-password")
    : mode === "code"
    ? text("li_otp", "Code", 'inputmode="numeric" autocomplete="one-time-code" autocapitalize="characters" spellcheck="false" maxlength="12" placeholder="123456"', "Lost your phone? Enter one of your recovery codes instead.")
    : text("li_user", "Username", user) + pin("li_pin", "PIN", "current-password");
  $("#authBody").innerHTML = `<img class="auth-mark" src="/icon.svg" alt="" width="52" height="52">
    <h1>${A.title}</h1><p class="lede">${A.lede}</p>
    <form id="authForm" novalidate>${fields}
      <div class="alert" id="authErr" role="alert" hidden></div>
      <button class="btn primary" id="go" type="submit">${A.cta}</button>
    </form>
    ${A.switchTo ? `<p class="switch">${A.switchLead} <button type="button" id="${A.switchTo === "invite" ? "inv" : "back"}">${A.switchLabel}</button></p>` : ""}
    <p class="foot">${mode === "setup" ? "The setup code stops working once the admin account exists." : mode === "code" ? "No phone and no recovery codes? The owner of this Beam can reset your PIN." : "Beam is invite-only. Ask the person who runs your Beam for an invite."}</p>`;
  $("#auth").hidden = false;
  const v = (id) => ($("#" + id) ? $("#" + id).value.trim() : "");
  const p = mode === "setup" ? "su" : mode === "invite" ? "in" : "li";
  if (mode === "invite" && S.joinPrefill) { $("#in_user").value = S.joinPrefill.user; $("#in_code").value = S.joinPrefill.code; }
  $("#authForm").onsubmit = (e) => {
    e.preventDefault();
    if (mode === "code") {
      const c = v("li_otp");
      if (!/^\d{6}$/.test(c.replace(/\s/g, "")) && c.replace(/[^A-Za-z0-9]/g, "").length !== 8) return authError("Enter the 6-digit code, or a recovery code like ABCD-EFGH.");
      if (!S.pendingLogin) return showSignIn("signin");
      if (!ws || ws.readyState !== 1) return authError("Can't reach Beam. Check your connection and try again.");
      authBusy(true);
      return wsSend({ t: "login", user: S.pendingLogin.user, pin: S.pendingLogin.pin, otp: c });
    }
    const pinOk = /^\d{6,12}$/.test(v(p + "_pin"));
    const problem =
      mode === "setup" && !v("su_code") ? "Enter the setup code." :
      mode === "setup" && !v("su_name") ? "Enter your name." :
      !v(p + "_user") ? "Enter your username." :
      mode === "invite" && !v("in_code") ? "Enter your invite code." :
      !v(p + "_pin") ? "Enter your PIN." :
      mode !== "signin" && !pinOk ? "PINs are 6 to 12 digits." :
      mode !== "signin" && v(p + "_pin") !== v(p + "_pin2") ? "The two PINs don't match." :
      !ws || ws.readyState !== 1 ? "Can't reach Beam. Check your connection and try again." : "";
    if (problem) return authError(problem);
    authBusy(true);
    if (mode === "setup") wsSend({ t: "setup", code: v("su_code"), name: v("su_name"), user: v("su_user"), pin: v("su_pin") });
    else if (mode === "invite") wsSend({ t: "login", user: v("in_user"), invite: v("in_code"), pin: v("in_pin") });
    else { S.pendingLogin = { user: v("li_user"), pin: v("li_pin") }; wsSend({ t: "login", user: v("li_user"), pin: v("li_pin") }); }
  };
  document.querySelectorAll("#authBody .reveal").forEach((b) => (b.onclick = () => {
    const i = $("#" + b.dataset.for), show = i.type === "password";
    i.type = show ? "text" : "password";
    b.textContent = show ? "Hide" : "Show";
  }));
  if ($("#inv")) $("#inv").onclick = () => showSignIn("invite");
  if ($("#back")) $("#back").onclick = () => { S.pendingLogin = null; showSignIn("signin"); };
  const first = $("#authBody input");
  if (first) first.focus();
}
let authTimer = 0;
function authBusy(on) {
  const go = $("#go"), A = AUTH[S.signInMode] || AUTH.signin;
  clearTimeout(authTimer);
  if (!go || !S.authOpen) return;
  go.disabled = on;
  go.textContent = on ? A.busy : A.cta;
  if (on) {
    $("#authErr").hidden = true;
    authTimer = setTimeout(() => authError("Can't reach Beam. Check your connection and try again."), 9000);
  }
}
function authError(msg) {
  if (!S.authOpen) return;
  authBusy(false);
  const box = $("#authErr");
  box.textContent = msg;
  box.hidden = false;
  if (S.signInMode === "signin" && $("#li_user") && $("#li_user").value) { $("#li_pin").focus(); $("#li_pin").select(); }
  if (S.signInMode === "code" && $("#li_otp")) { $("#li_otp").focus(); $("#li_otp").select(); }
}
function hideSignIn() {
  clearTimeout(authTimer);
  S.authOpen = false;
  S.pendingLogin = null; // the PIN is only held in memory between the PIN and code steps
  S.joinPrefill = null;
  $("#auth").hidden = true;
  $("#authBody").innerHTML = "";
}

function showChangePin() {
  const pinAttrs = 'inputmode="numeric" autocomplete="off" maxlength="12"';
  openSheet(`<h2>Change PIN</h2>
    <input type="password" id="op" placeholder="Current PIN" ${pinAttrs} style="margin-top:10px">
    <input type="password" id="np" placeholder="New PIN (6–12 digits)" ${pinAttrs} style="margin-top:10px">
    <input type="password" id="np2" placeholder="New PIN again" ${pinAttrs} style="margin-top:10px">
    <div class="actions"><button class="btn ghost" id="cx">Cancel</button><button class="btn primary" id="go">Change</button></div>`);
  $("#cx").onclick = closeSheet;
  $("#go").onclick = () => {
    if ($("#np").value !== $("#np2").value) return toast("The new PINs don't match.");
    wsSend({ t: "pin-change", old: $("#op").value, pin: $("#np").value });
  };
}

function showPeople() {
  const users = S.adminList || [];
  // Only the owner (who set Beam up) can add people, reset PINs, remove people or make admins; the
  // server enforces this too. Other admins can see everyone and sign out devices (not the owner's).
  const isOwner = !!(S.user && S.user.owner);
  const ownerRow = users.find((u) => u.owner);
  const rows = users.map((u) => {
    const left = u.invite && u.invite.exp ? Math.max(1, Math.round((u.invite.exp - Date.now()) / 3600000)) : 0;
    const status = u.status === "invited" ? (u.invite ? `Invited · invite works for ${left} more hour${left === 1 ? "" : "s"}` : "Invite expired or used up. Make a new one") : `${u.devices.length} device${u.devices.length === 1 ? "" : "s"}${u.tfa ? " · two-step on" : ""}${u.locked ? " · locked (too many wrong PINs)" : ""}${u.invite ? ` · PIN reset pending (${left}h)` : ""}`;
    const canSignOut = isOwner || !u.owner;
    const devs = u.devices.map((d) => `<div class="item" style="padding-left:14px"><span>${esc(d.name)} <span class="sub">${d.online ? "online" : "offline"}</span></span>${canSignOut ? `<button class="btn ghost small" data-rmdev="${esc(d.id)}">Sign out</button>` : ""}</div>`).join("");
    const self = S.user && u.username === S.user.username;
    const btns = isOwner ? `<span class="row" style="gap:6px;display:flex"><button class="btn ghost small" data-reset="${esc(u.username)}" data-active="${u.status === "invited" ? "" : "1"}" data-tfa="${u.tfa ? "1" : ""}">${u.status === "invited" ? "New invite" : "Reset PIN"}</button>${self || u.owner ? "" : `<button class="btn danger small" data-rm="${esc(u.username)}">Remove</button>`}</span>` : "";
    return `<div class="item" style="flex-wrap:wrap"><span style="min-width:0">${esc(u.name)} <span class="sub">${esc(u.username)}${u.owner ? " · owner" : u.admin ? " · admin" : ""}</span><br><span class="sub">${status}</span></span>
      ${btns}</div>${devs}`;
  }).join("");
  openSheet(`<h2>People</h2><p>Only people ${isOwner ? "you add" : "the owner" + (ownerRow ? " (" + esc(ownerRow.name) + ")" : "") + " adds"} here can use Beam.</p>
    <div class="list">${rows || '<div class="item"><span class="sub">Loading…</span></div>'}</div>
    ${isOwner ? `<h3>Add someone</h3>
    <input type="text" id="np_name" placeholder="Their name">
    <input type="text" id="np_user" placeholder="Username (e.g. sarah)" autocapitalize="none" style="margin-top:8px">` : `<p class="hint">Only the owner can add people, reset PINs or remove people.</p>`}
    <div class="actions"><button class="btn ghost" id="cx">Done</button>${isOwner ? '<button class="btn primary" id="add">Add</button>' : ""}</div>`, () => { S.adminOpen = false; });
  $("#cx").onclick = closeSheet;
  if ($("#add")) $("#add").onclick = () => wsSend({ t: "admin-add", name: $("#np_name").value.trim(), user: $("#np_user").value.trim() });
  document.querySelectorAll("[data-reset]").forEach((b) => (b.onclick = () => {
    if (b.dataset.active && !confirm(`Reset ${b.dataset.reset}'s PIN? You'll get a one-time code for them to choose a new PIN.${b.dataset.tfa ? " Their two-step sign-in will be turned off too." : ""} Devices they're already signed in on stay signed in.`)) return;
    wsSend({ t: "admin-reset", user: b.dataset.reset });
  }));
  document.querySelectorAll("[data-rm]").forEach((b) => (b.onclick = () => { if (confirm(`Remove ${b.dataset.rm}? Their devices are signed out right away.`)) wsSend({ t: "admin-remove", user: b.dataset.rm }); }));
  document.querySelectorAll("[data-rmdev]").forEach((b) => (b.onclick = () => wsSend({ t: "admin-remove-device", id: b.dataset.rmdev })));
}

// The code rides in the part of the link after "#", which browsers never send to any server, so it
// doesn't end up in server or proxy logs. The app removes it from the address bar as soon as it opens.
const inviteLink = (user, code) => `${SERVER}/#join=${encodeURIComponent(user)}~${encodeURIComponent(code)}`;
function showInvite(m) {
  S.inviteOpen = true;
  const link = inviteLink(m.user, m.code);
  const what = m.reset ? "reset your Beam PIN" : "join Beam";
  const msg = `${m.reset ? "Here's how to set a new Beam PIN." : "You're invited to Beam!"}\nOpen this link to ${what} (it works once, for 24 hours):\n${link}\n\nOr in the Beam app, choose "Use an invite code" and enter:\nUsername: ${m.user}\nCode: ${m.code}\nThen choose your own PIN.`;
  sheetOnClose = null;
  openSheet(`<h2>${m.reset ? "New PIN code for " : "Invite "}${esc(m.name)}</h2>
    <p>Send ${esc(m.name)} this link privately, in a text or direct message to them, not a group chat. They'll choose their own PIN.</p>
    <div class="list"><div class="item"><span>Username</span><b>${esc(m.user)}</b></div></div>
    <div class="code" style="font-size:20px;letter-spacing:.08em">${esc(m.code)}</div>
    <p><small>Works once, for 24 hours, and stops after 5 wrong tries. This is the only time it's shown: if it gets lost, make a new one. You'll get an alert when it's used.${m.hadTfa ? " Their two-step sign-in is now off; they can turn it back on in Settings." : ""}</small></p>
    <div class="actions"><button class="btn ghost" id="cpl">Copy link</button><button class="btn ghost" id="cp">Copy message</button><button class="btn primary" id="ok">Done</button></div>`, () => { S.inviteOpen = false; if (S.adminOpen) { showPeople(); wsSend({ t: "admin-list" }); } });
  $("#cp").onclick = () => navigator.clipboard.writeText(msg).then(() => toast("Copied"));
  $("#cpl").onclick = () => navigator.clipboard.writeText(link).then(() => toast("Link copied"));
  $("#ok").onclick = closeSheet;
}

// ----- two-step sign-in (authenticator app) -----
async function loadQr() {
  if (!window.qrcode) await new Promise((res, rej) => { const sc = document.createElement("script"); sc.src = "/qrcode.js"; sc.onload = res; sc.onerror = rej; document.head.appendChild(sc); }).catch(() => {});
  return !!window.qrcode;
}
// If the server doesn't answer a two-step request (an older server that doesn't know it), say so after a few
// seconds instead of leaving the button doing nothing.
function tfaWait() {
  clearTimeout(S.tfaTimer);
  S.tfaTimer = setTimeout(() => {
    if (!S.tfaOpen) return;
    const e = $("#tfaErr"), b = $("#tfaGo");
    const msg = "Beam's server didn't answer. It's probably still on an older version without two-step sign-in. On GitHub, check that the latest \u201cDeploy server\u201d run finished with a green tick, then try again.";
    if (e) { e.textContent = msg; e.hidden = false; } else toast("Beam's server didn't answer. It may need updating");
    if (b) b.disabled = false;
  }, 8000);
}
function showTfa(step) {
  clearTimeout(S.tfaTimer);
  S.tfaOpen = true;
  S.tfaStep = step || null;
  const on = !!(S.user && S.user.tfa);
  const err = `<div class="alert tfa-err" id="tfaErr" role="alert" hidden></div>`;
  const codeIn = (ph) => `<input type="text" id="tfaCode" inputmode="numeric" autocomplete="one-time-code" maxlength="12" placeholder="${ph}" style="margin-top:10px">`;
  const close = () => { S.tfaOpen = false; S.tfaStep = null; };
  sheetOnClose = null;
  if (step && step.codes) {
    const list = step.codes.map((c) => `<code>${esc(c)}</code>`).join("");
    openSheet(`<h2>${step.renewed ? "New recovery codes" : "Two-step sign-in is on"}</h2>
      <p>Save these recovery codes somewhere safe, like a password manager. If you lose your phone, each one signs you in once instead of an app code.${step.renewed ? " Your old recovery codes no longer work." : ""}</p>
      <div class="rc-grid">${list}</div>
      <p class="hint">Devices you're already signed in on stay signed in. From now on, a new device needs your PIN and a code.</p>
      <div class="actions"><button class="btn ghost" id="tfaCopy">Copy codes</button><button class="btn primary" id="tfaDone">I saved them</button></div>`, close);
    $("#tfaCopy").onclick = () => navigator.clipboard.writeText("Beam recovery codes (" + (S.user ? S.user.username : "") + "):\n" + step.codes.join("\n")).then(() => toast("Copied"));
    $("#tfaDone").onclick = () => showTfa();
    return;
  }
  if (step && step.setup) {
    const secret = step.setup.secret.match(/.{1,4}/g).join(" ");
    openSheet(`<h2>Set up your authenticator</h2>
      <p>Scan this with an authenticator app (Google Authenticator, Microsoft Authenticator, 1Password, Authy and others work).</p>
      <div class="qr" id="tfaQr"></div>
      <p class="hint">Can't scan? On this phone, <a href="${esc(step.setup.uri)}">open it in your authenticator app</a>, or type this key in:</p>
      <div class="code tfa-key">${esc(secret)}</div>
      <p>Then enter the 6-digit code the app shows.</p>
      ${codeIn("123456")}${err}
      <div class="actions"><button class="btn ghost" id="tfaCx">Cancel</button><button class="btn primary" id="tfaGo">Turn on</button></div>`, close);
    loadQr().then((ok) => { if (!ok || !$("#tfaQr")) return; const q = qrcode(0, "M"); q.addData(step.setup.uri); q.make(); $("#tfaQr").innerHTML = q.createSvgTag({ cellSize: 6, margin: 3, scalable: true }); });
    $("#tfaCx").onclick = () => showTfa();
    $("#tfaGo").onclick = () => { $("#tfaGo").disabled = true; $("#tfaErr").hidden = true; wsSend({ t: "2fa-enable", code: $("#tfaCode").value.trim() }); tfaWait(); };
    $("#tfaCode").focus();
    return;
  }
  if (!on) {
    openSheet(`<h2>Two-step sign-in</h2>
      <p>Signing in on a new device will need your PIN <b>and</b> a 6-digit code from an authenticator app on your phone. Someone who learns your PIN still can't get in.</p>
      <p class="hint">Devices you're already signed in on aren't affected.</p>
      <div class="alert tfa-err" id="tfaErr" role="alert" hidden></div>
      <div class="actions"><button class="btn ghost" id="tfaCx">Not now</button><button class="btn primary" id="tfaGo">Set up</button></div>`, close);
    $("#tfaCx").onclick = closeSheet;
    $("#tfaGo").onclick = () => {
      if (!ws || ws.readyState !== 1) { $("#tfaErr").textContent = "Beam isn't connected right now. Check your connection and try again."; $("#tfaErr").hidden = false; return; }
      $("#tfaGo").disabled = true; $("#tfaErr").hidden = true; wsSend({ t: "2fa-begin" }); tfaWait();
    };
    return;
  }
  const pinAttrs = 'inputmode="numeric" autocomplete="off" maxlength="12"';
  openSheet(`<h2>Two-step sign-in</h2>
    <p>On. New devices need your PIN and a code from your authenticator app. ${S.user.rc || 0} recovery code${S.user.rc === 1 ? "" : "s"} left.</p>
    <p class="hint">To make new recovery codes or turn this off, enter your PIN and a current code.</p>
    <input type="password" id="tfaPin" placeholder="PIN" ${pinAttrs}>
    ${codeIn("Code from the app, or a recovery code")}${err}
    <div class="actions"><button class="btn danger" id="tfaOff">Turn off</button><button class="btn ghost" id="tfaNew">New recovery codes</button><button class="btn primary" id="tfaCx">Done</button></div>`, close);
  const go = (t) => { $("#tfaErr").hidden = true; wsSend({ t, pin: $("#tfaPin").value, code: $("#tfaCode").value.trim() }); tfaWait(); };
  $("#tfaOff").onclick = () => { if (confirm("Turn off two-step sign-in? New devices will need only your PIN.")) go("2fa-off"); };
  $("#tfaNew").onclick = () => go("2fa-new-codes");
  $("#tfaCx").onclick = closeSheet;
}

// ---------- start ----------
(async function start() {
  if (!window.isSecureContext || !crypto.subtle || !window.RTCPeerConnection) {
    $("#empty").textContent = "This browser can't run Beam (needs HTTPS and WebRTC).";
    return;
  }
  const boot = await nativeBoot();
  if (boot && boot.kv) {
    // Web storage was cleared: put back the settings the app kept, then start over with them.
    let back = 0;
    try { for (const [k, v] of Object.entries(JSON.parse(boot.kv))) if (k.startsWith("beam.") && localStorage.getItem(k) === null && typeof v === "string") { localStorage.setItem(k, v); back++; } } catch {}
    if (back && !sessionStorage.getItem("beam.restored")) { sessionStorage.setItem("beam.restored", "1"); location.reload(); return; }
  }
  if (boot && !boot.kv) backupSettings();
  await Id.load(boot);
  // Drop files anywhere on the main screen to choose who gets them.
  const stage = document.querySelector(".stage");
  stage.ondragover = (e) => { if (!e.target.closest(".peer")) { e.preventDefault(); stage.classList.add("drop"); } };
  stage.ondragleave = () => stage.classList.remove("drop");
  stage.ondrop = (e) => {
    stage.classList.remove("drop");
    if (e.target.closest(".peer") || !S.user) return;
    e.preventDefault();
    const text = !(e.dataTransfer.files || []).length && (e.dataTransfer.getData("text/uri-list") || e.dataTransfer.getData("text/plain"));
    const entries = [...(e.dataTransfer.items || [])].map((i) => (i.kind === "file" && i.webkitGetAsEntry ? i.webkitGetAsEntry() : null));
    const plain = [...(e.dataTransfer.files || [])];
    (async () => {
      const files = entries.some(Boolean) ? await filesFromEntries(entries.filter(Boolean)) : plain;
      if (files.length || text) showRecipients(files, text || null);
    })();
  };
  // Opened from an invite link (#join=username~CODE): fill in the invite form, then drop the code from the address bar.
  const jm = /^#join=([^~&]{2,64})~([A-Za-z0-9-]{8,40})$/.exec(location.hash);
  if (jm) {
    try { S.joinPrefill = { user: decodeURIComponent(jm[1]).slice(0, 32), code: decodeURIComponent(jm[2]) }; S.signInMode = "invite"; } catch {}
    history.replaceState(null, "", location.pathname + location.search);
  }
  const q = new URLSearchParams(location.search);
  const shared = [q.get("title"), q.get("text"), q.get("url")].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join("\n");
  if (shared) { S.pending = { files: [], text: shared }; history.replaceState(null, "", location.pathname + (nativeKind ? "?app=" + nativeKind : "")); }
  if ("serviceWorker" in navigator && !native) navigator.serviceWorker.register("/sw.js").catch(() => {});
  // Opened on an iPhone from the Shortcut setup QR code: just the instructions, no sign-in.
  const sc = q.get("sc");
  if (sc && /^[A-Za-z0-9_-]{20,64}$/.test(sc)) { document.documentElement.classList.add("guest-mode"); render(); return shortcutSetup(sc); }
  render();
  connect();
})();
