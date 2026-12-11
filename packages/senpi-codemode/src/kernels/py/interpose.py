"""Install Python API interposition before the first user statement.

Originals and grants live in this initializer's closure, never in an importable
registry. This enforces ordinary APIs, not adversarial Python introspection.
"""
import builtins
import _imp
import _thread
from collections.abc import MutableMapping, MutableSequence
import contextvars
import contextlib
import glob
import importlib
import importlib.machinery
import importlib.resources
import importlib.util
import io
import _io
import os
import pathlib
import pkgutil
import shlex
import shutil
import sqlite3
import subprocess
import sys
import types
import weakref
import zipfile
from typing import Callable

__builtins__ = vars(builtins).copy()

pty = importlib.import_module("pty") if os.name == "posix" else None

_identity_path = os.path.join(os.path.dirname(__file__), "path_identity.py")
_identity_namespace = {"__builtins__": __builtins__, "__file__": _identity_path}
with open(_identity_path, "rb") as _identity_source:
    exec(compile(_identity_source.read(), _identity_path, "exec"), _identity_namespace)
create_identity = _identity_namespace["create_identity"]

_sqlite_uri_path = os.path.join(os.path.dirname(__file__), "sqlite_uri.py")
_sqlite_uri_namespace = {"__builtins__": __builtins__, "__file__": _sqlite_uri_path}
with open(_sqlite_uri_path, "rb") as _sqlite_uri_source:
    exec(compile(_sqlite_uri_source.read(), _sqlite_uri_path, "exec"), _sqlite_uri_namespace)
parse_sqlite_uri = _sqlite_uri_namespace["parse_sqlite_uri"]


def _load_private(name):
    path = os.path.join(os.path.dirname(__file__), name)
    namespace = {"__builtins__": __builtins__, "__file__": path}
    with open(path, "rb") as source:
        exec(compile(source.read(), path, "exec"), namespace)
    return namespace


_exact = _load_private("exact_arguments.py")
_region = _load_private("trusted_region.py")
create_trusted_region, trusted_codes = _region["create_trusted_region"], _region["trusted_codes"]
create_program_lookup = _load_private("program_path.py")["create_program_lookup"]
create_registry_ledger = _load_private("registry_ledger.py")["create_registry_ledger"]
# senpi#4507: what the layer's own guarded paths import on first use, made before the registry ledger is taken.
# Measured under enforcement with an import audit hook on every guarded path: only importlib.resources.files imports
# (importlib.readers, and from 3.13 importlib.resources._adapters, which _common.from_package defers until first
# use); _posixsubprocess is subprocess's own fork_exec, loaded with it and held as subprocess._fork_exec.
FIRST_USE_IMPORTS = (
    "importlib.readers",
    *(("importlib.resources._adapters",) if sys.version_info >= (3, 13) else ()),
    *(("_posixsubprocess",) if os.name == "posix" else ()),
)


