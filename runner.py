"""A tiny notebook kernel that runs inside Pyodide (Python compiled to WebAssembly).

The mobile app's web worker loads this file and calls `new_kernel(cwd)` once per notebook, then
`kernel.run(source)` for each cell. Each run returns a JSON string:
    {"outputs": [{"type": "text" | "html" | "image" | "svg", "data": "..."}], "error": null | {...}}
"""
import ast
import base64
import contextlib
import io
import importlib
import json
import linecache
import os
import runpy
import subprocess
import sys
import traceback
import types

os.environ["MPLBACKEND"] = "module://mobile_inline_backend"   # written by new_kernel(): plt.show() becomes an image
os.environ.setdefault("PYTHONIOENCODING", "utf-8")

_CURRENT = None   # the Kernel whose cell is running, so display() and plt.show() know where to send output


class _Stream(io.TextIOBase):
    """Collects printed text into the running cell's outputs, keeping its order relative to images and tables."""

    def __init__(self, kernel, name):
        self.kernel, self.name = kernel, name

    def writable(self):
        return True

    def write(self, text):
        if text:
            self.kernel._add("stderr" if self.name == "stderr" else "text", text)
        return len(text)

    def flush(self):
        pass


def _figure_outputs():
    """Turn every open matplotlib figure into a PNG output, then close them (like Jupyter's inline backend)."""
    plt = sys.modules.get("matplotlib.pyplot")
    if plt is None or _CURRENT is None:
        return
    for number in plt.get_fignums():
        figure = plt.figure(number)
        buffer = io.BytesIO()
        figure.savefig(buffer, format="png", dpi=96, bbox_inches="tight")
        _CURRENT._add("image", base64.b64encode(buffer.getvalue()).decode("ascii"))
    plt.close("all")


def display(*objects, **kwargs):
    """A stand-in for IPython's display(): tables as HTML, SVG as pictures, anything else as its repr."""
    for obj in objects:
        if _CURRENT is not None:
            _CURRENT._show(obj)


class _RichText:
    def __init__(self, data=None, filename=None, url=None, **kwargs):
        if data is None and filename:
            with open(filename, encoding="utf-8") as handle:
                data = handle.read()
        self.data = data or ""


class HTML(_RichText):
    def _repr_html_(self):
        return self.data


class SVG(_RichText):
    def _repr_svg_(self):
        return self.data


class Markdown(_RichText):
    def __repr__(self):
        return self.data


class _IPythonStubFinder:
    """Notebooks sometimes do `from IPython.display import display, HTML`. Pyodide has no IPython, so this finder
    supplies small versions of those, but only when a cell imports IPython: libraries such as matplotlib behave
    differently when they see IPython loaded."""

    def find_spec(self, name, path=None, target=None):
        if name not in ("IPython", "IPython.display"):
            return None
        import importlib.machinery
        return importlib.machinery.ModuleSpec(name, self, is_package=(name == "IPython"))

    def create_module(self, spec):
        module = types.ModuleType(spec.name)
        if spec.name == "IPython":
            module.get_ipython = lambda: None
            module.version_info = (8, 0, 0)
            module.__version__ = "8.0.0 (mobile stand-in)"
            module.display = display
        else:
            for name, value in {"display": display, "HTML": HTML, "SVG": SVG, "Markdown": Markdown}.items():
                setattr(module, name, value)
        return module

    def exec_module(self, module):
        pass


def _install_ipython_stub():
    try:
        import IPython  # noqa: F401  (a real IPython, if this Python has one)
        return
    except ImportError:
        pass
    if not any(isinstance(f, _IPythonStubFinder) for f in sys.meta_path):
        sys.meta_path.append(_IPythonStubFinder())


# ---------------------------------------------------------------------------
# subprocess emulation: a browser can't start programs, but it can run Python ones in this same interpreter
# ---------------------------------------------------------------------------
_real_run = subprocess.run
_real_popen = subprocess.Popen


class NotOnMobile(RuntimeError):
    """Raised for things a web browser can't do (start other programs, servers, databases)."""


def _is_python(program):
    name = os.path.basename(str(program)).lower()
    return str(program) == sys.executable or name.startswith("python")


_LIBRARY_FOLDERS = ("/lib/", "/home/pyodide/pylib/", "/home/pyodide/mobile/")


def _is_user_module(module):
    filename = getattr(module, "__file__", None)
    if not filename:
        paths = list(getattr(module, "__path__", []) or [])
        filename = paths[0] if paths else None
    return bool(filename) and not str(filename).startswith(_LIBRARY_FOLDERS)


