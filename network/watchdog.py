"""Fail-closed ownership primitives for the local capture helper."""
import fcntl
import os
import signal
import threading


def acquire_helper_lock(path):
    """Hold an exclusive lock for this helper's lifetime."""
    fd = os.open(path, os.O_CREAT | os.O_RDWR, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BaseException:
        os.close(fd)
        raise RuntimeError("another SimPortal capture helper is still running")
    return fd


def start_parent_watchdog(fd):
    """Request normal mitmdump shutdown as soon as the owning parent disappears."""
    os.set_inheritable(fd, False)

    def watch():
        try:
            with os.fdopen(fd, "rb", buffering=0) as stream:
                while stream.read(4096):
                    pass
        finally:
            os.kill(os.getpid(), signal.SIGTERM)

    thread = threading.Thread(target=watch, name="simportal-parent-watchdog", daemon=True)
    thread.start()
    return thread
