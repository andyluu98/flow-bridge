// Page driver: finds elements by role + accessible name inside the page, and acts with real (trusted) CDP input,
// the same way a person's mouse and keyboard would.

const HELPERS = String.raw`(() => {
  if (window.__fb && window.__fb.v === 4) return;
  const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
  const ROLE_SEL = {
    button: 'button,[role="button"],input[type="button"],input[type="submit"]',
    radio: '[role="radio"],input[type="radio"]',
    menuitem: '[role="menuitem"]',
    menuitemradio: '[role="menuitemradio"]',
    option: '[role="option"]',
    tab: '[role="tab"]',
    textbox: 'textarea,input:not([type]),input[type="text"],[role="textbox"],[contenteditable="true"]',
    link: 'a[href],[role="link"]',
    listbox: '[role="listbox"]',
    dialog: '[role="dialog"],dialog',
    slider: '[role="slider"],input[type="range"]',
    checkbox: '[role="checkbox"],input[type="checkbox"]',
  };
  // Visible text without Material icon ligatures ("upload Upload" -> "Upload").
  function textOf(el) {
    let out = "";
    const walk = (n) => {
      for (const c of n.childNodes) {
        if (c.nodeType === 3) out += c.nodeValue + " ";
        else if (c.nodeType === 1 && !/^(MAT-ICON|I|SVG|STYLE|SCRIPT)$/.test(c.tagName) && !c.classList.contains("material-icons") && !c.classList.contains("google-symbols")) walk(c);
      }
    };
    walk(el);
    return norm(out);
  }
  function accName(el) {
    const al = el.getAttribute("aria-label");
    if (al) return norm(al);
    const lb = el.getAttribute("aria-labelledby");
    if (lb) {
      const t = lb.split(/\s+/).map((id) => document.getElementById(id)).filter(Boolean).map(textOf).join(" ");
      if (norm(t)) return norm(t);
    }
    if (el.labels && el.labels.length) return norm([...el.labels].map(textOf).join(" "));
    if (el.tagName === "INPUT" && el.placeholder) return norm(el.placeholder);
    const ph = el.getAttribute("data-placeholder") || el.getAttribute("placeholder");
    const txt = textOf(el);
    if (txt) return txt;
    if (ph) return norm(ph);
    return norm(el.getAttribute("title") || el.getAttribute("alt") || "");
  }
  function visible(el) {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== "hidden" && cs.display !== "none" && Number(cs.opacity) > 0.01;
  }
  function nameOk(name, spec) {
    if (spec.name == null) return true;
    if (spec.regex) return new RegExp(spec.name, spec.flags || "i").test(name);
    if (spec.exact) return name === spec.name;
    return name.toLowerCase().includes(String(spec.name).toLowerCase());
  }
  function findAll(spec) {
    let roots = [document];
    if (spec.within) roots = [...document.querySelectorAll(spec.within)];
    const sel = spec.css || ROLE_SEL[spec.role] || "*";
    const out = [];
    for (const root of roots) {
      for (const el of root.querySelectorAll(sel)) {
        if (spec.visible !== false && !visible(el)) continue;
        if (!nameOk(accName(el), spec)) continue;
        if (spec.hasText && !norm(el.innerText).toLowerCase().includes(spec.hasText.toLowerCase())) continue;
        out.push(el);
      }
    }
    return out;
  }
  function describe(el) {
    const r = el.getBoundingClientRect();
    return {
      name: accName(el),
      x: r.left + r.width / 2,
      y: r.top + r.height / 2,
      w: r.width,
      h: r.height,
      pressed: el.getAttribute("aria-pressed"),
      checked: el.getAttribute("aria-checked") ?? (el.checked === undefined ? null : String(el.checked)),
      selected: el.getAttribute("aria-selected"),
      disabled: el.disabled === true || el.getAttribute("aria-disabled") === "true",
    };
  }
  window.__fb = {
    v: 4,
    norm,
    accName,
    visible,
    findAll,
    describe,
    first(spec, scroll) {
      const all = findAll(spec);
      const el = all[spec.nth || 0];
      if (!el) return null;
      if (scroll) el.scrollIntoView({ block: "center", inline: "nearest" });
      return describe(el);
    },
    names(spec) {
      return findAll(spec).map(accName);
    },
  };
})()`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class FlowPage {
  constructor(cdp, sessionId, targetId) {
    this.cdp = cdp;
    this.sid = sessionId;
    this.targetId = targetId;
  }

  send(method, params, timeoutMs) {
    return this.cdp.send(method, params, this.sid, timeoutMs);
  }

  async eval(expression, timeoutMs = 60_000) {
    const res = await this.send(
      "Runtime.evaluate",
      { expression: `${HELPERS};\n(${expression})`, awaitPromise: true, returnByValue: true, userGesture: true },
      timeoutMs,
    );
    if (res.exceptionDetails) {
      const d = res.exceptionDetails;
      throw new Error(`Page script failed: ${d.exception?.description || d.text}`);
    }
    return res.result.value;
  }

  url() {
    return this.eval("location.href");
  }

  // First visible element matching spec, scrolled to the centre, or null.
  query(spec, scroll = true) {
    return this.eval(`window.__fb.first(${JSON.stringify(spec)}, ${scroll})`);
  }

  async isVisible(spec) {
    return Boolean(await this.query(spec, false));
  }

  names(spec) {
    return this.eval(`window.__fb.names(${JSON.stringify(spec)})`);
  }

  count(spec) {
    return this.eval(`window.__fb.findAll(${JSON.stringify(spec)}).length`);
  }

  async waitFor(spec, timeoutMs = 10_000) {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const el = await this.query(spec, false);
      if (el) return el;
      if (Date.now() > end) return null;
      await sleep(250);
    }
  }

  async waitUntil(fn, timeoutMs = 10_000, everyMs = 300) {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const v = await fn();
      if (v) return v;
      if (Date.now() > end) return null;
      await sleep(everyMs);
    }
  }

  async mouseMove(x, y) {
    await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  }

  async clickAt(x, y, button = "left") {
    await this.mouseMove(x, y);
    await sleep(60 + Math.random() * 80);
    await this.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, clickCount: 1 });
    await sleep(40 + Math.random() * 60);
    await this.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, clickCount: 1 });
  }

  // Waits for the element, centres it, then clicks its middle. Throws with a clear message if it never shows.
  async click(spec, { timeoutMs = 10_000, label } = {}) {
    const found = await this.waitFor(spec, timeoutMs);
    if (!found) throw new Error(`Flow: could not find ${label || describeSpec(spec)} on the page.`);
    const el = await this.query(spec, true);
    await sleep(150);
    const box = (await this.query(spec, false)) || el;
    await this.clickAt(box.x, box.y);
    return box;
  }

  async tryClick(spec, timeoutMs = 1500) {
    try {
      await this.click(spec, { timeoutMs });
      return true;
    } catch {
      return false;
    }
  }

  async hover(spec) {
    const el = await this.query(spec, true);
    if (!el) return null;
    await sleep(200);
    const box = (await this.query(spec, false)) || el;
    await this.mouseMove(box.x - 5, box.y - 5);
    await sleep(80);
    await this.mouseMove(box.x, box.y);
    return box;
  }

  async key(key, modifiers = 0) {
    const map = {
      Enter: { code: "Enter", keyCode: 13, text: "\r" },
      Escape: { code: "Escape", keyCode: 27 },
      Backspace: { code: "Backspace", keyCode: 8 },
      a: { code: "KeyA", keyCode: 65 },
      Home: { code: "Home", keyCode: 36 },
    };
    const k = map[key] || { code: key, keyCode: 0 };
    const base = { key, code: k.code, windowsVirtualKeyCode: k.keyCode, nativeVirtualKeyCode: k.keyCode, modifiers };
    await this.send("Input.dispatchKeyEvent", { type: modifiers ? "rawKeyDown" : "keyDown", ...base, ...(k.text && !modifiers ? { text: k.text } : {}) });
    await this.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
    await sleep(60);
  }

  async selectAll() {
    await this.key("a", 2); // Ctrl
  }

  async insertText(text) {
    await this.send("Input.insertText", { text });
  }
}

export function describeSpec(spec) {
  const parts = [];
  if (spec.role) parts.push(spec.role);
  if (spec.css) parts.push(spec.css);
  if (spec.name != null) parts.push(`"${spec.name}"`);
  return parts.join(" ");
}

export { sleep };
