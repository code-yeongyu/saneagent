"""Exact built-in copies of the arguments a cell passes to a guarded operation (senpi#6592).

Each argument is converted once, by the conversion the primitive itself uses (os.fspath for a path, int's own
index for a descriptor or flags, bool for a flag), to an exact built-in value. That value is what the layer checks
and what the original receives, so an argument object that answers differently the second time, or a subclass whose
methods lie about its contents, is consulted at most once. A list or tuple the cell still holds is copied, so another
thread rewriting it while the host decides changes nothing.
"""
import operator
import os

_fspath = os.fspath
_str_copy = str.__str__
_int_copy = int.__index__
_index = operator.index
_bool = bool
_bytes = bytes
_memoryview = memoryview
_str, _int, _tuple, _list, _dict = str, int, tuple, list, dict
_POSIX_SPAWN_OPEN = getattr(os, "POSIX_SPAWN_OPEN", None)


def exact_text(value):
    """A str or bytes value as an exact str or bytes; anything else is refused as the primitive would."""
    if isinstance(value, _str):
        return _str_copy(value)
    if isinstance(value, _bytes):
        return _bytes(_memoryview(value))
    raise TypeError(f"expected str or bytes, not {type(value).__name__}")


def exact_int(value):
    """An integer argument once through its own __index__, as an exact int."""
    return _int_copy(_index(value))


def exact_flag(value):
    return _bool(value)


def exact_path(value):
    """A path argument once through os.fspath; a descriptor stays an exact int."""
    if isinstance(value, _int):
        return _int_copy(value)
    return exact_text(_fspath(value))


def exact_paths(values):
    """A command line as a fresh list of exact paths, read through the cell's sequence exactly once."""
    return [exact_path(value) for value in _tuple(values)]


def exact_command(args):
    """subprocess' `args`: one program (str, bytes or a path-like) or a sequence of them."""
    if isinstance(args, (_str, _bytes)):
        return exact_text(args)
    if hasattr(args, "__fspath__"):
        return exact_path(args)
    return exact_paths(args)


def exact_environment(environment):
    """
    A spawn's environment as a fresh dict of exact str or bytes, read through the cell's mapping exactly once, so no
    method of the cell's mapping runs once the authorized implementation has started (senpi#6592 class 1).
    """
    if environment is None:
        return None
    return {exact_text(_fspath(key)): exact_text(_fspath(value)) for key, value in _dict(environment).items()}


def exact_handle(handle):
    """A Popen stdin/stdout/stderr as None or an exact descriptor (PIPE, DEVNULL and STDOUT are ints too)."""
    if handle is None:
        return None
    if isinstance(handle, _int):
        return _int_copy(handle)
    return exact_int(handle.fileno())


def exact_descriptors(descriptors):
    """Popen's pass_fds as a fresh tuple of exact descriptors."""
    return _tuple(exact_int(descriptor) for descriptor in _tuple(descriptors))


def exact_file_actions(actions):
    """posix_spawn's file actions as exact tuples, and the (path, flags) of each OPEN action."""
    copied, opened = [], []
    for action in _tuple(actions):
        action = _tuple(action)
        if len(action) == 0:
            raise TypeError("each file_actions element must be a non-empty tuple")
        tag = _int_copy(action[0])
        if tag == _POSIX_SPAWN_OPEN and len(action) == 5:
            path, flags = exact_path(action[2]), _int_copy(action[3])
            copied.append((tag, _int_copy(action[1]), path, flags, _int_copy(action[4])))
            opened.append((path, flags))
        else:
            copied.append((tag, *(_int_copy(item) for item in action[1:])))
    return copied, opened


def popen_binder(function):
    """
    Binds a call of `function` (subprocess.Popen.__init__) to its parameter names from its code object, captured
    once, so no signature helper a cell can rebind is consulted per call. Returns names to values, or raises the
    TypeError the call itself would raise.
    """
    code = function.__code__
    positional = code.co_varnames[:code.co_argcount]
    keyword_only = code.co_varnames[code.co_argcount:code.co_argcount + code.co_kwonlyargcount]
    defaults = function.__defaults__ or ()
    first_default = len(positional) - len(defaults)
    keyword_defaults = dict(function.__kwdefaults__ or {})
    known = frozenset((*positional, *keyword_only))

    def bind(args, kwargs):
        if len(args) > len(positional):
            raise TypeError(f"{function.__qualname__}() takes {len(positional)} positional arguments")
        bound = {}
        for index, value in enumerate(args):
            bound[positional[index]] = value
        for name, value in kwargs.items():
            if name not in known:
                raise TypeError(f"{function.__qualname__}() got an unexpected keyword argument '{name}'")
            if name in bound:
                raise TypeError(f"{function.__qualname__}() got multiple values for argument '{name}'")
            bound[name] = value
        for index, name in enumerate(positional):
            if name not in bound:
                if index < first_default:
                    raise TypeError(f"{function.__qualname__}() missing required argument '{name}'")
                bound[name] = defaults[index - first_default]
        for name in keyword_only:
            if name not in bound:
                bound[name] = keyword_defaults[name]
        return bound

    return bind
