# Python kernel permissions

This is the Python portion of senpi#4309, stacked on the JavaScript permission
core and invoker-authority work. The integrating permission extension supplies
`PythonKernelStartOptions.permissions.state` and `decide`. This PR does not
replace the extension's rule matcher or connect configuration reload events.

## Transport and authority

Each cell and kernel-tool invocation receives a fresh host-minted token.
Python keeps that token in a `ContextVar`, including copied parallel contexts.
The host's existing invocation pump owns callback token lifetime; the existing
cross-session admission check runs before the callback body.

The existing loopback HTTP bridge serves `/permission_check`. This route uses
the invocation capability, not the owner's bridge bearer. Every operation opens
a new connection, sends a random nonce, and requires the same nonce in the reply.
Connect, send, and receive share one two-second deadline. Unknown tokens,
transport failures, invalid replies, host failures, cancellation, and revoked
tokens all refuse. The ordinary authenticated bridge routes are unchanged.
The shared `CellOperation` type adds `read` and `ls`; the JavaScript slot layout
and its state transitions are unchanged.

Python maps a host-owned authority file read-only. The host publishes each
epoch/alive/active word with one aligned eight-byte write, and never reuses a
token offset while its interpreter may retain a context. Wrapped operations
inspect the word before taking the inactive fast path and again after an allow.
No-token contexts consult the kernel word and cannot borrow an enforcing
invocation's authority.
An expired inactive token may continue ordinary background work only while the
kernel word remains alive and inactive. An expired enforcing token, or any dead
kernel word, still refuses. This keeps copied contexts and asyncio tasks working
across cells in sessions without deny rules.

`revokeSessionKernels` marks the words DEAD synchronously and cancels pending
checks before requesting retirement. Admission waits for the existing process
retirement path to observe exit. An abandoned retirement permanently fences
the host session and emits `onRevocationFailed`; the integrating extension must
also fence direct tools on that event.

## Runtime boundary

The prelude loads both permission modules by their own file locations before
user code, including when the prelude is loaded through `runpy`. Captured
originals, the descriptor grants, and the mapping stay in closures. Wrappers
do not publish `__wrapped__` references to originals.
Permission decisions use private copies of classification helpers, constants,
builtins, socket methods, and JSON codecs. Python helpers whose globals contain
dependencies get private globals dictionaries too. Rebinding public stdlib names
cannot change an authority word, forge a reply, or redirect a permission target.
The `posix`/`nt` aliases share the same wrappers as `os`.

Every path request carries `path`, the spelling as written, and
`executedPath`, the string the operating system receives (a relative spelling
joined onto the interpreter's current directory with `os.path.join`, never
lexically collapsed). `path_identity.py` mirrors the JavaScript kernel's
version-1 canonicalizer: native resolution of the deepest existing ancestor,
the same missing-tail and dangling-link rules, Darwin NFC normalization, and
a per-device case-folding probe. It sends `canonical: {v, path, foldCase}` or
the same `unresolvable` error code. The bridge validates the field types; the
permission service retains the shared version check and mount rewrite.
The current canonical keeps identity matching available when the host resolver
cannot start, just as for JavaScript cells.

Native primitives are captured before interposition. Node uses libc realpath
on POSIX; Bun uses descriptor paths on Darwin and Linux. Windows uses libuv's
CreateFileW/GetFinalPathNameByHandleW sequence. Drive-relative and device-namespace
Windows paths, unclassified Win32 errors, unsupported Bun platforms, and native
names that cannot be represented losslessly in UTF-8 omit canonical identity
rather than sending an approximation. They retain the existing host fallback;
no operation is refused merely because local canonical identity is unavailable.
An input spelling that is not valid UTF-8 remains uncheckable under the existing
wire contract.

File modes map to read, write, or both. Descriptor grants record paths and
modes; unknown descriptors and opposite-mode operations refuse. Retained file
objects check authority on use. SQLite connections compose their authorizer
with user authorizers, refuse ATTACH and extension loading, and separately
decide both backup endpoints.

Loader source and resource reads remain subject to read checks. The engine's
bytecode-cache writer is recognized by the original loader code objects in
its call chain, not by a runtime-directory prefix. Direct calls to `set_data`
still request write permission. Memory probes resolve before interposition and
keep their fixed engine I/O private. Under enforcement, exception formatting
reports the real traceback frames without issuing linecache source-file reads.
Engine permission assets are compiled directly from source without a bytecode
cache. Dynamic and builtin extension entry points, including `_imp`, are guarded.
Cells see live mapping/sequence views of import registries while enforcing:
ordinary reads continue, ordinary mutations carry the permission refusal, and
direct `dict`/`list` descriptors reject the views with `TypeError` before any
mutation. The `sys` dictionary view is read-only in that mode.
FileIO remains a subclassable raw-I/O adapter, but its MRO no longer exposes the
unguarded native file constructor.

Ruby and Julia refuse each enforcing cell before posting it to the interpreter,
including queued cells whose policy changed before execution. Inactive cells
retain their existing execution path.

