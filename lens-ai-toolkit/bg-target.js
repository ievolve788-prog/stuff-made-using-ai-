// bg-target.js — "type into a field": remembers which text box is armed (tab + frame only; the
// element itself stays in that page's memory), starts the picking, and types text into it.
// (Loaded by background.js with importScripts, after bg-flows.js.)

const TARGET_KEY = "tk:target";
const TARGET_LIFETIME_MS = 30 * 60 * 1000;

const withTimeout = (p, ms) => Promise.race([Promise.resolve(p), new Promise((_, rej) => setTimeout(() => rej(new Error("timed out")), ms))]);

async function getTarget() {
  const got = await sessionStore.get(TARGET_KEY);
  const t = got[TARGET_KEY];
  if (!t) return null;
  if (Date.now() - t.ts > TARGET_LIFETIME_MS) {
    await sessionStore.remove(TARGET_KEY);
    chrome.tabs.sendMessage(t.tabId, { action: "disarm", id: t.id }, { frameId: t.frameId }).catch(() => {});
    return null;
  }
  return t;
}

// tellPage: also remove the outline in the page.
async function clearTarget(tellPage) {
  const t = await getTarget();
  await sessionStore.remove(TARGET_KEY);
  if (t && tellPage) chrome.tabs.sendMessage(t.tabId, { action: "disarm", id: t.id }, { frameId: t.frameId }).catch(() => {});
  return !!t;
}

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const t = await getTarget();
  if (t && t.tabId === tabId) await sessionStore.remove(TARGET_KEY);
});

// The shortcut / popup / side-panel button. The page decides: the box that has the cursor is used
// at once; otherwise you click one.
async function pickField(tab, lenient) {
  const s = await getSettings();
  if (!tab || tab.id == null) return { ok: false, error: "no active tab" };
  if (!s.fAutoType) {
    flashBadge("off", "#5f6368");
    toastTab(tab.id, "“Type into a field” is switched off in the settings.", "error");
    return { ok: false, error: "switched off in the settings" };
  }
  try {
    await chrome.tabs.sendMessage(tab.id, { action: "pickField", lenient: !!lenient }); // every frame of the tab
  } catch (e) {
    log("pickField: the page can't be reached", { message: e.message });
    flashBadge("!", "#d93025");
    return { ok: false, error: "this page can't be used (browser pages, the Web Store and PDF viewers are off limits to extensions)" };
  }
  return { ok: true };
}

// A page reported the box that is now armed.
async function setTarget(msg, sender) {
  const tab = sender && sender.tab;
  if (!tab || tab.id == null || !msg.id) return { ok: false };
  const s = await getSettings();
  if (!s.fAutoType) return { ok: false };
  const old = await getTarget();
  if (old && old.id !== msg.id) chrome.tabs.sendMessage(old.tabId, { action: "disarm", id: old.id }, { frameId: old.frameId }).catch(() => {});
  await sessionStore.set({
    [TARGET_KEY]: {
      id: String(msg.id),
      tabId: tab.id,
      frameId: sender.frameId || 0,
      label: String(msg.label || "").slice(0, 40),
      host: String(msg.host || "").slice(0, 80),
      ts: Date.now()
    }
  });
  chrome.tabs.sendMessage(tab.id, { action: "pickDone" }).catch(() => {}); // other frames stop waiting for a click
  flashBadge("⌨", "#1a73e8");
  const chain = !!s.autoTypeChain && !!s.fAreaText;
  log("target set", { tabId: tab.id, frameId: sender.frameId || 0, label: msg.label, via: msg.via, chain });
  toastTab(tab.id, chain ? "Field selected ✓ — now drag over the text you want" : "Field selected ✓ — now copy some text (area, hover button…)", "ok");
  if (chain) startAreaSelection(tab, { type: "text", via: "area text (after picking a field)" });
  return { ok: true };
}

// Called with every text that was copied for you. -> null (nothing to do) | { ok, note }
async function autoTypeText(text, sourceTabId) {
  const s = await getSettings();
  if (!s.fAutoType || !text) return null;
  const t = await getTarget();
  if (!t) return null;
  let res;
  try {
    res = await withTimeout(
      chrome.tabs.sendMessage(t.tabId, { action: "typeInto", id: t.id, text, mode: s.autoTypeMode === "insert" ? "insert" : "replace", submit: !!s.autoTypeSubmit, keep: !!s.autoTypeKeep }, { frameId: t.frameId }),
      5000
    );
  } catch (e) {
    log("autotype: the page can't be reached", { message: e.message });
    res = { ok: false, gone: true, error: "the page with that field isn't there any more — pick the field again" };
  }
  if (!res) res = { ok: false, error: "the page didn't answer" };
  if (!res.ok && /gone/.test(res.error || "")) res.gone = true;
  log("autotype", { ok: !!res.ok, error: res.error, chars: text.length, submitted: res.submitted || undefined });
  if (res.gone) await sessionStore.remove(TARGET_KEY);
  if (!res.ok) return { ok: false, note: "couldn't type it into the field: " + (res.error || "unknown error") };
  if (!s.autoTypeKeep) await sessionStore.remove(TARGET_KEY); // the page disarms itself after the green flash
  if (t.tabId !== sourceTabId) {
    // the box is on another tab than the one you copied from: show it
    try {
      const tab = await chrome.tabs.get(t.tabId);
      if (!tab.active) await chrome.tabs.update(t.tabId, { active: true });
      if (tab.windowId != null) await chrome.windows.update(tab.windowId, { focused: true });
    } catch (e) {}
    toastTab(t.tabId, "Typed " + text.length + " characters ✓", "ok");
  }
  return { ok: true, note: "typed into the field ✓" + (res.submitted ? " and submitted" : "") };
}
