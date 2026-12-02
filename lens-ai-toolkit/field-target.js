// field-target.js — "type into a field". You pick a text box on a page; the next text the extension
// copies for you (select an area, hover button...) is also typed into that box.
//
//   * pick it by: keyboard shortcut (while the cursor is already in the box, or then click it),
//     right-click on the box -> "Type copied text into this field", or the popup / side-panel button
//   * the box gets a blue dashed outline while it is "armed"; a green flash shows that text landed
//   * password boxes are refused
// Runs in every frame (boxes inside iframes work). The element is only kept in this page's memory;
// the service worker just remembers which tab / frame it is in.

(function () {
  if (window.__tkFieldTarget) return;
  window.__tkFieldTarget = true;

  // Not inside the AI Mode tab / Gemini the extension itself opens, nor in a side-panel frame.
  const h = location.hostname;
  if (h === "gemini.google.com") return;
  if (h === "www.google.com" && (/^\/(ai|aimode)\/?$/.test(location.pathname) || location.search.includes("udm=50"))) return;

  const IS_TOP = window === window.top;
  const TEXT_TYPES = new Set(["", "text", "search", "url", "tel", "email"]);
  const log = (msg, data) => {
    if (typeof tkLog === "function") tkLog("field-target", msg, data);
  };
  const send = (msg) => {
    try {
      return Promise.resolve(chrome.runtime.sendMessage(msg)).catch(() => null);
    } catch (e) {
      return Promise.resolve(null); // extension reloaded: this old copy of the script is orphaned
    }
  };
  const newId = () => (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random());

  // ---------- which element counts as a text box ----------

  function elementOf(node) {
    return node && node.nodeType === 1 ? node : node && node.parentElement;
  }

  function isPassword(node) {
    const el = elementOf(node);
    return !!(el && el.tagName === "INPUT" && (el.type || "").toLowerCase() === "password");
  }

  // The text box that `node` is (or is inside of), or null.
  function editableOf(node) {
    let el = elementOf(node);
    while (el) {
      if (el.tagName === "TEXTAREA") return el.disabled || el.readOnly ? null : el;
      if (el.tagName === "INPUT") {
        const t = (el.type || "text").toLowerCase();
        return TEXT_TYPES.has(t) && !el.disabled && !el.readOnly ? el : null;
      }
      if (el.isContentEditable) {
        let host = el;
        while (host.parentElement && host.parentElement.isContentEditable) host = host.parentElement; // the editing host
        return host;
      }
      el = el.parentElement;
    }
    return null;
  }

  function deepActive() {
    let a = document.activeElement;
    while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
    return a;
  }

  function labelOf(el) {
    const raw =
      el.getAttribute("aria-label") ||
      el.getAttribute("placeholder") ||
      el.getAttribute("name") ||
      el.id ||
      el.getAttribute("title") ||
      (el.tagName === "TEXTAREA" ? "text area" : el.isContentEditable ? "editable area" : "text box");
    return String(raw).replace(/\s+/g, " ").trim().slice(0, 40);
  }

  // A selector to find the box again if the page re-draws it.
  function cssPath(el) {
    try {
      if (el.id && document.querySelectorAll("#" + CSS.escape(el.id)).length === 1) return "#" + CSS.escape(el.id);
      const parts = [];
      let n = el;
      while (n && n.nodeType === 1 && n !== document.documentElement && parts.length < 6) {
        let part = n.tagName.toLowerCase();
        const sameTag = n.parentElement ? Array.from(n.parentElement.children).filter((c) => c.tagName === n.tagName) : [];
        if (sameTag.length > 1) part += ":nth-of-type(" + (sameTag.indexOf(n) + 1) + ")";
        parts.unshift(part);
        n = n.parentElement;
      }
      return parts.join(" > ");
    } catch (e) {
      return "";
    }
  }

  // ---------- outlines (put back exactly as they were) ----------

  const saved = new Map(); // element -> its old inline outline

  function outline(el, css) {
    if (!saved.has(el)) {
      saved.set(el, {
        o: el.style.getPropertyValue("outline"),
        op: el.style.getPropertyPriority("outline"),
        f: el.style.getPropertyValue("outline-offset"),
        fp: el.style.getPropertyPriority("outline-offset")
      });
    }
    el.style.setProperty("outline", css, "important");
    el.style.setProperty("outline-offset", "2px", "important");
  }

  function unoutline(el) {
    const s = saved.get(el);
    if (!s) return;
    saved.delete(el);
    if (s.o) el.style.setProperty("outline", s.o, s.op);
    else el.style.removeProperty("outline");
    if (s.f) el.style.setProperty("outline-offset", s.f, s.fp);
    else el.style.removeProperty("outline-offset");
  }

  // ---------- the armed box ----------

  let armed = null; // { id, el, selector }
  let uiHidden = false;

  function showArmed() {
    if (armed && !uiHidden && armed.el.isConnected) outline(armed.el, "2px dashed #1a73e8");
  }

  function disarmLocal() {
    if (armed) unoutline(armed.el);
    armed = null;
  }

  function arm(el, via) {
    disarmLocal();
    armed = { id: newId(), el, selector: cssPath(el) };
    showArmed();
    stopPicking();
    log("field armed", { via, tag: el.tagName, type: el.type || "", frame: IS_TOP ? "top" : "iframe" });
    send({ action: "targetSet", id: armed.id, label: labelOf(el), host: location.hostname, via });
  }

  function currentBox(id) {
    if (!armed || (id && armed.id !== id)) return null;
    if (!armed.el.isConnected && armed.selector) {
      try {
        const again = document.querySelector(armed.selector);
        if (again && editableOf(again) === again) {
          armed.el = again;
          showArmed();
        }
      } catch (e) {}
    }
    return armed.el.isConnected ? armed.el : null;
  }

  // ---------- typing ----------

  const norm = (s) => String(s || "").replace(/\s+/g, " ").trim();

  function nativeSet(el, value) {
    const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
    setter.call(el, value); // the prototype's setter, so React & co. still notice the change
  }

  function fire(el, text) {
    try {
      el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: text }));
    } catch (e) {
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function typeIntoField(el, text, mode) {
    if (el.tagName === "INPUT") text = text.replace(/\s*[\r\n]+\s*/g, " ").trim(); // a one-line box can't hold line breaks
    el.focus();
    if (mode === "replace") el.select();
    let done = false;
    try {
      done = document.execCommand("insertText", false, text); // acts like real typing: undo works, sites notice
    } catch (e) {}
    const present = () => (mode === "replace" ? norm(el.value) === norm(text) : norm(el.value).includes(norm(text)));
    if (!done || !present()) {
      const v = el.value;
      let start = mode === "replace" ? 0 : el.selectionStart;
      let end = mode === "replace" ? v.length : el.selectionEnd;
      if (start == null || end == null) {
        start = mode === "replace" ? 0 : v.length;
        end = v.length;
      }
      nativeSet(el, v.slice(0, start) + text + v.slice(end));
      try {
        el.setSelectionRange(start + text.length, start + text.length);
      } catch (e) {} // some types (email) have no selection
      fire(el, text);
    }
    return present();
  }

  function typeIntoEditable(el, text, mode) {
    el.focus();
    const sel = window.getSelection();
    let range = document.createRange();
    if (mode === "replace") {
      range.selectNodeContents(el);
    } else if (sel.rangeCount && el.contains(sel.anchorNode)) {
      range = sel.getRangeAt(0);
    } else {
      range.selectNodeContents(el);
      range.collapse(false);
    }
    sel.removeAllRanges();
    sel.addRange(range);
    let done = false;
    try {
      done = document.execCommand("insertText", false, text);
    } catch (e) {}
    const probe = norm(text).slice(0, 40);
    const present = () => norm(el.innerText || el.textContent).includes(probe);
    if (!done || !present()) {
      range.deleteContents();
      const frag = document.createDocumentFragment();
      text.split(/\r?\n/).forEach((line, i) => {
        if (i) frag.appendChild(document.createElement("br"));
        frag.appendChild(document.createTextNode(line));
      });
      range.insertNode(frag);
      range.collapse(false);
      fire(el, text);
    }
    return present();
  }

  function submitFrom(el) {
    const form = el.form || (el.closest && el.closest("form"));
    if (form && form.requestSubmit) {
      try {
        form.requestSubmit();
        return "form";
      } catch (e) {}
    }
    for (const type of ["keydown", "keypress", "keyup"]) {
      el.dispatchEvent(new KeyboardEvent(type, { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true, composed: true }));
    }
    return "enter key";
  }

  async function typeInto(msg) {
    const el = currentBox(msg.id);
    if (!el) return { ok: false, error: "that field is gone (the page changed or reloaded) — pick it again" };
    if (isPassword(el)) return { ok: false, error: "not typing into password boxes" };
    const text = String(msg.text || "");
    if (!text) return { ok: false, error: "no text" };
    let ok;
    try {
      ok = el.isContentEditable && el.tagName !== "INPUT" && el.tagName !== "TEXTAREA" ? typeIntoEditable(el, text, msg.mode) : typeIntoField(el, text, msg.mode);
    } catch (e) {
      log("typing threw", { message: e.message });
      return { ok: false, error: e.message };
    }
    log("typed", { ok, chars: text.length, mode: msg.mode, submit: !!msg.submit, tag: el.tagName });
    if (!ok) return { ok: false, error: "the page didn't accept the text (it may block typing here)" };
    let submitted = null;
    if (msg.submit) {
      await new Promise((r) => setTimeout(r, 90)); // let the page react to the new text first
      submitted = submitFrom(el);
    }
    flash(el);
    if (!msg.keep) disarmLocalLater(el);
    return { ok: true, submitted };
  }

  function flash(el) {
    if (uiHidden) return;
    outline(el, "3px solid #188038");
    setTimeout(() => {
      unoutline(el);
      if (armed && armed.el === el) showArmed();
    }, 900);
  }

  function disarmLocalLater(el) {
    setTimeout(() => {
      if (armed && armed.el === el) disarmLocal();
    }, 950);
  }

  // ---------- picking by clicking ----------

  let picking = false;
  let pickTimer = null;
  let pickEnd = null;
  let hoverEl = null;
  let lastHint = 0;

  const hint = (text, kind) => send({ action: "fieldToast", text, kind: kind || "info" });

  function onPointer(ev) {
    if (!picking) return;
    const target = ev.composedPath ? ev.composedPath()[0] : ev.target;
    if (isPassword(target)) {
      ev.preventDefault();
      ev.stopPropagation();
      if (ev.type === "click" && Date.now() - lastHint > 1500) {
        lastHint = Date.now();
        hint("Not typing into password boxes.", "error");
      }
      return;
    }
    const el = editableOf(target);
    if (el) {
      if (ev.type === "pointerdown" || ev.type === "mousedown") arm(el, "click"); // the click itself still focuses it
      return;
    }
    ev.preventDefault();
    ev.stopPropagation();
    ev.stopImmediatePropagation();
    if (ev.type === "click" && Date.now() - lastHint > 1500) {
      lastHint = Date.now();
      hint("That isn't a text box — click inside one (Esc cancels).", "info");
    }
  }

  function onOver(ev) {
    if (!picking) return;
    const el = editableOf(ev.composedPath ? ev.composedPath()[0] : ev.target);
    if (el === hoverEl) return;
    if (hoverEl && !(armed && armed.el === hoverEl)) unoutline(hoverEl);
    hoverEl = el;
    if (hoverEl) outline(hoverEl, "2px solid #1a73e8");
  }

  function onKey(ev) {
    if (picking && ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      stopPicking();
      if (IS_TOP) hint("Cancelled.", "info");
    }
  }

  const EVENTS = ["pointerdown", "mousedown", "mouseup", "click"];

  function startPicking() {
    if (picking) return;
    picking = true;
    EVENTS.forEach((t) => window.addEventListener(t, onPointer, true));
    window.addEventListener("mouseover", onOver, true);
    window.addEventListener("keydown", onKey, true);
    document.documentElement.setAttribute("data-tk-picking", "1");
    pickEnd = setTimeout(stopPicking, 30000);
  }

  function stopPicking() {
    clearTimeout(pickTimer);
    clearTimeout(pickEnd);
    pickTimer = pickEnd = null;
    if (!picking) return;
    picking = false;
    EVENTS.forEach((t) => window.removeEventListener(t, onPointer, true));
    window.removeEventListener("mouseover", onOver, true);
    window.removeEventListener("keydown", onKey, true);
    document.documentElement.removeAttribute("data-tk-picking");
    if (hoverEl && !(armed && armed.el === hoverEl)) unoutline(hoverEl);
    hoverEl = null;
  }

  // The style that turns the cursor into a crosshair while picking.
  const style = document.createElement("style");
  style.textContent = "html[data-tk-picking] * { cursor: crosshair !important; }";
  (document.head || document.documentElement).appendChild(style);

  // ---------- right-click remembers what was clicked ----------

  let lastContext = null;
  window.addEventListener(
    "contextmenu",
    (ev) => {
      lastContext = { node: ev.composedPath ? ev.composedPath()[0] : ev.target, t: Date.now() };
    },
    true
  );

  // ---------- messages from background.js ----------

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || typeof msg.action !== "string") return false;
    switch (msg.action) {
      case "pickField": {
        // 1) a box in this page already has the cursor -> use it. 2) otherwise click one.
        const a = document.hasFocus() || (msg.lenient && IS_TOP) ? deepActive() : null; // popup / side panel took the focus, so the top page may say it has none
        const el = a && editableOf(a);
        if (el) arm(el, "shortcut");
        else if (a && isPassword(a)) {
          if (IS_TOP) hint("Not typing into password boxes.", "error");
        } else {
          clearTimeout(pickTimer);
          pickTimer = setTimeout(() => {
            // a short pause: a box in another frame may have claimed the cursor in the meantime
            startPicking();
            if (IS_TOP) hint("Click the text box you want to type into · Esc cancels", "info");
          }, 140);
        }
        return false;
      }
      case "armFromContext": {
        const el = lastContext && Date.now() - lastContext.t < 20000 ? editableOf(lastContext.node) : null;
        if (el) arm(el, "menu");
        else if (lastContext && isPassword(lastContext.node)) hint("Not typing into password boxes.", "error");
        else if (lastContext) hint("Couldn't use that spot as a text box — click into the box and press the shortcut instead.", "error");
        return false;
      }
      case "pickDone":
        stopPicking();
        return false;
      case "disarm":
        if (armed && (!msg.id || armed.id === msg.id)) disarmLocal();
        return false;
      case "typeInto":
        typeInto(msg).then(sendResponse, (e) => sendResponse({ ok: false, error: e && e.message ? e.message : String(e) }));
        return true;
      case "hideUi":
        uiHidden = true;
        if (armed) unoutline(armed.el);
        return false;
      case "showUi":
        uiHidden = false;
        showArmed();
        return false;
    }
    return false;
  });
})();
