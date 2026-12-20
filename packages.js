// Which Pyodide packages a notebook needs, found by scanning all of its code (including code it writes to files).
// Shared by the browser worker (worker.mjs) and the test harness (../tools/test_in_pyodide.mjs).

export const PYODIDE_VERSION = "314.0.8";

// import name -> Pyodide package name
const PACKAGES = {
  numpy: "numpy",
  pandas: "pandas",
  scipy: "scipy",
  sklearn: "scikit-learn",
  statsmodels: "statsmodels",
  matplotlib: "matplotlib",
  duckdb: "duckdb",
  polars: "polars",
  pyarrow: "pyarrow",
  pytest: "pytest",
  pydantic: "pydantic",
  sqlalchemy: "sqlalchemy",
  joblib: "joblib",
  requests: "requests",
  httpx: "httpx",
  fastapi: "fastapi",
  dateutil: "python-dateutil",
  pytz: "pytz",
};

// Pure-Python packages that aren't part of Pyodide. build.py turns each wheel in mobile/vendor/ into a JSON file of
// its source files (site/pylib/<name>.json), which the app writes into Python's file system.
export const EXTRA_LIBS = {
  seaborn: "seaborn.json",
};

export function notebookPackages(text) {
  const found = new Set();
  const extra = new Set();
  const pattern = /^\s*(?:import|from)\s+([A-Za-z_][\w]*)/gm;
  let match;
  while ((match = pattern.exec(text))) {
    const name = match[1];
    if (PACKAGES[name]) found.add(PACKAGES[name]);
    if (EXTRA_LIBS[name]) extra.add(name);
  }
  if (/\bpytest\(|-m",\s*"pytest"|"pytest"/.test(text)) found.add("pytest");
  // pandas and Polars need pyarrow for Parquet files and for converting between each other
  if (/parquet|from_pandas|to_pandas|\.to_arrow|pyarrow/i.test(text)) found.add("pyarrow");
  if (extra.has("seaborn")) ["matplotlib", "pandas", "numpy"].forEach((p) => found.add(p));
  if (found.has("statsmodels")) ["scipy", "pandas"].forEach((p) => found.add(p));
  return { packages: [...found].sort(), libs: [...extra].map((name) => EXTRA_LIBS[name]) };
}

// Does the notebook read data/practice_data.csv? Then the app downloads it (about 5 MB) before running code.
export function needsPracticeData(text) {
  return /practice_data|find_data_file|find_practice_csv|start_practice_api/.test(text);
}