def _run_python_in_process(args, cwd=None, env=None, input=None):
    """Run `python <args>` inside this interpreter. Returns (returncode, stdout, stderr)."""
    args = [str(a) for a in args]
    saved = (list(sys.argv), os.getcwd(), list(sys.path), set(sys.modules), dict(os.environ),
             sys.stdout, sys.stderr, sys.stdin, sys.dont_write_bytecode)
    out, err = io.StringIO(), io.StringIO()
    code = 0
    importlib.invalidate_caches()   # a real new process would see files the notebook just wrote
    # A new process starts without the notebook's own modules: set them aside and put them back afterwards.
    stashed = {name: module for name, module in sys.modules.items() if _is_user_module(module)}
    for name in stashed:
        del sys.modules[name]
    try:
        if cwd:
            os.chdir(cwd)
        if env:
            os.environ.clear()
            os.environ.update({k: str(v) for k, v in env.items()})
        sys.stdout, sys.stderr = out, err
        sys.stdin = io.StringIO(input or "")
        for entry in reversed([p for p in os.environ.get("PYTHONPATH", "").split(os.pathsep) if p]):
            sys.path.insert(0, os.path.abspath(entry))
        options = []
        while args and args[0] in ("-I", "-B", "-u", "-q", "-E", "-s"):
            options.append(args.pop(0))
        if not args:
            raise NotOnMobile("An interactive Python prompt can't run here")
        if args[0] == "-m":
            sys.argv = [args[1], *args[2:]]
            sys.path.insert(0, os.getcwd())
            runpy.run_module(args[1], run_name="__main__", alter_sys=True)
        elif args[0] == "-c":
            sys.argv = ["-c", *args[2:]]
            sys.path.insert(0, os.getcwd())
            exec(compile(args[1], "<string>", "exec"), {"__name__": "__main__"})
        else:
            script = os.path.abspath(args[0])
            sys.argv = [args[0], *args[1:]]
            sys.path.insert(0, os.path.dirname(script))
            runpy.run_path(script, run_name="__main__")
    except SystemExit as exit_:
        if exit_.code is None:
            code = 0
        elif isinstance(exit_.code, int):
            code = exit_.code
        else:
            print(exit_.code, file=err)
            code = 1
    except NotOnMobile:
        raise
    except BaseException:
        traceback.print_exc(file=err)
        code = 1
    finally:
        (argv, old_cwd, path, modules, environ, stdout, stderr, stdin, nobytecode) = saved
        sys.argv[:] = argv
        os.chdir(old_cwd)
        sys.path[:] = path
        for name in set(sys.modules) - modules:
            # Forget the program's own modules, as a new process would. Library modules stay loaded: compiled ones
            # such as NumPy can't be loaded twice in one process.
            if _is_user_module(sys.modules.get(name)):
                del sys.modules[name]
        for name in [n for n, m in sys.modules.items() if _is_user_module(m)]:
            del sys.modules[name]
        sys.modules.update(stashed)
        os.environ.clear()
        os.environ.update(environ)
        sys.stdout, sys.stderr, sys.stdin = stdout, stderr, stdin
        sys.dont_write_bytecode = nobytecode
    return code, out.getvalue(), err.getvalue()


def _fake_run(args, *more, cwd=None, env=None, input=None, capture_output=False, stdout=None, stderr=None,
              text=None, encoding=None, errors=None, universal_newlines=None, check=False, timeout=None,
              shell=False, **kwargs):
    if isinstance(args, (str, bytes)):
        raise NotOnMobile("Running shell commands needs a computer: this cell can't run on a phone")
    args = list(args)
    if not args or not _is_python(args[0]):
        program = os.path.basename(str(args[0])) if args else "a program"
        raise NotOnMobile(f"This cell starts another program ({program}), which a phone's browser can't do. "
                          "Run this notebook on a computer.")
    as_text = bool(text or encoding or errors or universal_newlines)
    if isinstance(input, bytes):
        input = input.decode("utf-8")
    code, out, err = _run_python_in_process(args[1:], cwd=cwd, env=env, input=input)
    capture_out = capture_output or stdout == subprocess.PIPE
    capture_err = capture_output or stderr == subprocess.PIPE
    if stderr == subprocess.STDOUT:
        out, err, capture_err = out + err, "", False
    if not capture_out and out:
        sys.stdout.write(out)
    if not capture_err and err:
        sys.stderr.write(err)
    convert = (lambda s: s) if as_text else (lambda s: s.encode("utf-8"))
    result = subprocess.CompletedProcess(args, code, convert(out) if capture_out else None,
                                         convert(err) if capture_err else None)
    if check and code != 0:
        raise subprocess.CalledProcessError(code, args, result.stdout, result.stderr)
    return result


