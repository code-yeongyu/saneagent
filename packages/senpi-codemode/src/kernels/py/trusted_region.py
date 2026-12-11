"""Which code may run inside an already-authorized operation, and with which helpers (senpi#6592, class 1).

After the host approved a spawn or the engine's own bytecode write, the original implementation runs (subprocess,
os.spawn*, pty, importlib's cache writer) and the operations it performs itself are not checked again. That bypass
is honored only for those implementations: every frame between the guarded primitive and the region's entry, apart
from the permission layer's own, must be one of their code objects, captured at install. Cell code that runs inside
the region (a subclass method, an argument's callback) is checked like any other cell code, and so is everything it
calls, even an implementation entry point such as subprocess.run: the cell frame stays on the stack below it. And because those implementations look their helpers up by name, every
name their code reads is recorded at install and must still be bound to the same object whenever the bypass is
honored; a rebound helper refuses the operation instead of running where the layer treats it as approved.
"""
import types

_FunctionType = types.FunctionType
_ModuleType = types.ModuleType
_CodeType = types.CodeType
_absent = object()
_raw_getattribute = object.__getattribute__


def _namespace(owner):
    # The raw dict: a module whose class guards `__dict__` (the layer's sys) must not run that guard here.
    return _raw_getattribute(owner, "__dict__")


def _codes(code, into):
    into.add(code)
    for constant in code.co_consts:
        if isinstance(constant, _CodeType):
            _codes(constant, into)


def _functions_of(namespace):
    for value in list(namespace.values()):
        if isinstance(value, (staticmethod, classmethod)):
            value = value.__func__
        if isinstance(value, property):
            yield from (accessor for accessor in (value.fget, value.fset, value.fdel) if accessor is not None)
        elif isinstance(value, _FunctionType):
            yield value


def _classes_of(roots):
    return [value for root in roots for value in _namespace(root).values() if isinstance(value, type)]


def trusted_codes(roots):
    """
    The code objects of every function the `roots` modules and their classes hold now. Taken before the layer
    installs a single wrapper, so it names the original implementations, never the layer's replacements.
    """
    codes = set()
    for namespace in [_namespace(owner) for owner in [*roots, *_classes_of(roots)]]:
        for function in _functions_of(namespace):
            _codes(function.__code__, codes)
    return frozenset(codes)


def create_trusted_region(roots, trusted, layer_codes, entry_code, getframe, refuse):
    """
    `trusted` is `trusted_codes(roots)` from before install; `layer_codes` the install code of every senpi layer that
    wraps these helpers (the permission layer's, the kill guard's), whose frames may sit between trusted frames;
    `entry_code` the layer function that enters the region and calls the original. Taken after every layer is
    installed, so the recorded bindings are the ones in force (each layer's wrappers included).
    Returns `honors()`, true when every frame from the guarded primitive back to the region's entry is trusted or layer
    code and nothing trusted code reads was rebound (it refuses on a rebinding), and `verify()`, which refuses on a
    rebinding. A stack without the entry (another thread, a frame chain cut short) is never honored.
    """
    owners = list(roots)
    classes = _classes_of(roots)
    names = frozenset(name for code in trusted for name in code.co_names)
    for root in roots:
        for value in _namespace(root).values():
            if isinstance(value, _ModuleType) and value not in owners:
                owners.append(value)
    builtins_module = __import__("builtins")
    if builtins_module not in owners:
        owners.append(builtins_module)
    layer = set()
    for layer_code in layer_codes:
        _codes(layer_code, layer)
    # Only code-bearing bindings are recorded: a helper rebound to another implementation would run with the bypass,
    # while cell code reached through a rebound data value (a flag, a list) runs in a frame of its own and is checked.
    # Names a root module would resolve as globals are recorded even when absent, so a binding added later (shadowing
    # a builtin) is seen too.
    def code_bearing(value):
        return callable(value) or isinstance(value, _ModuleType) or hasattr(type(value), "__get__")
    snapshot = tuple(
        (namespace, name, namespace.get(name, _absent))
        for owner, is_root in [(owner, owner in roots) for owner in owners] + [(cls, False) for cls in classes]
        for namespace in [_namespace(owner)]
        for name in names
        if (is_root and name not in namespace) or (name in namespace and code_bearing(namespace[name]))
    )
    layer = frozenset(layer)

    def verify():
        for namespace, name, value in snapshot:
            if namespace.get(name, _absent) is not value:
                refuse(f"an authorized implementation's helper was rebound ({name})")

    def honors():
        frame = getframe(1)
        while frame is not None and frame.f_code in layer:
            frame = frame.f_back
        if frame is None or frame.f_code not in trusted:
            return False
        while frame.f_code is not entry_code:
            if frame.f_code not in trusted and frame.f_code not in layer:
                return False
            frame = frame.f_back
            if frame is None:
                return False
        verify()
        return True

    return honors, verify