def install(check, enforcing, refuse, tamper, runtime, outer_layer=None):
    identity = create_identity(runtime)
    exact_path, exact_text, exact_int, exact_flag = (_exact[name] for name in (
        "exact_path", "exact_text", "exact_int", "exact_flag"))
    exact_command, exact_paths, exact_file_actions = (_exact[name] for name in (
        "exact_command", "exact_paths", "exact_file_actions"))
    exact_environment, exact_handle, exact_descriptors = (_exact[name] for name in (
        "exact_environment", "exact_handle", "exact_descriptors"))
    # senpi#6592 class 4: a relative path and a spawned program resolve against the working directory, so another
    # thread may not change it between the check and the run. os.chdir/fchdir take this lock; an enforced operation
    # holds it from the check until its original returns.
    cwd_lock = _thread.RLock()
    # senpi#6592 class 1: the implementations allowed to run authorized are captured now, before any wrapper replaces
    # them; their bindings are recorded at the end of install, once every wrapper is in place.
    region_roots = [subprocess, os, importlib.import_module(os.name), sys.modules["importlib._bootstrap_external"]]
    if pty is not None:
        region_roots.append(pty)
    region_codes = trusted_codes(region_roots)
    region = {}
    # Private dependency references are captured before cell code can rebind modules.
    fsdecode, fspath, PathLike, getcwd = os.fsdecode, os.fspath, os.PathLike, os.getcwd
    join_path, dirname, basename, isabs = os.path.join, os.path.dirname, os.path.basename, os.path.isabs
    encode_utf8 = str.encode
    O_WRONLY, O_RDWR, O_CREAT, O_TRUNC = os.O_WRONLY, os.O_RDWR, os.O_CREAT, os.O_TRUNC
    platform_name, environment_get = os.name, os.environ.get
    quote = shlex.quote
    def join_command(args):
        return " ".join(quote(arg) for arg in args)
    getframe = sys._getframe
    resolve_name = importlib.util.resolve_name
    reference, UnsupportedOperation = weakref.ref, io.UnsupportedOperation
    DatabaseError = sqlite3.DatabaseError
    SQLITE_ATTACH, SQLITE_DENY, SQLITE_OK = sqlite3.SQLITE_ATTACH, sqlite3.SQLITE_DENY, sqlite3.SQLITE_OK
    native = importlib.import_module(os.name)
    os_originals = dict(vars(os))
    module_getattribute = types.ModuleType.__getattribute__
    mapping_proxy = types.MappingProxyType
    # Python helpers also resolve globals in their defining module. Freeze those
    # dictionaries, including os.path's fspath dependency, not just their names.
    function_type = types.FunctionType
    path_os = types.SimpleNamespace(fspath=fspath)
    def capture(function, **dependencies):
        function = getattr(function, "__wrapped__", function)
        # A C builtin (Windows ntpath.isfile is nt._path_isfile since Python 3.12) reads no module globals, so there
        # is nothing to freeze, and it has no __code__ to rebind.
        if not isinstance(function, function_type):
            return function
        captured = function_type(function.__code__, {**function.__globals__, "__builtins__": __builtins__, **dependencies},
                                 function.__name__, function.__defaults__, function.__closure__)
        captured.__kwdefaults__ = function.__kwdefaults__
        return captured
    fsdecode = capture(fsdecode, fspath=fspath)
    join_path = capture(join_path, os=path_os)
    dirname = capture(dirname, os=path_os)
    basename = capture(basename, os=path_os)
    isabs = capture(isabs, os=path_os)
    quote = capture(quote)
    resolve_name = capture(resolve_name)
    lookup_program = create_program_lookup(
        os.get_exec_path, fsdecode, join_path, isabs, capture(os.path.isfile, os=types.SimpleNamespace(stat=os.stat)),
        tuple(separator for separator in (os.sep, os.altsep) if separator), getcwd)
    grants = {}
    modules = sys.modules
    # The interpreter's own registries, never replaced: CPython's C-level import
    # (PyImport_Import) reads the interpreter's module dict rather than the
    # sys.modules attribute, so any substitute silently diverges from it and
    # modules first imported afterwards become invisible to C importers.
    # Captured here, before anything can reach a decision point, so every
    # enforced decision can re-verify them.
    meta_path, path_hooks = sys.meta_path, sys.path_hooks
    internal = contextvars.ContextVar("senpi_operation_internal", default=False)
    engine_modules = frozenset(id(module) for module in sys.modules.values())
    import_codes = frozenset(
        function.__code__
        for module in (sys.modules["importlib._bootstrap"], sys.modules["importlib._bootstrap_external"])
        for function in vars(module).values() if isinstance(function, types.FunctionType)
    )
    for name in FIRST_USE_IMPORTS:
        importlib.import_module(name)
    registry_tampering, registry_settle = create_registry_ledger(
        sys, sys.modules["importlib._bootstrap"], _thread.allocate_lock)
    original_import = builtins.__import__
    original_import_module = importlib.import_module
    original_close = os.close
    original_open = builtins.open

    def shielding():
        # An authorized implementation's own operations are not checked again, but only when its own code performs
        # them with the helpers it had at install (trusted_region.py); cell code running inside the region is checked.
        if internal.get() and "honors" in region and region["honors"]():
            return False
        if enforcing():
            return True
        registry_settle()
        return False

    def active():
        # Each enforced decision re-verifies the registries (registry_ledger.py): they must still be the interpreter's
        # own objects, the hooks holding their captured entries, the module dict exactly what the import machinery made
        # it, and the recording load the one the interpreter calls. Cells reach them only through the views below,
        # which refuse; this also refuses the decision when a reference obtained past those views (a base descriptor
        # such as types.ModuleType.__getattribute__) was used to tamper with one, so no checked operation proceeds on a
        # changed registry. A module-entry mismatch refuses while it stands and the registry decides again once restored
        # to the ledger by identity; tampering with the recording load or the hook lists latches once a decision
        # detects it. A change made and undone between two decisions is not observed.
        if not shielding():
            return False
        change = registry_tampering()
        if change is not None:
            tamper(*change)
        return True

    def path_input(requested):
        # The written spelling travels byte-for-byte and the executed spelling is the string the OS
        # receives: the cwd-joined form of a relative path, never lexically collapsed.
        # The captured native canonicalizer supplies the same versioned identity as JS.
        try:
            encode_utf8(requested, "utf-8")
        except UnicodeEncodeError:
            refuse("operation cannot be checked")
        executed = requested if isabs(requested) else join_path(getcwd(), requested)
        return {"path": requested, "executedPath": executed, **identity(executed)}

    def check_path(tool, target, dir_fd=None):
        # `target` and `dir_fd` are exact values (exact_arguments.py), the ones the original will receive.
        if isinstance(target, int):
            if tool == "ls":
                resource(target, "read")
                check("ls", path_input(grants[target][0]))
            else:
                resource(target, tool)
            return
        requested = fsdecode(target)
        if dir_fd is not None:
            # Relative dir-fd resolution cannot be attributed without a recorded directory.
            resource(dir_fd, "read")
            requested = join_path(grants[dir_fd][0], requested)
        check(tool, path_input(requested))

    def path_call(tool, path, *, dir_fd=None):
        # Converts the argument once, checks that value and returns it for the original (senpi#6592 class 2).
        target = exact_path(path)
        check_path(tool, target, None if dir_fd is None else exact_int(dir_fd))
        return target

    def resource(fd, mode):
        if not active():
            return
        grant = grants.get(fd)
        handle = grant[2]() if grant is not None and len(grant) > 2 else None
        live = grant is not None and (len(grant) == 2 or (handle is not None and not handle.closed))
        if grant is None or not live or mode not in grant[1]:
            refuse(f"ungranted descriptor {fd} for {mode}")

    def modes(mode):
        if isinstance(mode, int):
            access = mode & (O_WRONLY | O_RDWR)
            return ("read", "write") if access == O_RDWR else (("write",) if access == O_WRONLY else ("read",))
        return ("read", "write") if "+" in mode else (("read",) if mode.startswith("r") else ("write",))

    def required_modes(mode):
        required = modes(mode)
        if isinstance(mode, int) and mode & (O_CREAT | O_TRUNC) and "write" not in required:
            required = (*required, "write")
        return required

    def opening(path, mode, dir_fd=None):
        # The mode is judged from an exact str or int, never through the cell's object (senpi#6592 class 3), and the
        # path is converted once; both exact values go to the original.
        mode = exact_int(mode) if isinstance(mode, int) else exact_text(mode)
        target = exact_path(path)
        if active():
            for operation in required_modes(mode):
                check_path(operation, target, dir_fd)
        return target, mode, modes(mode)

    class File:
        """Retains the file interface while checking retained handles after revocation."""
        def __init__(self, value, allowed):
            self._value = value
            self._allowed = allowed
            try:
                self._fd = value.fileno()
            except UnsupportedOperation:
                self._fd = None
        def _grant(self, mode):
            if active():
                if mode not in self._allowed:
                    refuse(f"ungranted stream mode {mode}")
                if self._fd is not None:
                    resource(self._fd, mode)
        def __getattr__(self, name):
            value = getattr(self._value, name)
            if name in ("read", "read1", "readall", "readinto", "readinto1", "readline", "readlines", "peek",
                        "write", "writelines", "truncate"):
                def operation(*args, **kwargs):
                    mode = "read" if name.startswith("read") or name == "peek" else "write"
                    self._grant(mode)
                    return value(*args, **kwargs)
                return operation
            return value
        def __enter__(self):
            self._value.__enter__()
            return self
        def __exit__(self, *args):
            was_open = not self._value.closed
            try:
                return self._value.__exit__(*args)
            finally:
                if was_open:
                    grants.pop(self._fd, None)
        def __iter__(self):
            return self
        def __next__(self):
            self._grant("read")
            return next(self._value)
        def close(self):
            if not self._value.closed:
                grants.pop(self._fd, None)
            return self._value.close()

    def wrap_open(original):
        def opened(file, mode="r", *args, **kwargs):
            if not active() and not internal.get():
                return original(file, mode, *args, **kwargs)
            with cwd_lock:
                target, mode, allowed = opening(file, mode)
                value = original(target, mode, *args, **kwargs)
            fd = value.fileno()
            grants[fd] = (fsdecode(target) if not isinstance(target, int) else grants.get(target, ("", ()))[0],
                          allowed, reference(value))
            # Zero-deny sessions receive the exact original object.
            if not active():
                return value
            wrapped = File(value, allowed)
            return wrapped
        return opened

    builtins.open = wrap_open(original_open)
    io.open = wrap_open(io.open)
    # Remain subclassable without putting the unguarded constructor in our MRO.
    original_fileio = io.FileIO
    class FileIO(File, io.RawIOBase):
        def __init__(self, file, mode="r", closefd=True, opener=None):
            if active():
                with cwd_lock:
                    file, mode, allowed = opening(file, mode)
                    value = original_fileio(file, mode, closefd, opener)
            else:
                allowed = modes(mode)
                value = original_fileio(file, mode, closefd, opener)
            File.__init__(self, value, allowed)
            grants[value.fileno()] = (fsdecode(fspath(file)) if not isinstance(file, int) else "", allowed,
                                      reference(value))
        @property
        def closed(self):
            return self._value.closed
    for name in ("read", "readall", "readinto", "readline", "readlines", "write", "writelines", "truncate",
                 "seek", "tell", "fileno", "flush", "isatty", "readable", "writable", "seekable"):
        def fileio_method(name):
            def wrapped(self, *args, **kwargs):
                return File.__getattr__(self, name)(*args, **kwargs)
            return wrapped
        setattr(FileIO, name, fileio_method(name))
    io.FileIO = _io.FileIO = FileIO
    _io.open = builtins.open

    original_os_open = os.open
    def os_open(path, flags, mode=0o777, *, dir_fd=None):
        if not active() and not internal.get():
            return original_os_open(path, flags, mode, dir_fd=dir_fd)
        dir_fd = None if dir_fd is None else exact_int(dir_fd)
        with cwd_lock:
            target, flags, allowed = opening(path, flags, dir_fd)
            fd = original_os_open(target, flags, exact_int(mode), dir_fd=dir_fd)
        grants[fd] = (fsdecode(target), allowed)
        return fd
    os.open = os_open
    def close(fd):
        grants.pop(fd, None)
        return original_close(fd)
    os.close = close
    for name, grant in (("read", "read"), ("write", "write"), ("readv", "read"), ("writev", "write"),
                        ("pread", "read"), ("pwrite", "write"), ("ftruncate", "write")):
        if not hasattr(os, name):
            continue
        def fd_method(original, grant):
            def wrapped(fd, *args, **kwargs):
                if active():
                    fd = exact_int(fd)
                resource(fd, grant)
                return original(fd, *args, **kwargs)
            return wrapped
        setattr(os, name, fd_method(getattr(os, name), grant))
    original_fdopen = os.fdopen
    def fdopen(fd, *args, **kwargs):
        if not active():
            return original_fdopen(fd, *args, **kwargs)
        fd = exact_int(fd)
        mode = exact_text(args[0] if args else kwargs.get("mode", "r"))
        if args:
            args = (mode, *args[1:])
        else:
            kwargs["mode"] = mode
        for grant in modes(mode):
            resource(fd, grant)
        return original_fdopen(fd, *args, **kwargs)
    os.fdopen = fdopen

    path_class = type(pathlib.Path("."))
    def wrap_paths(owner, name, operations):
        original = getattr(owner, name)
        # A path method's `self` runs as a fresh concrete path of the checked string, never the cell's own object.
        rebuild = path_class if owner is pathlib.Path else (lambda target: target)
        def wrapped(*args, **kwargs):
            if not active():
                return original(*args, **kwargs)
            args = list(args)
            with cwd_lock:
                for index, key, tool in operations:
                    dir_key = ("src_dir_fd" if index == 0 and len(operations) > 1
                               else "dst_dir_fd" if index == 1 else "dir_fd")
                    if kwargs.get(dir_key) is not None:
                        kwargs[dir_key] = exact_int(kwargs[dir_key])
                    if len(args) > index:
                        args[index] = rebuild(path_call(tool, args[index], dir_fd=kwargs.get(dir_key)))
                    else:
                        kwargs[key] = rebuild(path_call(tool, kwargs[key], dir_fd=kwargs.get(dir_key)))
                return original(*args, **kwargs)
        setattr(owner, name, wrapped)

    for name in ("remove", "unlink", "rmdir", "mkdir", "makedirs", "chmod", "truncate",
                 "mkfifo", "mknod", "utime", "chown", "lchown", "lchmod", "chflags", "lchflags",
                 "setxattr", "removexattr"):
        if hasattr(os, name):
            wrap_paths(os, name, [(0, "path", "write")])
    for name in ("rename", "replace", "link"):
        wrap_paths(os, name, [(0, "src", "write"), (1, "dst", "write")])
    wrap_paths(os, "symlink", [(1, "dst", "write")])
    for name in ("listdir", "scandir", "walk"):
        original = getattr(os, name)
        def listing(original):
            def wrapped(path=".", *args, **kwargs):
                if not active():
                    return original(path, *args, **kwargs)
                with cwd_lock:
                    return original(path_call("ls", path), *args, **kwargs)
            return wrapped
        setattr(os, name, listing(original))
    for name in ("copyfile", "copy", "copy2", "copymode", "copystat", "copytree"):
        wrap_paths(shutil, name, [(0, "src", "read"), (1, "dst", "write")])
    wrap_paths(shutil, "move", [(0, "src", "write"), (1, "dst", "write")])
    wrap_paths(shutil, "rmtree", [(0, "path", "write")])
    for name in ("glob", "iglob"):
        original = getattr(glob, name)
        def globbing(original):
            def wrapped(pathname, *args, **kwargs):
                if not active():
                    return original(pathname, *args, **kwargs)
                with cwd_lock:
                    pathname = exact_path(pathname)
                    prefix = fsdecode(pathname)
                    for wildcard in ("*", "?", "["):
                        prefix = prefix.split(wildcard, 1)[0]
                    root = dirname(prefix) or "."
                    if kwargs.get("root_dir"):
                        kwargs["root_dir"] = exact_path(kwargs["root_dir"])
                        root = join_path(fsdecode(kwargs["root_dir"]), root)
                    if kwargs.get("dir_fd") is not None:
                        kwargs["dir_fd"] = exact_int(kwargs["dir_fd"])
                    path_call("ls", root, dir_fd=kwargs.get("dir_fd"))
                    return original(pathname, *args, **kwargs)
            return wrapped
        setattr(glob, name, globbing(original))
    for name in ("iterdir", "glob", "rglob"):
        wrap_paths(pathlib.Path, name, [(0, "self", "ls")])
    wrap_paths(pathlib.Path, "touch", [(0, "self", "write")])
    # pathlib delegates its remaining APIs to the patched io/os functions.

    def shell_command(args, shell=False, executable=None):
        if shell:
            selected_shell = executable or (environment_get("COMSPEC", "cmd.exe") if platform_name == "nt" else "/bin/sh")
            if basename(fsdecode(selected_shell)) not in ("sh", "bash", "zsh", "dash"):
                refuse("unsupported shell")
            # POSIX Popen passes sequence[0] as the -c program, the rest as shell arguments.
            return fsdecode(args if isinstance(args, (str, bytes)) else args[0])
        argv = [args] if isinstance(args, (str, bytes, PathLike)) else list(args)
        if executable is not None:
            argv[0] = executable
        return join_command([fsdecode(fspath(arg)) for arg in argv])

    def perform(original, args, kwargs):
        # Trusted implementation internals (fork/exec in os.spawn, pty, Popen) have already been authorized. Their
        # helpers must still be the ones captured at install, and only their own code runs unchecked here.
        region["verify"]()
        scope = internal.set(True)
        try:
            return original(*args, **kwargs)
        finally:
            internal.reset(scope)

    def user_callback(callback, pipe_reader=False):
        def wrapped(*args, **kwargs):
            scope = internal.set(False)
            fd = args[0] if pipe_reader else None
            prior = grants.get(fd)
            if pipe_reader:
                grants[fd] = ("<pty>", ("read",))
            try:
                return callback(*args, **kwargs)
            finally:
                if pipe_reader:
                    if prior is None:
                        grants.pop(fd, None)
                    else:
                        grants[fd] = prior
                internal.reset(scope)
        return wrapped

    def popen_program(bound):
        # Pins the program a PATH lookup finds (program_path.py) and returns the executable the host is shown.
        executable, args = bound["executable"], bound["args"]
        if executable is not None:
            program = executable
        elif bound["shell"]:
            return None
        else:
            program = args if isinstance(args, (str, bytes)) else args[0] if args else None
            if program is None:
                return None
        found, checked = lookup_program(program, bound["env"], bound["cwd"])
        if bound["shell"] and checked is not program:
            refuse("unsupported shell")
        bound["executable"] = found
        return executable if checked is program else checked

    original_popen_init = subprocess.Popen.__init__
    bind_popen = _exact["popen_binder"](original_popen_init)
    def popen_init(self, *args, **kwargs):
        if not active():
            return original_popen_init(self, *args, **kwargs)
        with cwd_lock:
            bound = bind_popen((self, *args), kwargs)
            instance = bound.pop("self")
            bound["args"] = exact_command(bound["args"])
            bound["shell"] = exact_flag(bound["shell"])
            for name in ("executable", "cwd"):
                if bound[name] is not None:
                    bound[name] = exact_path(bound[name])
            # Plain values before the region (senpi#6592 class 1): no method of the cell's environment, standard
            # handles or descriptors runs once the original has started.
            bound["env"] = exact_environment(bound["env"])
            for name in ("stdin", "stdout", "stderr"):
                bound[name] = exact_handle(bound[name])
            bound["pass_fds"] = exact_descriptors(bound["pass_fds"])
            if bound["preexec_fn"] is not None:
                bound["preexec_fn"] = user_callback(bound["preexec_fn"])
            shown = popen_program(bound) if platform_name != "nt" else bound["executable"]
            check("bash", {"command": shell_command(bound["args"], bound["shell"], shown)},
                  fsdecode(bound["cwd"]) if bound["cwd"] is not None else None)
            return perform(original_popen_init, (instance,), bound)
    subprocess.Popen.__init__ = popen_init
    for name in ("system", "popen"):
        original = getattr(os, name)
        def shell(original):
            def wrapped(command, *args, **kwargs):
                if not active():
                    return original(command, *args, **kwargs)
                if platform_name == "nt":
                    refuse("unsupported shell")
                with cwd_lock:
                    command = exact_text(command)
                    check("bash", {"command": fsdecode(command)})
                    return perform(original, (command, *args), kwargs)
            return wrapped
        setattr(os, name, shell(original))
    for name in dir(os):
        if not (name.startswith("exec") or name.startswith("spawn") or name.startswith("posix_spawn")):
            continue
        original = getattr(os, name)
        if not callable(original):
            continue
        def spawning(original, name):
            def wrapped(*args, **kwargs):
                if not active():
                    return original(*args, **kwargs)
                spawn = name.startswith("spawn")
                offset = 1 if spawn else 0
                posix = name.startswith("posix_spawn")
                vector = posix or name[5 if spawn else 4] == "v"
                environment_last = not posix and name.endswith("e")
                searches = "p" in name[len("posix_spawn"):] if posix else "p" in name[5 if spawn else 4:]
                args = list(args)
                with cwd_lock:
                    # Exact copies before the check: the program, every argv element and each file action
                    # (senpi#6592 classes 2 and 4); the original receives these copies.
                    executable = args[offset] = exact_path(args[offset])
                    environment_index = 2 if posix else len(args) - 1 if environment_last else None
                    if environment_index is not None and len(args) > environment_index:
                        args[environment_index] = exact_environment(args[environment_index])
                    shown = executable
                    if searches:
                        # posix_spawnp searches the kernel's own environment, exec*pe/spawn*pe the one passed.
                        args[offset], shown = lookup_program(
                            executable, args[environment_index] if environment_last else None)
                    if vector:
                        argv = args[offset + 1] = exact_paths(args[offset + 1])
                    else:
                        end = len(args) - 1 if environment_last else len(args)
                        argv = exact_paths(args[offset + 1:end])
                        args[offset + 1:end] = argv
                    opened = ()
                    if kwargs.get("file_actions") is not None:
                        kwargs["file_actions"], opened = exact_file_actions(kwargs["file_actions"])
                    check("bash", {"command": shell_command(argv, executable=shown)})
                    for path, flags in opened:
                        for operation in required_modes(flags):
                            check_path(operation, path)
                    return perform(original, tuple(args), kwargs)
            return wrapped
        setattr(os, name, spawning(original, name))
    if pty is not None:
        original_pty_spawn = pty.spawn
        def pty_spawn(argv, *args, **kwargs):
            if not active():
                return original_pty_spawn(argv, *args, **kwargs)
            args = tuple(user_callback(callback, True) for callback in args)
            kwargs = {name: user_callback(callback, True) for name, callback in kwargs.items()}
            with cwd_lock:
                argv = exact_command(argv)
                argv = [argv] if isinstance(argv, (str, bytes)) else argv
                # pty.spawn runs os.execlp(argv[0], *argv): the program the lookup finds is pinned as argv[0].
                shown = None
                if argv:
                    argv[0], shown = lookup_program(argv[0], None)
                check("bash", {"command": shell_command(argv, executable=shown)})
                return perform(original_pty_spawn, (argv, *args), kwargs)
        setattr(pty, "spawn", pty_spawn)

    def forbidden(original, capability):
        def wrapped(*args, **kwargs):
            if active():
                refuse(capability)
            return original(*args, **kwargs)
        return wrapped
    for name in ("fork", "forkpty"):
        if hasattr(os, name):
            setattr(os, name, forbidden(getattr(os, name), f"os.{name}"))
    for name in ("chdir", "fchdir"):
        def changing(original):
            def wrapped(*args, **kwargs):
                with cwd_lock:
                    return original(*args, **kwargs)
            return wrapped
        if hasattr(os, name):
            setattr(os, name, changing(getattr(os, name)))
    importlib.reload = forbidden(importlib.reload, "importlib.reload")
    importlib.machinery.ExtensionFileLoader.create_module = forbidden(
        importlib.machinery.ExtensionFileLoader.create_module, "extension-module loading")
    importlib.machinery.ExtensionFileLoader.exec_module = forbidden(
        importlib.machinery.ExtensionFileLoader.exec_module, "extension-module loading")
    for name in ("create_dynamic", "exec_dynamic", "create_builtin", "exec_builtin"):
        setattr(_imp, name, forbidden(getattr(_imp, name), "extension-module loading"))
    for name in ("create_module", "exec_module"):
        setattr(importlib.machinery.BuiltinImporter, name, staticmethod(forbidden(
            getattr(importlib.machinery.BuiltinImporter, name), "extension-module loading")))
    # os re-exports native builtins; rebinding only os leaves public posix/nt aliases.
    for name, original in os_originals.items():
        wrapped = getattr(os, name)
        if wrapped is not original and getattr(native, name, None) is original:
            setattr(native, name, wrapped)

    for owner in (io, _io):
        original = owner.open_code
        def open_code(original):
            def wrapped(path):
                if active():
                    with cwd_lock:
                        path = path_call("read", path)
                        value = original(path)
                else:
                    value = original(path)
                grants[value.fileno()] = (fsdecode(fspath(path)), ("read",), reference(value))
                return File(value, ("read",)) if active() else value
            return wrapped
        setattr(owner, "open_code", open_code(original))
    for loader in (importlib.machinery.SourceFileLoader, importlib.machinery.SourcelessFileLoader):
        wrap_paths(loader, "get_data", [(1, "path", "read")])
        original = loader.get_source
        def get_source(original):
            def wrapped(self, fullname):
                if active():
                    path_call("read", self.path)
                return original(self, fullname)
            return wrapped
        setattr(loader, "get_source", get_source(original))
    source_loader = importlib.machinery.SourceFileLoader
    original_set_data = source_loader.set_data
    cache_code = getattr(source_loader, "_cache_bytecode").__code__
    get_code = source_loader.get_code.__code__
    def set_data(self, path, data, *args, **kwargs):
        if getframe(1).f_code is cache_code and getframe(2).f_code is get_code:
            # The engine's optional bytecode cache is not a cell-requested write.
            # A direct call to set_data still crosses the ordinary write gate.
            return perform(original_set_data, (self, path, data, *args), kwargs)
        if active():
            with cwd_lock:
                return original_set_data(self, path_call("write", path), data, *args, **kwargs)
        return original_set_data(self, path, data, *args, **kwargs)
    source_loader.set_data = set_data

    forbidden_modules = frozenset(("ctypes", "_ctypes", "cffi", "_cffi_backend", "_posixsubprocess", "multiprocessing"))
    def inspect_import(name):
        module = modules.get(name)
        forbidden_module = name.split(".", 1)[0] in forbidden_modules
        if not forbidden_module and module is not None and id(module) in engine_modules:
            return
        if not active():
            return
        if forbidden_module:
            refuse(f"import {name}")
        if module is not None:
            path = getattr(module, "__file__", None)
            if path:
                path_call("read", path)
    def importing(name, globals=None, locals=None, fromlist=(), level=0):
        absolute = resolve_name("." * level + name, (globals or {}).get("__package__")) if level else name
        inspect_import(absolute)
        result = original_import(name, globals, locals, fromlist, level)
        # Loader checks protect uncached modules; cache hits need this import-time check.
        inspect_import(absolute)
        for child in fromlist or ():
            if child != "*" and absolute + "." + child in modules:
                inspect_import(absolute + "." + child)
        return result
    builtins.__import__ = importing
    def import_module(name, package=None):
        absolute = resolve_name(name, package) if name.startswith(".") else name
        inspect_import(absolute)
        return original_import_module(name, package)
    importlib.import_module = import_module
    original_pkg_data = pkgutil.get_data
    def pkg_data(package, resource):
        if active():
            module = original_import_module(package)
            if module.__file__ is not None:
                path_call("read", join_path(dirname(module.__file__), resource))
        return original_pkg_data(package, resource)
    pkgutil.get_data = pkg_data
    original_files = importlib.resources.files
    original_as_file = importlib.resources.as_file
    files_parameters = __import__("inspect").signature(original_files).parameters
    class Resource:
        def __init__(self, value):
            self._value = value
        def __getattr__(self, name):
            return getattr(self._value, name)
        def __fspath__(self):
            return fspath(self._value)
        def __truediv__(self, child):
            return self.joinpath(child)
        def joinpath(self, *children):
            return Resource(self._value.joinpath(*children))
        def iterdir(self):
            if active():
                path_call("ls", str(self._value))
            for child in self._value.iterdir():
                yield Resource(child)
        def read_text(self, *args, **kwargs):
            if active():
                path_call("read", str(self._value))
            return self._value.read_text(*args, **kwargs)
        def read_bytes(self):
            if active():
                path_call("read", str(self._value))
            return self._value.read_bytes()
        def open(self, mode="r", *args, **kwargs):
            if not active():
                return self._value.open(mode, *args, **kwargs)
            _, mode, allowed = opening(str(self._value), mode)
            result = self._value.open(mode, *args, **kwargs)
            wrapped = File(result, allowed)
            if wrapped._fd is not None:
                grants[wrapped._fd] = (str(self._value), allowed, reference(result))
            return wrapped
    def files(*args, **kwargs):
        if "anchor" in files_parameters and (args[0] if args else kwargs.get("anchor", kwargs.get("package"))) is None:
            caller = getframe(1).f_globals.get("__name__")
            if args:
                args = (caller, *args[1:])
            else:
                kwargs = {**kwargs, "anchor": caller}
        value = original_files(*args, **kwargs)
        return Resource(value) if active() else value
    @contextlib.contextmanager
    def as_file(path):
        if isinstance(path, Resource):
            if active():
                path_call("read", str(path._value))
            path = path._value
        with original_as_file(path) as result:
            yield result
    importlib.resources.files = files
    importlib.resources.as_file = as_file
    for module_name in ("importlib.resources._common", "importlib.resources._functional", "importlib.resources._legacy"):
        module = sys.modules.get(module_name)
        if module is not None and hasattr(module, "files"):
            setattr(module, "files", files)

    original_connect: Callable[..., sqlite3.Connection] = sqlite3.connect
    original_connection = sqlite3.Connection
    databases = weakref.WeakKeyDictionary()
    sqlite_denied = contextvars.ContextVar("senpi_sqlite_denied", default=False)
    def database_path(database, uri):
        path = fsdecode(fspath(database))
        if path in ("", ":memory:"):
            return None, ()
        modes = ()
        if uri and path.startswith("file:"):
            path, modes = parse_sqlite_uri(path)
            if modes and all(mode == "memory" for mode in modes):
                return None, ()
            if path == ":memory:":
                return None, ()
        read_only = bool(modes) and all(mode == "ro" for mode in modes)
        return path, ("read",) if read_only else ("read", "write")
    def exact_database(database, args, kwargs):
        # The database and its `uri` flag are judged once, from exact values the connection then receives.
        if len(args) > 6:
            args = (*args[:6], exact_flag(args[6]), *args[7:])
        elif "uri" in kwargs:
            kwargs = {**kwargs, "uri": exact_flag(kwargs["uri"])}
        return exact_path(database), args, kwargs
    class Cursor(sqlite3.Cursor):
        pass
    for name in ("execute", "executemany", "executescript", "fetchone", "fetchmany", "fetchall", "__next__"):
        def cursor_method(original):
            def wrapped(self, *args, **kwargs):
                active()
                sqlite_denied.set(False)
                try:
                    return original(self, *args, **kwargs)
                except DatabaseError:
                    if sqlite_denied.get():
                        refuse("SQLite ATTACH")
                    raise
            return wrapped
        setattr(Cursor, name, cursor_method(getattr(sqlite3.Cursor, name)))
    class Connection(original_connection):
        def __init__(self, database, *args, **kwargs):
            if active():
                database, args, kwargs = exact_database(database, args, kwargs)
            uri = kwargs.get("uri", args[6] if len(args) > 6 else False)
            path, allowed = database_path(database, uri)
            with cwd_lock:
                if active() and path is not None:
                    for mode in allowed:
                        path_call(mode, path)
                super().__init__(database, *args, **kwargs)
            databases[self] = path
            self.set_authorizer(None)
        def set_authorizer(self, callback):
            def authorizer(action, *args):
                if active() and action == SQLITE_ATTACH:
                    sqlite_denied.set(True)
                    return SQLITE_DENY
                return SQLITE_OK if callback is None else callback(action, *args)
            return super().set_authorizer(authorizer)
        def cursor(self, factory=None):
            active()
            return super().cursor(factory or Cursor)
        def execute(self, *args, **kwargs):
            return self.cursor().execute(*args, **kwargs)
        def executemany(self, *args, **kwargs):
            return self.cursor().executemany(*args, **kwargs)
        def executescript(self, *args, **kwargs):
            return self.cursor().executescript(*args, **kwargs)
        def enable_load_extension(self, enabled):
            if active() and enabled:
                refuse("SQLite extension loading")
            return super().enable_load_extension(enabled)
        def load_extension(self, *args, **kwargs):
            if active():
                refuse("SQLite extension loading")
            return super().load_extension(*args, **kwargs)
        def backup(self, target, *args, **kwargs):
            if active():
                if target not in databases:
                    refuse("unattributed SQLite target")
                for database, mode in ((self, "read"), (target, "write")):
                    path = databases.get(database)
                    if path is not None:
                        path_call(mode, path)
            return super().backup(target, *args, **kwargs)
        def close(self):
            databases.pop(self, None)
            return super().close()
    def connect(database, *args, **kwargs):
        if not active():
            return original_connect(database, *args, **kwargs)
        database, args, kwargs = exact_database(database, args, kwargs)
        factory = kwargs.get("factory", args[4] if len(args) > 4 else original_connection)
        if factory not in (original_connection, Connection):
            if isinstance(factory, type) and issubclass(factory, Connection):
                pass
            elif isinstance(factory, type) and issubclass(factory, original_connection):
                factory = type("PermissionConnection", (Connection, factory), {})
            else:
                # Preserve SQLite's validation/exception for an invalid factory.
                # Callable factories receive the checked constructor via their usual module binding.
                path, allowed = database_path(database, kwargs.get("uri", args[6] if len(args) > 6 else False))
                if path is not None:
                    for mode in allowed:
                        path_call(mode, path)
                return original_connect(database, *args, **kwargs)
        else:
            factory = Connection
        if len(args) > 4:
            args = (*args[:4], factory, *args[5:])
        else:
            kwargs["factory"] = factory
        return original_connect(database, *args, **kwargs)
    for namespace in (sqlite3, sys.modules["sqlite3.dbapi2"], sys.modules["_sqlite3"]):
        setattr(namespace, "connect", connect)
        setattr(namespace, "Connection", Connection)
        setattr(namespace, "Cursor", Cursor)

    def registry_mutation():
        # Import machinery writes the real registries directly, through the
        # references it reads from an import frame. A cell only ever holds one of
        # the views below, so reaching here means cell code is the writer.
        if active():
            refuse("import registry mutation")
    class Sys(types.ModuleType):
        def __getattribute__(self, name):
            value = module_getattribute(self, name)
            if self is not sys or name not in ("modules", "meta_path", "path_hooks", "__dict__") or not shielding():
                return value
            # Import machinery owns the real registries. Cells get live views
            # which have no dict/list base descriptor capable of mutating them.
            if getframe(1).f_code in import_codes:
                return value
            if name == "__dict__":
                return mapping_proxy({**value, "modules": module_view,
                                      "meta_path": meta_view, "path_hooks": path_view})
            return {"modules": module_view, "meta_path": meta_view, "path_hooks": path_view}[name]
        def __setattr__(self, name, value):
            if self is sys and name in ("modules", "meta_path", "path_hooks") and shielding():
                refuse(f"sys.{name} replacement")
            return super().__setattr__(name, value)
    class ModuleView(MutableMapping[str, object]):
        def __getitem__(self, key):
            return modules[key]
        def __iter__(self):
            return iter(modules)
        def __len__(self):
            return len(modules)
        def __setitem__(self, key, value):
            registry_mutation()
            modules[key] = value
        def __delitem__(self, key):
            registry_mutation()
            del modules[key]
        def copy(self):
            return dict(modules)
    def hook_view(hooks):
        class HookView(MutableSequence[object]):
            def __getitem__(self, key):
                return hooks[key]
            def __len__(self):
                return len(hooks)
            def __setitem__(self, key, value):
                registry_mutation()
                hooks[key] = value
            def __delitem__(self, key):
                registry_mutation()
                del hooks[key]
            def insert(self, index, value):
                registry_mutation()
                hooks.insert(index, value)
        return HookView()
    module_view, meta_view, path_view = ModuleView(), hook_view(meta_path), hook_view(path_hooks)
    setattr(sys, "__class__", Sys)

    # senpi#8460: another senpi layer (the kill guard) wraps the same helpers; it installs here, before the bindings
    # are recorded, so its wrappers are recorded as in force and its frames count as layer code, never as a rebinding.
    layer_codes = [install.__code__]
    if outer_layer is not None:
        layer_codes.append(outer_layer())
    region["honors"], region["verify"] = create_trusted_region(region_roots, region_codes, layer_codes,
                                                                perform.__code__, getframe, refuse)
