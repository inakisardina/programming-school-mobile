// The mobile course app: a course browser plus a notebook reader whose code runs in a Pyodide web worker.
import { notebookPackages, needsPracticeData } from "./packages.js";

const STORE_KEY = "programming-school-mobile-v1";
const main = document.getElementById("main");
const bar = {
  back: document.getElementById("back"),
  brand: document.getElementById("brand"),
  kernel: document.getElementById("kernel"),
  menuButton: document.getElementById("menu-button"),
  menu: document.getElementById("menu"),
};

// ---------------------------------------------------------------------------
// Saved progress: solved exercises and exercise drafts, kept in this browser
// ---------------------------------------------------------------------------
let store = { done: {}, drafts: {}, last: null };
let storageWorks = true;

function loadStore(fallback) {
  try {
    const saved = JSON.parse(localStorage.getItem(STORE_KEY) ?? "null");
    if (saved) store = { ...store, ...saved };
    else if (fallback) store = { ...store, ...fallback };
  } catch {
    storageWorks = false;
    if (fallback) store = { ...store, ...fallback };
  }
}

function saveStore() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(store));
  } catch {
    storageWorks = false;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const esc = (text) => String(text).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
  .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
const slug = (id) => id.replaceAll("_", "-");
const el = (tag, attrs = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key === "html") node.innerHTML = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (value !== false && value != null) node.setAttribute(key, value === true ? "" : value);
  }
  node.append(...children.filter((c) => c != null));
  return node;
};

function highlight(code, language = "python") {
  try {
    return window.hljs.highlight(code, { language, ignoreIllegals: true }).value;
  } catch {
    return esc(code);
  }
}

function ask(title, text, okLabel = "OK") {
  const dialog = document.getElementById("dialog");
  document.getElementById("dialog-title").textContent = title;
  document.getElementById("dialog-text").textContent = text;
  const ok = document.getElementById("dialog-ok");
  const cancel = document.getElementById("dialog-cancel");
  ok.textContent = okLabel;
  dialog.hidden = false;
  ok.focus();
  return new Promise((resolve) => {
    const finish = (answer) => {
      dialog.hidden = true;
      ok.onclick = cancel.onclick = dialog.onclick = null;
      resolve(answer);
    };
    ok.onclick = () => finish(true);
    cancel.onclick = () => finish(false);
    dialog.onclick = (event) => { if (event.target === dialog) finish(false); };
  });
}

