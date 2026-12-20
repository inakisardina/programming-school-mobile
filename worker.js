// The Python "kernel" for one notebook, running Pyodide in a background thread so the page stays responsive.
// The page starts a new worker for each notebook it opens and to restart; messages:
//   page -> worker  {type: "boot", track, packages, libs, needsData}   then   {type: "run", id, source}
//   worker -> page  {type: "status", text}  {type: "ready"}  {type: "result", id, outputs, error}  {type: "fatal", text}
import { PYODIDE_VERSION } from "./packages.js";
import { bootNotebook, runCell } from "./boot.js";

let kernel = null;
const queue = [];
const say = (message) => postMessage(message);

async function fetchText(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response.text();
}

async function fetchGzipText(url) {
  // The practice data is about 5 MB gzipped: report download progress, then unzip it in the browser.
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  const total = Number(response.headers.get("content-length")) || 0;
  const reader = response.body.getReader();
  const chunks = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.length;
    const mb = (received / 1e6).toFixed(1);
    say({ type: "status", text: total ? `Downloading practice data: ${mb} of ${(total / 1e6).toFixed(1)} MB` : `Downloading practice data: ${mb} MB` });
  }
  const compressed = new Blob(chunks);
  if (url.endsWith(".gz") && typeof DecompressionStream !== "undefined") {
    const looksGzipped = new Uint8Array(await compressed.slice(0, 2).arrayBuffer());
    if (looksGzipped[0] === 0x1f && looksGzipped[1] === 0x8b) {
      return new Response(compressed.stream().pipeThrough(new DecompressionStream("gzip"))).text();
    }
  }
  return compressed.text();   // the server already unzipped it
}

async function boot({ track, packages, libs, needsData }) {
  say({ type: "status", text: "Starting Python" });
  const { loadPyodide } = await import(`https://cdn.jsdelivr.net/pyodide/v${PYODIDE_VERSION}/full/pyodide.mjs`);
  const [pyodide, runnerSource, csvText, libFiles] = await Promise.all([
    loadPyodide({ stdout: () => {}, stderr: () => {} }),
    fetchText(new URL("./runner.py", import.meta.url)),
    needsData ? fetchGzipText(new URL("./data/practice_data.csv.gz", import.meta.url).href) : null,
    Promise.all(libs.map(async (name) => {
      const response = await fetch(new URL(`./pylib/${name}`, import.meta.url));
      if (!response.ok) throw new Error(`pylib/${name}: HTTP ${response.status}`);
      return response.json();
    })),
  ]);
  kernel = await bootNotebook(pyodide, {
    trackId: track.id,
    files: track.files,
    runnerSource,
    csvText,
    packages,
    libs: libFiles,
    onStatus: (text) => say({ type: "status", text }),
  });
  say({ type: "ready" });
  while (queue.length) run(queue.shift());
}

function run({ id, source }) {
  if (!kernel) {
    queue.push({ id, source });
    return;
  }
  try {
    const { outputs, error } = runCell(kernel, source);
    say({ type: "result", id, outputs, error });
  } catch (error) {
    say({ type: "result", id, outputs: [], error: { ename: "InternalError", evalue: String(error), traceback: String(error) } });
  }
}

onmessage = ({ data }) => {
  if (data.type === "boot") {
    boot(data).catch((error) => say({ type: "fatal", text: String(error?.message ?? error) }));
  } else if (data.type === "run") {
    run(data);
  }
};
