// Prepares a fresh Pyodide for one notebook. Shared by the browser worker and the test harness, so the tests run
// exactly what a phone runs.
//
// The virtual file system copies the project's layout, so the notebooks' own "walk up until you find data/" helpers
// work unchanged:
//   /home/pyodide/school/data/practice_data.csv
//   /home/pyodide/school/course/<track>/          (the notebook's working folder, with the track's extra files)
//   /home/pyodide/mobile/runner.py                (the kernel)

export const SCHOOL = "/home/pyodide/school";

export async function bootNotebook(pyodide, { trackId, files, runnerSource, csvText, packages, libs = [], onStatus }) {
  const status = onStatus ?? (() => {});
  const FS = pyodide.FS;
  FS.mkdirTree(`${SCHOOL}/data`);
  FS.mkdirTree(`${SCHOOL}/course/${trackId}`);
  FS.mkdirTree("/home/pyodide/mobile");
  FS.mkdirTree("/home/pyodide/pylib");
  if (csvText) FS.writeFile(`${SCHOOL}/data/practice_data.csv`, csvText);
  for (const [name, text] of Object.entries(files ?? {})) {
    FS.writeFile(`${SCHOOL}/course/${trackId}/${name}`, text);
  }
  FS.writeFile("/home/pyodide/mobile/runner.py", runnerSource);

  if (packages.length) {
    status(`Loading ${packages.join(", ")}`);
    const quiet = { messageCallback: () => {}, errorCallback: () => {} };
    try {
      await pyodide.loadPackage(packages, quiet);
    } catch {
      // One unknown name stops the whole batch: load them one at a time, skipping any that this Pyodide lacks.
      for (const name of packages) {
        try {
          await pyodide.loadPackage(name, quiet);
        } catch (error) {
          status(`Couldn't load ${name}: ${error.message ?? error}`);
        }
      }
    }
  }
  // Extra pure-Python libraries arrive as {path: source} and go in /home/pyodide/pylib, which is on sys.path.
  for (const lib of libs) {
    for (const [file, text] of Object.entries(lib)) {
      const target = `/home/pyodide/pylib/${file}`;
      FS.mkdirTree(target.slice(0, target.lastIndexOf("/")));
      FS.writeFile(target, text);
    }
  }
  pyodide.runPython(`
import sys
sys.path.insert(0, "/home/pyodide/mobile")
sys.path.append("/home/pyodide/pylib")
import runner
`);
  return pyodide.runPython(`runner.new_kernel(${JSON.stringify(`${SCHOOL}/course/${trackId}`)})`);
}

// Runs one cell and returns {outputs, error} (see runner.py).
export function runCell(kernel, source) {
  return JSON.parse(kernel.run(source));
}
