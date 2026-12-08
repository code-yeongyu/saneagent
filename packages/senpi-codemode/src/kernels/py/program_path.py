"""The program a PATH lookup finds, judged before the spawn and pinned for it (senpi#6592 class 1).

A bare program name (`posix_spawnp`, `os.exec*p*`/`os.spawn*p*`, Popen without a directory in its program, the shell
Popen names, `pty.spawn`) is looked up on a PATH the cell controls: `os.environ`, or the environment it passes. The
layer looks it up once, the way the primitive would, and the original receives that absolute path, so nothing is looked
up again after the check. The host keeps seeing the name the cell wrote while that name finds the same file on the
kernel's own PATH (captured at install); when the cell's PATH finds another file, the host judges that file's path.
"""
import errno
import os

_ENOENT = errno.ENOENT
_X_OK = os.X_OK
_access = os.access


def create_program_lookup(get_exec_path, fsdecode, join_path, isabs, isfile, separators, getcwd):
    trusted_path = tuple(get_exec_path(None))

    def locate(name, directories, base):
        for directory in directories:
            candidate = join_path(fsdecode(directory), name)
            if not isabs(candidate):
                candidate = join_path(base, candidate)
            if isfile(candidate) and _access(candidate, _X_OK):
                return candidate
        return None

    def lookup(program, environment, cwd=None):
        """
        `program` and `environment` are exact values (exact_arguments.py); `cwd` is where the child resolves a relative
        PATH entry. Returns (the path to run, the name to check), or (program, program) when nothing is looked up.
        """
        name = fsdecode(program)
        if any(separator in name for separator in separators):
            return program, program
        base = getcwd() if cwd is None else join_path(getcwd(), fsdecode(cwd))
        found = locate(name, get_exec_path(environment), base)
        if found is None:
            raise FileNotFoundError(_ENOENT, "No such file or directory", name)
        return found, program if locate(name, trusted_path, base) == found else found

    return lookup
