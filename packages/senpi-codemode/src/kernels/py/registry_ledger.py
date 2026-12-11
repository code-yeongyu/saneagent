"""The import registries every enforced decision compares against (senpi#4507).

C-level importers read the interpreter's own module dict, so the layer can neither replace nor wrap it: cells reach it
through guarded views, but a base descriptor (types.ModuleType.__getattribute__) still hands out the dict itself. The
ledger is the registry as the import machinery built it, every name and the exact object it maps to. It is taken at
install, after the layer has made the imports its own guarded paths would otherwise make on first use, and only
importlib._bootstrap._find_and_load extends it: every load (IMPORT_NAME, importlib, PyImport_* from C) passes through
it, and a name it is still loading may be present unrecorded. Any other change (a name added outside a load, a
recorded name removed or bound to another object) is tampering. While nothing is enforced a cell may change the
module dict freely, so the dict as it stands then is accepted at the next enforced decision.

Admission rests on the recording load being the one the interpreter calls, so the ledger pins, by identity, what it
runs with: the `_find_and_load` binding and the class of importlib._bootstrap, and the code, defaults, closure contents
and every global or builtin read by each of its functions. The hook lists (sys.meta_path, sys.path_hooks) and the
three sys attributes stay as captured at install, enforced or not. Any of these changes is tampering too. A change to
the module dict or a sys attribute refuses while it stands, so a registry restored to the record by identity decides
again (senpi#4392). A rebound recording load or a changed hook list latches once a decision detects it: it is reported
at every later decision, even once undone, because while it stood the machinery could admit modules the record can no
longer vouch for. A change made and undone between two decisions is not observed. The contents of the ledger's own containers (the record, the
names loading) are trusted like the layer's other private state: reaching them takes the closure introspection the
layer does not defend against (permission-core.md).
"""
import itertools
import operator

_missing = object()
_is = operator.is_
_repeat = itertools.repeat
_raw_getattribute = object.__getattribute__


def _names(code):
    yield from code.co_names
    for constant in code.co_consts:
        if isinstance(constant, type(code)):
            yield from _names(constant)


def create_registry_ledger(sys_module, machinery, allocate_lock):
    """Installs the recording load on `machinery` (importlib._bootstrap) and returns `(tampering, settle)`."""
    registries = tuple((name, _raw_getattribute(sys_module, name)) for name in ("modules", "meta_path", "path_hooks"))
    modules = registries[0][1]
    hooks = tuple((f"sys.{name}", registry, tuple(registry)) for name, registry in registries[1:])
    machinery_type, machinery_namespace = type(machinery), _raw_getattribute(machinery, "__dict__")
    lock = allocate_lock()
    loading = {}
    # Replaced, never mutated, so a reader iterates the one it took while another thread records a load.
    ledger = [dict(modules)]
    stale = [False]
    verdict = []
    attributes, cells, bindings = [], [], []
    original_find_and_load = machinery_namespace["_find_and_load"]

    def find_and_load(name, import_):
        # A name already present is not this load's to record: a cell that put it there first stays found out.
        if type(name) is not str or name in modules:
            return original_find_and_load(name, import_)
        with lock:
            loading[name] = loading.get(name, 0) + 1
        try:
            return original_find_and_load(name, import_)
        finally:
            with lock:
                remaining = loading.pop(name) - 1
                if remaining:
                    loading[name] = remaining
                module = modules.get(name, _missing)
                # A failed load leaves no entry; a recorded name keeps the object it was recorded with.
                if module is not _missing and name not in ledger[0]:
                    ledger[0] = {**ledger[0], name: module}

    def settle():
        stale[0] = True

    def rebound():
        if type(machinery) is not machinery_type or machinery_namespace.get("_find_and_load") is not find_and_load:
            return "importlib._bootstrap._find_and_load"
        for function, attribute, value in attributes:
            if getattr(function, attribute) is not value:
                return f"{function.__name__}.{attribute}"
        for function, cell, value in cells:
            if cell.cell_contents is not value:
                return f"{function.__name__}.__closure__"
        for namespace, name, value in bindings:
            if namespace.get(name, _missing) is not value:
                return name
        return None

    def change():
        for name, registry in registries:
            if _raw_getattribute(sys_module, name) is not registry:
                return ("replaced", f"sys.{name}")
        for label, registry, entries in hooks:
            if len(registry) != len(entries) or not all(map(_is, registry, entries)):
                return ("changed", label)
        name = rebound()
        if name is not None:
            return ("rebound", name)
        if stale[0]:
            with lock:
                ledger[0], stale[0] = dict(modules), False
            return None
        recorded = ledger[0]
        if len(modules) == len(recorded) and all(
                map(_is, map(modules.get, recorded, _repeat(_missing)), recorded.values())):
            return None
        for name, module in recorded.items():
            current = modules.get(name, _missing)
            if current is not module:
                return ("removed" if current is _missing else "replaced", name)
        for name in modules.keys() - recorded.keys():
            if type(name) is not str or name not in loading:
                return ("added", name)
        return None

    def tampering():
        """The first change the import machinery did not make, as `(kind, name)`, or None."""
        if verdict:
            return verdict[0]
        found = change()
        if found is not None and found[0] in ("rebound", "changed"):
            verdict.append(found)
        return found

    functions = (find_and_load, settle, rebound, change, tampering)
    attributes.extend((function, attribute, getattr(function, attribute))
                      for function in functions for attribute in ("__code__", "__defaults__", "__kwdefaults__"))
    cells.extend((function, cell, cell.cell_contents) for function in functions for cell in function.__closure__ or ())
    namespace = find_and_load.__globals__
    builtins_namespace = namespace["__builtins__"]
    names = {name for function in functions for name in _names(function.__code__)}
    bindings.append((namespace, "__builtins__", builtins_namespace))
    bindings.extend((space, name, space.get(name, _missing))
                    for space in (namespace, builtins_namespace) for name in sorted(names))
    machinery_namespace["_find_and_load"] = find_and_load
    return tampering, settle