def _fake_popen(*args, **kwargs):
    raise NotOnMobile("This cell starts a background program or server, which a phone's browser can't do. "
                      "Run this notebook on a computer.")


def _fake_check_output(args, **kwargs):
    kwargs.setdefault("stdout", subprocess.PIPE)
    return _fake_run(args, check=True, **kwargs).stdout


subprocess.run = _fake_run
subprocess.Popen = _fake_popen
subprocess.check_output = _fake_check_output
subprocess.call = lambda args, **kwargs: _fake_run(args, **kwargs).returncode
subprocess.check_call = lambda args, **kwargs: _fake_run(args, check=True, **kwargs).returncode


# ---------------------------------------------------------------------------
# The kernel
# ---------------------------------------------------------------------------
class Kernel:
    def __init__(self, cwd):
        self.cwd = cwd
        self.ns = {"__name__": "__main__", "__builtins__": __builtins__, "display": display}
        self.count = 0
        self.outputs = []
        os.makedirs(cwd, exist_ok=True)

    def _add(self, kind, data):
        if kind in ("text", "stderr") and self.outputs and self.outputs[-1]["type"] == kind:
            self.outputs[-1]["data"] += data
        else:
            self.outputs.append({"type": kind, "data": data})

    def _show(self, value):
        if value is None:
            return
        module = type(value).__module__ or ""
        if module.startswith("matplotlib"):      # e.g. the Axes a plot call returns: Jupyter shows the figure
            self._add("text", repr(value) + "\n")
            _figure_outputs()
            return
        for method, kind in (("_repr_html_", "html"), ("_repr_svg_", "svg")):
            render = getattr(value, method, None)
            if callable(render):
                try:
                    data = render()
                except Exception:
                    data = None
                if data:
                    self._add(kind, data)
                    return
        self._add("text", repr(value) + "\n")

    def run(self, source):
        global _CURRENT
        _CURRENT = self
        self.count += 1
        self.outputs = []
        error = None
        filename = f"<cell {self.count}>"
        linecache.cache[filename] = (len(source), None, source.splitlines(True), filename)   # for tracebacks and inspect
        old_cwd = os.getcwd()
        os.chdir(self.cwd)
        importlib.invalidate_caches()
        old_streams = sys.stdout, sys.stderr
        sys.stdout, sys.stderr = _Stream(self, "stdout"), _Stream(self, "stderr")
        try:
            tree = ast.parse(source, filename)
            last = None
            if tree.body and isinstance(tree.body[-1], ast.Expr):
                last = ast.Expression(tree.body.pop().value)
            exec(compile(tree, filename, "exec"), self.ns)
            if last is not None:
                value = eval(compile(last, filename, "eval"), self.ns)
                if value is not None:
                    self.ns["_"] = value
                    self._show(value)
            _figure_outputs()
        except BaseException as exc:   # KeyboardInterrupt and SystemExit included: a notebook keeps going
            _figure_outputs()
            frames = traceback.extract_tb(exc.__traceback__)
            frames = [f for f in frames if not f.filename.endswith("runner.py")]
            error = {
                "ename": type(exc).__name__,
                "evalue": str(exc),
                "traceback": "".join(traceback.format_list(frames)) + "".join(traceback.format_exception_only(exc)),
                "not_on_mobile": isinstance(exc, NotOnMobile),
            }
        finally:
            sys.stdout, sys.stderr = old_streams
            try:
                os.chdir(old_cwd)
            except OSError:
                pass
            _CURRENT = None
        return json.dumps({"outputs": self.outputs, "error": error})



_BACKEND = """# A matplotlib backend for the mobile app: draws with Agg, and plt.show() sends the figures to the cell's output.
from matplotlib.backends.backend_agg import FigureCanvasAgg as FigureCanvas


def show(*args, **kwargs):
    import runner
    runner._figure_outputs()
"""


def new_kernel(cwd):
    _install_ipython_stub()
    folder = os.path.dirname(os.path.abspath(__file__))
    backend = os.path.join(folder, "mobile_inline_backend.py")
    if not os.path.exists(backend):
        with open(backend, "w", encoding="utf-8") as handle:
            handle.write(_BACKEND)
    if folder not in sys.path:
        sys.path.append(folder)
    return Kernel(cwd)
