"""Supervise one local Modlock session and its Steam-launched Proton client."""
from contextlib import ExitStack, suppress
import os
from pathlib import Path
import select
import signal
import subprocess


def is_client(process):
    # Steam, Proton and the host all mention Deadlock. Only the actual game
    # has the executable as argv[0] and Modlock's local connection arguments.
    try:
        if process.stat().st_uid != os.getuid() or (process / "comm").read_bytes().strip() != b"MainThrd":
            return False
        args = (process / "cmdline").read_bytes().split(b"\0")
    except OSError:
        return False  # Exited during discovery or inaccessible.
    return (args[0].replace(b"\\", b"/").lower().endswith(b"/deadlock/game/bin/win64/deadlock.exe")
            and b"-steam" in args and b"-condebug" in args
            and (b"+connect", b"127.0.0.1:27067") in zip(args, args[1:]))


def clients():
    return {p for p in Path("/proc").iterdir() if p.name.isdecimal() and is_client(p)}


def find_client(existing, cleanup):
    for process in clients() - existing:
        pid = int(process.name)
        try:
            fd = os.pidfd_open(pid)
        except ProcessLookupError:
            continue
        # Recheck after opening, in case the process exited during discovery.
        if is_client(process):
            cleanup.callback(os.close, fd)
            return pid, fd
        os.close(fd)
    return None


def close_client(pid, fd):
    # Address the trainer even if another app has focus. Allow normal shutdown
    # before sending TERM through the pidfd, which cannot target a reused PID.
    exited = select.poll()
    exited.register(fd, select.POLLIN)
    if exited.poll(0):
        return
    if os.environ.get("HYPRLAND_INSTANCE_SIGNATURE"):
        with suppress(OSError, subprocess.SubprocessError):
            subprocess.run(["hyprctl", "dispatch", f'hl.dsp.window.close({{ window = "pid:{pid}" }})'],
                           stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                           check=True, timeout=2)
            if exited.poll(5000):
                return
    with suppress(ProcessLookupError):
        signal.pidfd_send_signal(fd, signal.SIGTERM)


def play_local(command, env):
    if not hasattr(os, "pidfd_open") or not hasattr(signal, "pidfd_send_signal"):
        subprocess.run(command, env=env, check=True)
        return

    # Steam owns the game, so waiting for our child alone can leave either
    # half running. Keep terminal signals off Modlock until the game closes.
    existing = clients()
    stopped = None

    def stop(signum, frame):
        nonlocal stopped
        stopped = signum

    with ExitStack() as cleanup:
        for sig in (signal.SIGINT, signal.SIGHUP, signal.SIGTERM):
            previous = signal.signal(sig, stop)
            cleanup.callback(signal.signal, sig, previous)
        host = cleanup.enter_context(subprocess.Popen(command, env=env, start_new_session=True))
        client = None
        exited = select.poll()
        try:
            while host.poll() is None:
                if client is None:
                    client = find_client(existing, cleanup)
                    if client:
                        exited.register(client[1], select.POLLIN)
                if stopped:
                    if client:
                        close_client(*client)
                    break
                # Poll only for exit once the client is known. A finite wait
                # lets a terminal signal interrupt play without raising inside
                # subprocess creation or cleanup.
                if exited.poll(500 if client else 1000):
                    break
        finally:
            # Modlock's Ctrl+C handler unmounts the addon before stopping.
            if host.poll() is None:
                host.send_signal(signal.SIGINT)
            host.wait()
        if stopped:
            raise SystemExit(128 + stopped)
        if host.returncode:
            raise subprocess.CalledProcessError(host.returncode, command)