// Markdown with LaTeX math. Code is protected first so a "$" in code is never read as math, and a dollar amount
// such as "$5 or $6" isn't either (math must start and end with a non-space, and not be followed by a digit).
function renderMarkdown(source) {
  const saved = [];
  const keep = (text) => `\u0000${saved.push(text) - 1}\u0000`;
  // In a table row, a "|" inside `code` would end the cell: escape it the way GitHub-style tables expect.
  const tables = source.replace(/^\|.*$/gm, (row) => row.replace(/`[^`]+`/g, (code) => code.replace(/(?<!\\)\|/g, "\\|")));
  let text = tables.replace(/```[\s\S]*?```/g, keep).replace(/`[^`\n]+`/g, keep);
  const math = [];
  const mathToken = (tex, display) => `MATHTOKEN${math.push({ tex, display }) - 1}Z`;
  text = text.replace(/\$\$([\s\S]+?)\$\$/g, (_, tex) => mathToken(tex, true));
  text = text.replace(/(^|[^\\$\w])\$(?=[^\s$])([^$\n]*?[^\s$\\])\$(?!\d)/g, (_, before, tex) => before + mathToken(tex, false));
  text = text.replace(/\u0000(\d+)\u0000/g, (_, n) => saved[Number(n)]);
  let html = window.marked.parse(text, { gfm: true });
  html = html.replace(/MATHTOKEN(\d+)Z/g, (_, n) => {
    const { tex, display } = math[Number(n)];
    try {
      return window.katex.renderToString(tex.replaceAll("&amp;", "&").replaceAll("&lt;", "<").replaceAll("&gt;", ">"),
        { displayMode: display, throwOnError: false });
    } catch {
      return esc(tex);
    }
  });
  const box = el("div", { class: "md", html });
  for (const table of box.querySelectorAll("table")) {
    const scroller = el("div", { class: "scroll" });
    table.replaceWith(scroller);
    scroller.append(table);
  }
  for (const code of box.querySelectorAll("pre code")) {
    const language = [...code.classList].find((c) => c.startsWith("language-"))?.slice(9);
    if (language && window.hljs?.getLanguage(language)) code.innerHTML = highlight(code.textContent, language);
  }
  for (const link of box.querySelectorAll("a[href]")) {
    const href = link.getAttribute("href");
    if (/^https?:/.test(href)) {
      link.target = "_blank";
      link.rel = "noopener";
    } else if (!href.startsWith("#")) {
      link.removeAttribute("href");        // links to files in the project only work on a computer
      link.title = `${href} (in the course folder on your computer)`;
    }
  }
  return box;
}

// ---------------------------------------------------------------------------
// Course data
// ---------------------------------------------------------------------------
let manifest = { tracks: [] };
let compat = {};
const notebookCache = new Map();

const nbKey = (track, nb) => `${track.id}/${nb.id}`;
const trackHash = (track) => `#t-${slug(track.id)}`;
const nbHash = (track, nb) => `#n-${slug(track.id)}--${slug(nb.id)}`;
const exercisesDone = (key) => Object.keys(store.done[key] ?? {}).length;

function allNotebooks() {
  return manifest.tracks.flatMap((track) => track.notebooks.map((nb) => ({ track, nb })));
}

function findByKey(key) {
  return allNotebooks().find(({ track, nb }) => nbKey(track, nb) === key);
}

function phoneSupport(key) {
  const info = compat[key];
  if (!info) return { kind: "none", text: "Not checked on phones yet" };
  if (info.ok === info.total) return { kind: "full", text: "Runs fully on your phone" };
  if (info.ok / info.total >= 0.6) return { kind: "part", text: `${info.total - info.ok} of ${info.total} cells need a computer` };
  return { kind: "none", text: "Read here, run on a computer" };
}

async function loadNotebook(file) {
  if (!notebookCache.has(file)) {
    notebookCache.set(file, fetch(file).then((r) => {
      if (!r.ok) throw new Error(`Couldn't load ${file} (HTTP ${r.status})`);
      return r.json();
    }));
  }
  return notebookCache.get(file);
}

// ---------------------------------------------------------------------------
// The Python kernel (one web worker per open notebook)
// ---------------------------------------------------------------------------
const kernel = {
  worker: null,
  state: "off",
  ready: null,
  pending: new Map(),
  nextId: 1,
  ran: new Set(),
  chain: Promise.resolve(),
  context: null,     // { track, nb, data }
};

function setKernelState(state, text) {
  kernel.state = state;
  const labels = { off: "Python idle", ready: "Python ready", busy: "Running", failed: "Python didn't start" };
  bar.kernel.dataset.state = state;
  bar.kernel.textContent = text ?? labels[state] ?? state;
  bar.kernel.title = bar.kernel.textContent;
}

function stopKernel() {
  kernel.worker?.terminate();
  for (const { reject } of kernel.pending.values()) reject(new Error("Python was restarted"));
  Object.assign(kernel, { worker: null, ready: null, pending: new Map(), ran: new Set(), chain: Promise.resolve() });
  setKernelState("off");
}

function startKernel() {
  const { track, data } = kernel.context;
  const allCode = [...data.cells.map((c) => `${c.src}\n${c.sol ?? ""}`), ...Object.values(track.files ?? {})].join("\n");
  const { packages, libs } = notebookPackages(allCode);
  const worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
  kernel.worker = worker;
  setKernelState("loading", "Starting Python");
  kernel.ready = new Promise((resolve, reject) => {
    worker.onmessage = ({ data: message }) => {
      if (message.type === "status") { if (kernel.state !== "failed") setKernelState("loading", message.text); }
      else if (message.type === "ready") {
        setKernelState("ready");
        resolve();
      } else if (message.type === "fatal") {
        setKernelState("failed");
        reject(new Error(message.text));
      } else if (message.type === "result") {
        const waiting = kernel.pending.get(message.id);
        kernel.pending.delete(message.id);
        waiting?.resolve(message);
      }
    };
    worker.onerror = (event) => {
      setKernelState("failed");
      reject(new Error(event.message || "The Python worker couldn't start"));
    };
  });
  worker.postMessage({ type: "boot", track: { id: track.id, files: track.files }, packages, libs,
                       needsData: needsPracticeData(allCode) });
  kernel.ready.catch(showKernelFailure);
}

function showKernelFailure(error) {
  const box = document.getElementById("kernel-problem");
  if (!box) return;
  box.hidden = false;
  box.textContent = `Python couldn't start: ${error.message}. It downloads about 30 MB the first time (then your browser ` +
    "keeps a copy), so check your connection and use Restart Python in the menu to try again.";
}

function execute(source) {
  return new Promise((resolve, reject) => {
    const id = kernel.nextId++;
    kernel.pending.set(id, { resolve, reject });
    kernel.worker.postMessage({ type: "run", id, source });
  });
}

// Every run goes through one queue, so cells run one at a time in the order they were asked for.
function enqueue(job) {
  const run = kernel.chain.then(job);
  kernel.chain = run.catch(() => {});
  return run;
}

async function ensureKernel() {
  if (!kernel.worker) startKernel();
  await kernel.ready;
}

// ---------------------------------------------------------------------------
// Notebook view
// ---------------------------------------------------------------------------
const view = { cells: [] };   // per cell: {cell, index, runnable, reason, source(), out, onResult}

function reasonText(status) {
  if (status === "computer") return "Needs a computer: this cell starts another program or a server, which a phone's browser can't do.";
  return `Needs a computer: on a phone it stops with "${status}".`;
}

function renderOutputs(box, outputs, error) {
  box.replaceChildren();
  for (const output of outputs) {
    if (output.type === "text" || output.type === "stderr") {
      const text = output.data.length > 20000 ? `${output.data.slice(0, 20000)}\n… (output cut short)` : output.data;
      box.append(el("pre", { class: output.type === "stderr" ? "stderr" : "", text }));
    } else if (output.type === "html") {
      box.append(el("div", { class: "html", html: output.data }));
    } else if (output.type === "image") {
      box.append(el("img", { src: `data:image/png;base64,${output.data}`, alt: "Plot output" }));
    } else if (output.type === "svg") {
      box.append(el("img", { src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(output.data)}`, alt: "Drawing output" }));
    }
  }
  if (error) {
    if (error.not_on_mobile) box.append(el("div", { class: "hint", text: error.evalue }));
    else box.append(el("pre", { class: "error", text: error.traceback || `${error.ename}: ${error.evalue}` }));
  }
}

async function runOne(item) {
  item.setBusy?.(true);
  try {
    const result = await execute(item.source());
    renderOutputs(item.out, result.outputs, result.error);
    kernel.ran.add(item.index);
    return result;
  } finally {
    item.setBusy?.(false);
  }
}

// Run earlier cells this session hasn't run yet, so variables from the lessons exist (like "Run all above").
async function runEarlier(index) {
  for (const item of view.cells) {
    if (item.index >= index) break;
    if (item.kind === "check" || kernel.ran.has(item.index) || !item.runnable) continue;
    await runOne(item);
  }
}

function runCell(item) {
  return enqueue(async () => {
    setKernelState(kernel.worker ? kernel.state : "loading", "Starting Python");
    await ensureKernel();
    setKernelState("busy");
    try {
      await runEarlier(item.index);
      return await runOne(item);
    } finally {
      if (kernel.state === "busy") setKernelState("ready");
    }
  });
}

function makeEditor(initial, onChange) {
  const area = el("textarea", {
    class: "editor", spellcheck: "false", autocapitalize: "off", autocomplete: "off", autocorrect: "off",
    wrap: "off", "aria-label": "Code editor",
  });
  area.value = initial;
  const fit = () => {
    area.style.height = "auto";
    area.style.height = `${Math.max(area.scrollHeight + 2, 120)}px`;
  };
  const insert = (text) => {
    area.focus();
    if (!document.execCommand?.("insertText", false, text)) {
      area.setRangeText(text, area.selectionStart, area.selectionEnd, "end");
      area.dispatchEvent(new Event("input", { bubbles: true }));
    }
  };
  const lineStart = () => area.value.lastIndexOf("\n", area.selectionStart - 1) + 1;
  area.addEventListener("input", () => {
    fit();
    onChange?.(area.value);
  });
  area.addEventListener("keydown", (event) => {
    if (event.key === "Tab") {
      event.preventDefault();
      insert("    ");
    } else if (event.key === "Enter" && !event.isComposing) {
      // keep the indentation, and indent one more level after a line ending with ":"
      const line = area.value.slice(lineStart(), area.selectionStart);
      const indent = line.match(/^ */)[0] + (line.trimEnd().endsWith(":") ? "    " : "");
      event.preventDefault();
      insert(`\n${indent}`);
    }
  });
  const keys = [
    ["Tab", () => insert("    ")],
    ["Undent", () => {
      const start = lineStart();
      const spaces = area.value.slice(start, start + 4).match(/^ */)[0].length;
      if (spaces) {
        area.setSelectionRange(start, start + spaces);
        insert("");
      }
    }],
    ...[":", "(", ")", "[", "]", "{", "}", '"', "'", "=", "_", "#", ".", ",", "+", "-", "*", "/", "<", ">"].map((k) => [k, () => insert(k)]),
  ];
  const row = el("div", { class: "keys", role: "toolbar", "aria-label": "Extra keys" },
    ...keys.map(([label, action]) => el("button", {
      type: "button", text: label,
      onpointerdown: (event) => event.preventDefault(),   // keep the keyboard open
      onclick: action,
    })));
  const box = el("div", {}, area, row);
  requestAnimationFrame(fit);
  return { box, area, set(value) { area.value = value; fit(); onChange?.(value); } };
}

function codeBlock(source) {
  return el("pre", { class: "src" }, el("code", { class: "hljs", html: highlight(source) }));
}

function lessonCell(context, cell, index) {
  const status = context.info?.cells?.[index];
  let source = cell.src;
  let editor = null;
  const out = el("div", { class: "out", "aria-live": "polite" });
  const runButton = el("button", { type: "button", class: "primary", text: "Run" });
  const editButton = el("button", { type: "button", text: "Edit" });
  const shown = codeBlock(cell.src);
  const box = el("div", { class: "cell", id: `c-${index}` },
    el("div", { class: "label" }, el("span", { text: "Code" }), el("span", { class: "state" })),
    shown);
  const item = { kind: "code", index, runnable: !status, out, source: () => (editor ? editor.area.value : source) };
  item.setBusy = (busy) => { runButton.disabled = busy; runButton.textContent = busy ? "Running" : "Run"; };
  if (status) box.append(el("div", { class: "computer", text: reasonText(status) }));
  runButton.addEventListener("click", () => runCell(item));
  editButton.addEventListener("click", () => {
    if (editor) {
      source = cell.src;
      editor.box.replaceWith(shown);
      editor = null;
      editButton.textContent = "Edit";
    } else {
      editor = makeEditor(source);
      shown.replaceWith(editor.box);
      editButton.textContent = "Undo my changes";
      editor.area.focus();
    }
  });
  box.append(el("div", { class: "actions" }, status ? null : runButton, status ? null : editButton), out);
  return { box, item };
}

function exerciseCell(context, cell, index, check, checkIndex) {
  const key = context.key;
  const exStatus = context.info?.cells?.[index];
  const checkStatus = check ? context.info?.cells?.[checkIndex] : null;
  const runnable = !exStatus && !checkStatus;
  const drafts = (store.drafts[key] ??= {});
  const editor = makeEditor(drafts[index] ?? cell.src, (value) => {
    if (value === cell.src) delete drafts[index];
    else drafts[index] = value;
    saveStore();
  });
  const solved = () => Boolean(store.done[key]?.[index]);
  const mark = el("span", { class: "done-mark", text: solved() ? "Solved" : "" });
  const out = el("div", { class: "out", "aria-live": "polite" });
  const result = el("div", { class: "result", role: "status" });
  const checkButton = el("button", { type: "button", class: "primary", text: "Check" });
  const runButton = el("button", { type: "button", text: "Run" });
  const solutionButton = el("button", { type: "button", class: "push", text: "Solution" });
  const resetButton = el("button", { type: "button", text: "Reset" });
  const solutionBox = el("div", { class: "solution", hidden: true });
  const item = { kind: "ex", index, runnable, out, source: () => editor.area.value };
  const checkItem = { kind: "check", index: checkIndex, runnable, out: el("div"), source: () => check.src };
  const busy = (on) => { for (const b of [checkButton, runButton]) b.disabled = on; checkButton.textContent = on ? "Checking" : "Check"; };

  runButton.addEventListener("click", () => runCell(item));
  checkButton.addEventListener("click", () => enqueue(async () => {
    busy(true);
    result.className = "result";
    result.textContent = "";
    try {
      await ensureKernel();
      setKernelState("busy");
      await runEarlier(index);
      await runOne(item);
      const answer = await execute(check.src);
      const correct = !answer.error && answer.outputs.some((o) => o.type === "text" && o.data.includes("Correct!"));
      if (correct) {
        result.className = "result good";
        result.textContent = "Correct!";
        (store.done[key] ??= {})[index] = true;
        saveStore();
        mark.textContent = "Solved";
      } else if (answer.error?.ename === "AssertionError") {
        result.className = "result notyet";
        result.replaceChildren(...["Not yet.", answer.error.evalue ? el("pre", { text: answer.error.evalue }) : null].filter(Boolean));
      } else if (answer.error) {
        result.className = "result bad";
        result.replaceChildren("The check hit an error:", el("pre", { text: answer.error.traceback.split("\n").slice(-6).join("\n") }));
      } else {
        result.className = "result notyet";
        result.textContent = "The check ran but didn't confirm your answer.";
      }
    } catch (error) {
      result.className = "result bad";
      result.textContent = error.message;
    } finally {
      busy(false);
      if (kernel.state === "busy") setKernelState("ready");
    }
  }));
  solutionButton.addEventListener("click", async () => {
    if (solutionBox.hidden && !(await ask("Show the solution?", "Stuck for more than 15 minutes? Look, then close it and write the answer yourself.", "Show it"))) return;
    solutionBox.hidden = !solutionBox.hidden;
    solutionButton.textContent = solutionBox.hidden ? "Solution" : "Hide solution";
  });
  resetButton.addEventListener("click", async () => {
    if (await ask("Start this exercise over?", "Your code for this exercise will be replaced by the starter code.", "Start over")) {
      editor.set(cell.src);
    }
  });
  if (cell.sol) {
    solutionBox.append(
      el("div", { class: "label" }, el("span", { text: "Worked solution" }),
        el("button", { type: "button", class: "quiet", text: "Copy into my code", style: "min-height:40px;border:0;background:none;text-decoration:underline;cursor:pointer",
                       onclick: () => editor.set(cell.sol) })),
      codeBlock(cell.sol));
  }
  const box = el("div", { class: "cell exercise", id: `c-${index}` },
    el("div", { class: "label" }, el("span", { text: "Your answer" }), mark),
    editor.box,
    runnable ? null : el("div", { class: "computer", text: reasonText(exStatus || checkStatus) }),
    el("div", { class: "actions" }, runnable ? checkButton : null, runnable ? runButton : null, cell.sol ? solutionButton : null, resetButton),
    out, result,
    check ? el("details", { class: "check-code" }, el("summary", { text: "How it's checked" }), codeBlock(check.src)) : null,
    solutionBox);
  return { box, items: check ? [item, checkItem] : [item] };
}

async function renderNotebook(track, nb) {
  const key = nbKey(track, nb);
  store.last = key;
  saveStore();
  setBar({ back: trackHash(track), title: nb.title.replace(/^[^:]+:\s*/, ""), notebook: true });
  main.replaceChildren(el("p", { class: "note", text: "Loading notebook…", style: "padding-top:24px" }));
  let data;
  try {
    data = await loadNotebook(nb.file);
  } catch (error) {
    main.replaceChildren(el("p", { class: "banner warn", text: error.message }));
    return;
  }
  if (kernel.context?.key !== key) stopKernel();
  kernel.context = { key, track, nb, data };
  const context = { key, info: compat[key] };
  const support = phoneSupport(key);
  const top = [];
  if (support.kind === "part" || (support.kind === "none" && compat[key])) {
    top.push(el("p", { class: "banner warn", text: support.kind === "part"
      ? `${support.text}: they start other programs, servers or a database. They're marked below; everything else runs here.`
      : "Most of this notebook needs a computer (it starts programs or servers, or uses a database). Read it here, and run it on a computer." }));
  }
  if (!storageWorks) top.push(el("p", { class: "banner", text: "This browser isn't saving progress, so solved exercises and drafts last only while the page is open." }));
  top.push(el("p", { class: "banner", text: "Code runs with real Python in your browser. The first run downloads Python (about 30 MB, then your browser keeps a copy). Run cells from the top: Run and Check also run any earlier cells you skipped." }));
  const problem = el("p", { class: "banner warn", id: "kernel-problem", hidden: true });
  view.cells = [];
  const nodes = [...top, problem];
  const cells = data.cells;
  for (let i = 0; i < cells.length; i++) {
    const cell = cells[i];
    if (cell.t === "md") {
      nodes.push(renderMarkdown(cell.src));
    } else if (cell.t === "code") {
      const { box, item } = lessonCell(context, cell, i);
      view.cells.push(item);
      nodes.push(box);
    } else if (cell.t === "ex") {
      const hasCheck = cells[i + 1]?.t === "check";
      const { box, items } = exerciseCell(context, cell, i, hasCheck ? cells[i + 1] : null, i + 1);
      view.cells.push(...items);
      nodes.push(box);
      if (hasCheck) i++;
    }
  }
  const list = allNotebooks();
  const at = list.findIndex((entry) => nbKey(entry.track, entry.nb) === key);
  const prev = list[at - 1];
  const next = list[at + 1];
  nodes.push(el("nav", { class: "nb-foot" },
    prev ? el("a", { href: nbHash(prev.track, prev.nb), text: `Previous: ${prev.nb.title.replace(/^[^:]+:\s*/, "")}` }) : el("span"),
    next ? el("a", { href: nbHash(next.track, next.nb), text: `Next: ${next.nb.title.replace(/^[^:]+:\s*/, "")}` }) : null));
  main.replaceChildren(...nodes);
  window.scrollTo(0, 0);
}

// ---------------------------------------------------------------------------
// Home and track views
// ---------------------------------------------------------------------------
function setBar({ back = null, title = "Programming School", notebook = false }) {
  bar.back.hidden = !back;
  if (back) bar.back.href = back;
  bar.brand.textContent = title;
  bar.kernel.hidden = !notebook;
  bar.menuButton.hidden = !notebook;
  bar.menu.hidden = true;
  document.title = notebook ? `${title} · Programming School` : title;
}

function progressRow({ href, num, title, done, total, badge }) {
  const pct = total ? Math.round((100 * done) / total) : 0;
  return `<li><a class="row" href="${href}">
    <span class="num">${esc(num)}</span>
    <span class="title">${esc(title)}</span>
    <span class="count">${done}/${total}</span>
    <span class="bar-mini" aria-hidden="true"><i style="width:${pct}%"></i></span>
    <span class="sub"><span class="badge ${badge.kind}">${esc(badge.text)}</span></span>
  </a></li>`;
}

function renderHome() {
  setBar({});
  const entries = allNotebooks();
  const total = entries.reduce((sum, { nb }) => sum + nb.exercises, 0);
  const done = entries.reduce((sum, { track, nb }) => sum + exercisesDone(nbKey(track, nb)), 0);
  const last = store.last && findByKey(store.last);
  const firstOpen = entries.find(({ track, nb }) => exercisesDone(nbKey(track, nb)) < nb.exercises) ?? entries[0];
  const resume = last ?? firstOpen;
  const pct = total ? (100 * done) / total : 0;
  const rows = manifest.tracks.map((track) => {
    const trackTotal = track.notebooks.reduce((s, nb) => s + nb.exercises, 0);
    const trackDone = track.notebooks.reduce((s, nb) => s + exercisesDone(nbKey(track, nb)), 0);
    const full = track.notebooks.filter((nb) => phoneSupport(nbKey(track, nb)).kind === "full").length;
    const badge = full === track.notebooks.length ? { kind: "full", text: "Runs fully on your phone" }
      : full === 0 ? { kind: "none", text: "Mostly needs a computer" }
      : { kind: "part", text: `${full} of ${track.notebooks.length} notebooks run fully here` };
    return progressRow({ href: trackHash(track), num: String(track.number), title: track.title, done: trackDone, total: trackTotal, badge });
  }).join("");
  main.innerHTML = `
    <section class="hero">
      <div class="score"><b>${done}</b><span>of ${total} exercises solved</span></div>
      <div class="meter" aria-hidden="true"><i style="width:${pct.toFixed(1)}%"></i></div>
      <p>Python, data science, statistics, SQL, software engineering and the web, from zero to senior level. Real Python
      runs in your browser, so you can do the lessons and exercises right here.</p>
      ${resume ? `<a class="continue" href="${nbHash(resume.track, resume.nb)}">
        <span><small>${last ? "Continue" : "Start here"}</small><strong>${esc(resume.nb.title)}</strong></span>
        <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path d="M9 5l7 7-7 7" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </a>` : ""}
    </section>
    <h2 class="section-title">Tracks</h2>
    <p class="note">Work through them in order. Your progress is saved in this browser${storageWorks ? "" : " (not available here)"}.</p>
    <ul class="list">${rows}</ul>`;
  window.scrollTo(0, 0);
}

function renderTrack(track) {
  setBar({ back: "#home", title: track.title });
  const rows = track.notebooks.map((nb) => {
    const key = nbKey(track, nb);
    return progressRow({ href: nbHash(track, nb), num: nb.id.slice(0, 2), title: nb.title.replace(/^[^:]+:\s*/, ""),
                         done: exercisesDone(key), total: nb.exercises, badge: phoneSupport(key) });
  }).join("");
  main.innerHTML = `
    <div class="page-head"><h1>${esc(track.number)}. ${esc(track.title)}</h1>
    <p>${track.notebooks.length} notebooks, ${track.notebooks.reduce((s, nb) => s + nb.exercises, 0)} exercises</p></div>
    <ul class="list">${rows}</ul>`;
  window.scrollTo(0, 0);
}

// ---------------------------------------------------------------------------
// Routing (#home, #t-<track>, #n-<track>--<notebook>)
// ---------------------------------------------------------------------------
function route() {
  const hash = location.hash;
  if (hash.startsWith("#n-")) {
    const [trackSlug, nbSlug] = hash.slice(3).split("--");
    const track = manifest.tracks.find((t) => slug(t.id) === trackSlug);
    const nb = track?.notebooks.find((n) => slug(n.id) === nbSlug);
    if (track && nb) return renderNotebook(track, nb);
  }
  stopKernel();
  kernel.context = null;
  if (hash.startsWith("#t-")) {
    const track = manifest.tracks.find((t) => slug(t.id) === hash.slice(3));
    if (track) return renderTrack(track);
  }
  return renderHome();
}

// ---------------------------------------------------------------------------
// Menu, theme and start-up
// ---------------------------------------------------------------------------
bar.menuButton.addEventListener("click", () => {
  bar.menu.hidden = !bar.menu.hidden;
  bar.menuButton.setAttribute("aria-expanded", String(!bar.menu.hidden));
});
document.addEventListener("click", (event) => {
  if (!bar.menu.hidden && !bar.menu.contains(event.target) && !bar.menuButton.contains(event.target)) bar.menu.hidden = true;
});
document.getElementById("restart").addEventListener("click", () => {
  bar.menu.hidden = true;
  stopKernel();
  for (const item of view.cells) item.out.replaceChildren();
  document.querySelectorAll(".result").forEach((r) => { r.className = "result"; r.textContent = ""; });
  const problem = document.getElementById("kernel-problem");
  if (problem) problem.hidden = true;
});
document.getElementById("run-all").addEventListener("click", () => {
  bar.menu.hidden = true;
  const runnable = view.cells.filter((item) => item.kind !== "check" && item.runnable);
  if (runnable.length) runCell(runnable[runnable.length - 1]);
});
document.getElementById("top").addEventListener("click", () => {
  bar.menu.hidden = true;
  window.scrollTo({ top: 0 });
});

function syncCodeTheme() {
  const theme = document.documentElement.dataset.theme;
  document.getElementById("hl-light").media = theme === "dark" ? "not all" : theme === "light" ? "all" : "(prefers-color-scheme: light)";
  document.getElementById("hl-dark").media = theme === "dark" ? "all" : theme === "light" ? "not all" : "(prefers-color-scheme: dark)";
}
const themeWatcher = new MutationObserver(syncCodeTheme);
themeWatcher.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
syncCodeTheme();

async function start(saved) {
  loadStore(saved?.store);
  window.claude?.hot?.snapshot?.(() => ({ store }));
  try {
    const [m, c] = await Promise.all([
      fetch("content/manifest.json").then((r) => r.json()),
      fetch("compat.json").then((r) => (r.ok ? r.json() : {})).catch(() => ({})),
    ]);
    manifest = m;
    compat = c;
  } catch (error) {
    main.replaceChildren(el("p", { class: "banner warn", text: `The course couldn't load: ${error.message}` }));
    return;
  }
  addEventListener("hashchange", route);
  route();
}

if (window.claude?.hot?.ready) window.claude.hot.ready(start);
else start(window.claude?.hot?.data ?? {});
