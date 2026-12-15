"""Check Steam and the Deadlock library before starting Modlock's local host."""
import errno
import os
from pathlib import Path
import re
import subprocess


def steam_roots():
    if os.name == "nt":
        import winreg
        try:
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Software\Valve\Steam") as key:
                yield Path(winreg.QueryValueEx(key, "SteamPath")[0])
        except OSError:
            pass
        yield Path(os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)")) / "Steam"
    else:
        home = Path.home()
        for path in (".local/share/Steam", ".steam/steam", ".var/app/com.valvesoftware.Steam/.local/share/Steam",
                     "snap/steam/common/.local/share/Steam", "Library/Application Support/Steam"):
            yield home / path


def read_steam_file(path):
    try:
        return path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return ""


def check_steam_login(config):
    # Modlock selects the HUD's Steam account as the host starts.
    # The previous account is still in loginusers.vdf while the picker is open.
    try:
        with (config / "root/logs/steamui_login.txt").open("rb") as log:
            size = log.seek(0, os.SEEK_END)
            log.seek(max(0, size - 65536))
            events = re.findall(
                rb"SetLoginState: (\w+) - OK|\] (Client version: |UI Request: restart (?:as user |to login screen))",
                log.read(),
            )
            log_modified = os.fstat(log.fileno()).st_mtime_ns
    except OSError:
        return
    if not events:
        return
    # A fresh client can listen on steam.pipe before it appends its first
    # login event. Success recorded by its predecessor belongs to that session.
    try:
        previous_session = log_modified < (config / "steam.pid").stat().st_mtime_ns
    except OSError:
        previous_session = False
    state, restarting = events[-1]
    if previous_session or restarting or state in (b"WaitingForCredentials", b"WaitingForNetwork",
                                                   b"WaitingForServerResponse", b"WaitingForLibraryReady"):
        raise ValueError("Finish signing in to Steam and wait for your Library to open, then run the trainer again.")


def check_steam_runtime(config):
    # Containerized Steam names its specific host launcher on its own D-Bus.
    # Other versions can launch games without this service.
    pid = read_steam_file(config / "steam.pid").strip()
    if not pid.isdecimal():
        return
    process = Path("/proc") / pid
    try:
        environment = (process / "environ").read_bytes().split(b"\0")
        env = dict(entry.split(b"=", 1) for entry in environment if b"=" in entry)
        service = os.fsdecode(env.get(b"SRT_LAUNCHER_SERVICE_ALONGSIDE_STEAM", b""))
        address = os.fsdecode(env.get(b"DBUS_SESSION_BUS_ADDRESS", b""))
        socket = re.fullmatch(r"unix:path=(/[^,;%]+)", address)
        if not service or not socket:
            return
        # Steam's container can mount the session bus at a different path.
        bus = process / "root" / socket[1].lstrip("/")
        result = subprocess.run(
            ["busctl", f"--address=unix:path={bus}", "call", "org.freedesktop.DBus", "/org/freedesktop/DBus",
             "org.freedesktop.DBus", "NameHasOwner", "s", service],
            capture_output=True, timeout=2,
        )
    except (OSError, subprocess.TimeoutExpired):
        return
    if result.returncode == 0 and result.stdout.strip() == b"b false":
        raise ValueError("Steam's game launcher has stopped. Exit Steam from its Steam menu, reopen it, "
                         "and wait for your Library before running the trainer again.")


def check_linux_steam_client(home):
    configs = [home / folder for folder in (".steam", ".var/app/com.valvesoftware.Steam/.steam",
                                            "snap/steam/common/.steam")]
    configs = [config for config in configs if config.is_dir()]
    for config in configs:
        # A closed client can leave the FIFO on disk. Opening its write end
        # without sending anything verifies that a client is listening.
        pipe = config / "steam.pipe"
        try:
            if not pipe.is_fifo():
                continue
            os.close(os.open(pipe, os.O_NONBLOCK | os.O_WRONLY))
        except OSError as error:
            if error.errno in (errno.ENOENT, errno.ENXIO):
                continue
            return
        check_steam_login(config)
        check_steam_runtime(config)
        return
    if configs:
        raise ValueError("Open Steam and sign in first. Once your Library opens, run the trainer again.")


def deadlock_dir(roots):
    # Match the library search order used by the pinned Modlock CLI.
    root = next((root for root in roots if (root / "steamapps").is_dir()), None)
    if root is None:
        return None
    folders = read_steam_file(root / "steamapps/libraryfolders.vdf")
    paths = re.findall(r'"path"\s+"((?:[^"\\]|\\.)*)"', folders)
    libraries = [root] + [Path(path.replace("\\\\", "\\")) for path in paths]
    for library in libraries:
        game = library / "steamapps/common/Deadlock"
        if game.is_dir():
            return game
    return None


def check_steam_ready(game):
    if game is None or game.parent.name.lower() != "common":
        return
    manifest = read_steam_file(game.parent.parent / "appmanifest_1422450.acf")
    fields = dict(re.findall(r'"(installdir|StateFlags|buildid|TargetBuildID)"\s+"([^"]*)"', manifest))
    if fields.get("installdir", "").casefold() != game.name.casefold():
        return
    state = fields.get("StateFlags")
    target = fields.get("TargetBuildID")
    build = fields.get("buildid")
    # Steam writes 4 for a fully installed, idle app. That bit can also be
    # set alongside UpdateRequired, while the old game files are still present.
    busy = state and state.isdecimal() and int(state) != 4
    pending_build = build and target not in (None, "0", build)
    if busy or pending_build:
        raise ValueError(
            "Steam hasn't marked Deadlock ready for a new session. Close Deadlock if it's running, "
            "finish any queued Deadlock update in Steam Downloads, then launch the trainer again."
        )
