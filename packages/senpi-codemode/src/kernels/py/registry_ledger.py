"""The module registry every enforced decision compares against (senpi#4507).

C-level importers read the interpreter's own module dict, so the layer can neither replace nor wrap it: cells reach it
through guarded views, but a base descriptor (types.ModuleType.__getattribute__) still hands out the dict itself. The
ledger is the registry as the import machinery built it, every name and the exact object it maps to. It is taken at
install, after the layer has made the imports its own guarded paths would otherwise make on first use, and only
importlib._bootstrap._find_and_load extends it: every load (IMPORT_NAME, importlib, PyImport_* from C) passes through
it, and a name it is still loading may be present unrecorded. Any other change (a name added outside a load, a
recorded name removed or bound to another object) is tampering. While nothing is enforced a cell may change the
registry freely, so the registry as it stands then is accepted at the next enforced decision.
"""
import itertools
import operator

_missing = object()
_is = operator.is_
_repeat = itertools.repeat


def create_registry_ledger(modules, machinery, allocate_lock):
    """Installs the recording load on `machinery` (importlib._bootstrap) and returns `(tampering, settle)`."""
    lock = allocate_lock()
    loading = {}
    # Replaced, never mutated, so a reader iterates the one it took while another thread records a load.
    ledger = [dict(modules)]
    stale = [False]
    original_find_and_load = machinery._find_and_load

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

    def tampering():
        """The first change the import machinery did not make, as `(kind, name)`, or None."""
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

    machinery._find_and_load = find_and_load
    return tampering, settle
