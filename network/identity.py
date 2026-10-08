"""macOS process identity, with PID reuse and simulator boot fencing."""
import ctypes
import os
import subprocess


class BSDInfo(ctypes.Structure):
    # Darwin's public proc_bsdinfo layout from <sys/proc_info.h>.
    _fields_ = [("ids", ctypes.c_uint32 * 12), ("comm", ctypes.c_char * 16),
                ("name", ctypes.c_char * 32), ("misc", ctypes.c_uint32 * 6),
                ("seconds", ctypes.c_uint64), ("micros", ctypes.c_uint64)]


def process(pid):
    lib = ctypes.CDLL("/usr/lib/libproc.dylib")
    info = BSDInfo()
    if lib.proc_pidinfo(int(pid), 3, 0, ctypes.byref(info), ctypes.sizeof(info)) != ctypes.sizeof(info):
        return None
    path = ctypes.create_string_buffer(4096)
    if lib.proc_pidpath(int(pid), path, len(path)) <= 0:
        return None
    return {"pid": int(pid), "ppid": info.ids[4], "start": [info.seconds, info.micros],
            "path": os.fsdecode(path.value)}


def simulator_boots(udids, known=None):
    result = {}
    known = known or {}
    for udid in sorted(udids):
        cached = known.get(udid)
        if isinstance(cached, dict) and isinstance(cached.get("pid"), int):
            current = process(cached["pid"])
            if (current and current["start"] == cached.get("start")
                    and current["path"] == cached.get("path")):
                result[udid] = cached
                continue
        try:
            output = subprocess.check_output(
                ["xcrun", "simctl", "spawn", udid, "launchctl", "managerpid"],
                text=True,
                timeout=5,
                stderr=subprocess.DEVNULL,
            ).strip()
            if not output.isascii() or not output.isdigit():
                continue
            info = process(int(output))
        except (OSError, subprocess.SubprocessError, ValueError):
            continue
        executable = os.path.realpath(info["path"]) if info else ""
        # simctl supplies the exact device's launchd PID. The path check also
        # rejects a host process that races PID reuse or merely names itself launchd_sim.
        if (info and os.path.basename(executable) == "launchd_sim"
                and (executable == "/sbin/launchd_sim" or "/CoreSimulator/" in executable
                     or "/RuntimeRoot/" in executable)):
            result[udid] = {"pid": info["pid"], "start": info["start"], "path": info["path"]}
    return result


def identify(pid, boots):
    """Return only an exact, still-running approved simulator boot ancestor."""
    try:
        return _identify(pid, boots)
    except Exception:
        # mitmproxy normally continues after an addon exception. Make missing
        # OS metadata an explicit no-capture decision, never default decryption.
        return None


def _identify(pid, boots):
    original = process(pid) if pid else None
    current = original
    visited = set()
    chain = []
    for _ in range(32):
        if not current or current["pid"] in visited or current["pid"] <= 1:
            return None
        visited.add(current["pid"])
        chain.append(current)
        for udid, boot in boots.items():
            if current["pid"] == boot["pid"] and current["start"] == boot["start"]:
                # Revalidate source as well, since it might exit while walking the tree.
                for expected in chain:
                    if process(expected["pid"]) != expected:
                        return None
                return {"udid": udid, "pid": pid, "process": os.path.basename(original["path"]),
                        "process_start": original["start"], "boot_pid": boot["pid"],
                        "boot_start": boot["start"],
                        "attribution": "simulator-process"}
        current = process(current["ppid"])
    return None