What is checked is what runs (senpi#6592). Each cell argument is converted once,
by the conversion the primitive itself uses (`exact_arguments.py`: `os.fspath`
then an exact `str`/`bytes` copy, `int.__index__`, `bool`), and that exact value
is both checked and passed to the original; an open mode or `os.open` flags are
judged from that exact value. Lists the cell holds (argv, `posix_spawn` file
actions, whose OPEN paths are checked with their flags' modes) are copied before
the host is asked. `os.chdir`/`os.fchdir` take a lock that every enforced
operation holds from its check until its original returns, so a relative path or
a spawned program resolves against the directory that was asked about. An
authorized implementation (Popen, `os.spawn*`, `pty.spawn`, the bytecode writer)
runs its own operations unchecked only when every frame between the guarded
primitive and the region's entry is one of its own code objects (captured before
interposition) or the layer's, and only while every code-bearing name that code
reads is still bound as recorded at install (`trusted_region.py`). The kill guard
wraps the same helpers, so when it is on it installs inside the permission
layer's install, before the bindings are recorded: its wrappers are recorded as
in force and its frames count as layer code (senpi#8460). Cell code
reached inside that region, and everything it calls (an implementation entry
point such as `subprocess.run` included), is checked as usual, and a rebound
helper refuses the operation. A spawn's environment, standard handles and
`pass_fds` are copied to plain values before the region is entered, so none of
their methods runs inside it. On POSIX, a bare program name is looked up once
on the PATH the primitive would use, and that absolute path runs
(`program_path.py`); the host is shown the name the cell wrote while it finds
the same file on the kernel's own PATH, and the found path otherwise. A shell
Popen finds elsewhere on PATH is refused. Windows (`os.name == "nt"`) Popen
does not yet pin that PATH resolution; Windows parity is tracked in #8370.

The PATH pin fixes the pathname, not the file's identity or contents. A file
replaced between the lookup's `isfile`/`X_OK` checks and exec is not caught.
The class-4 working-directory lock stabilizes the directory from check to run;
it does not lock the executable file or prevent another actor from replacing
it. These checks do not provide filesystem-level atomic check-and-exec.
The executed path string never changes, so a path rule still matches what the
OS is asked to run; a rule matched on the resolved canonical identity can be
outrun by swapping a symlink in one of the path's directories. The window is
accepted because it is bounded: a swap is a write to the path or one of its
ancestors, and a cell's own writes, renames and symlinks are checked like any
other operation, so only an actor that already holds that write authority (an
authorized child, or a process outside the kernel) can use it. Closing it would
mean executing from a held descriptor (`fexecve`), which `posix_spawn`, Popen
and Windows do not offer and macOS does not have. Every path the layer checks
before handing it to its original has the same window.

The whole module registry is checked, not only the names present at install
(senpi#4507). The layer first makes the imports its own guarded paths would
make on first use (`FIRST_USE_IMPORTS`), then records every name in the
interpreter's real module dict and the exact object it maps to
(`registry_ledger.py`). Only `importlib._bootstrap._find_and_load`, which every
load passes through (Python and C importers alike), adds to that record, and
only for a name that was absent when the load began; a name it is still loading
may be present unrecorded. Every enforced decision then refuses with
`ImportRegistryTamperError` (code `cell_permission_denied`) when a name was
added outside a load, or a recorded name was removed or bound to another object,
for as long as the mismatch stands. Changes made while nothing is enforced belong to the
session, so the registry as it stands is recorded again at the first enforced
decision after such a period; a cell that tampers with the real dict before its
first decision in the first enforced cell after rules were turned on is
therefore not caught.

Admission rests on that recording load being the one the interpreter calls, so
the ledger also pins, by identity and whether or not anything is enforced, the
`_find_and_load` binding and the class of `importlib._bootstrap`, the code,
defaults and closure contents of each of its functions (the original loader,
the record and the names loading included), every global or builtin they read,
the three `sys` registry attributes and the entries of `sys.meta_path` and
`sys.path_hooks`. A change to any of them is refused as tampering (`rebound`,
`replaced` or `changed`). A rebound recording load or a changed hook list
latches once an enforced decision detects it: it is reported at every later
enforced decision, even once undone, because while it stood the machinery could
admit modules the record can no longer vouch for. A change made and undone
between two decisions is not observed. A change to the module dict or a `sys`
registry attribute refuses while it stands, and a registry restored to the
record by identity decides again (senpi#4392). The contents of the
ledger's own containers are trusted like the layer's other private state.

A cell may still decide where one of its own imports is served from (a finder in
`sys.path_importer_cache`, a directory on `sys.path`), and the machinery then
records that module legitimately. That never reaches a guarded path: measured
under enforcement with an import audit hook over every guarded path, none
imports anything after install once `FIRST_USE_IMPORTS` is loaded (without it,
`importlib.resources.files` loads `importlib.readers`, and from Python 3.13
`importlib.resources._adapters`), every module the guards
and the authorized implementations use is held by a reference taken at install,
and code a fake module runs inside an authorized spawn is not trusted code, so
the spawn's own operations are checked again (`trusted_region.py`).

This is API interposition, not a sandbox against deliberate introspection or
already-loaded native code.

Known limitation: reads performed by the runtime's native module resolver (bare packages, tsconfig aliases, package.json #imports, symlinked packages) are not covered by this work; tracked in #4380.
