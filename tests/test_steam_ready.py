import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "bin"))
from steam_ready import check_linux_steam_client, check_steam_ready, deadlock_dir


class SteamReadyTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.library = self.root / "Game Library"
        self.game = self.library / "steamapps/common/Deadlock"
        self.game.mkdir(parents=True)
        (self.root / "steamapps").mkdir()
        escaped_path = str(self.library).replace("\\", "\\\\")
        (self.root / "steamapps/libraryfolders.vdf").write_text(f'"path" "{escaped_path}"')

    def manifest(self, state, target="123"):
        (self.library / "steamapps/appmanifest_1422450.acf").write_text(
            f'"installdir" "Deadlock"\n"StateFlags" "{state}"\n"buildid" "123"\n"TargetBuildID" "{target}"'
        )

    def test_ready_in_secondary_library(self):
        self.assertEqual(self.game, deadlock_dir([self.root]))
        for target in ("0", "123"):
            self.manifest("4", target)
            check_steam_ready(self.game)

    def test_update_queued_or_applying(self):
        for state, target in (("6", "123"), ("4", "124"), ("4194308", "124")):
            with self.subTest(state=state, target=target):
                self.manifest(state, target)
                with self.assertRaisesRegex(ValueError, "Steam Downloads"):
                    check_steam_ready(self.game)

    def test_private_install_is_independent(self):
        self.manifest("6")
        check_steam_ready(self.root / "private/Deadlock")
        check_steam_ready(self.game.with_name("PrivateClone"))
        check_steam_ready(None)

    def test_missing_manifest_leaves_discovery_to_modlock(self):
        check_steam_ready(self.game)


@unittest.skipUnless(sys.platform.startswith("linux"), "Steam's Linux IPC")
class LinuxSteamClientTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.config = self.home / ".steam"
        self.config.mkdir()
        self.pipe = self.config / "steam.pipe"
        os.mkfifo(self.pipe)

    def open_client(self):
        self.addCleanup(os.close, os.open(self.pipe, os.O_NONBLOCK | os.O_RDONLY))

    def test_closed_client_with_stale_fifo(self):
        with self.assertRaisesRegex(ValueError, "Open Steam"):
            check_linux_steam_client(self.home)

    def test_waits_for_login_and_library(self):
        self.open_client()
        log = self.config / "root/logs/steamui_login.txt"
        log.parent.mkdir(parents=True)
        for state in ("WaitingForCredentials", "WaitingForLibraryReady"):
            with self.subTest(state=state):
                log.write_text(f"SetLoginState: Success - OK\nSetLoginState: {state} - OK\n")
                with self.assertRaisesRegex(ValueError, "Finish signing in"):
                    check_linux_steam_client(self.home)
        with log.open("a") as output:
            output.write("SetLoginState: Success - OK\n")
        check_linux_steam_client(self.home)

    def test_switching_accounts_till_the_new_library_is_ready(self):
        self.open_client()
        log = self.config / "root/logs/steamui_login.txt"
        log.parent.mkdir(parents=True)
        log.write_text("[19:45:40] [ WaitingForLibraryReady ] SetLoginState: Success - OK\n")
        for event in ("[19:46:26] [ Success ] UI Request: restart as user `another account`",
                      "[19:46:30] Client version: 1795567705",
                      "[19:46:30] [ None ] SetLoginState: WaitingForNetwork - OK",
                      "[19:46:31] [ WaitingForServerResponse ] SetLoginState: WaitingForLibraryReady - OK"):
            with self.subTest(event=event):
                with log.open("a") as output:
                    output.write(event + "\n")
                with self.assertRaisesRegex(ValueError, "Finish signing in"):
                    check_linux_steam_client(self.home)
        with log.open("a") as output:
            output.write("[19:46:31] [ WaitingForLibraryReady ] SetLoginState: Success - OK\n")
        check_linux_steam_client(self.home)
        with log.open("a") as output:
            output.write("[ Success ] UI Request: restart to login screen\n")
        with self.assertRaisesRegex(ValueError, "Finish signing in"):
            check_linux_steam_client(self.home)

    def test_new_process_cannot_reuse_previous_success(self):
        self.open_client()
        log = self.config / "root/logs/steamui_login.txt"
        log.parent.mkdir(parents=True)
        log.write_text("SetLoginState: Success - OK\n")
        pid_file = self.config / "steam.pid"
        pid_file.write_text("99999999")
        os.utime(log, (10, 10))
        os.utime(pid_file, (20, 20))
        with self.assertRaisesRegex(ValueError, "Finish signing in"):
            check_linux_steam_client(self.home)
        os.utime(log, (30, 30))
        check_linux_steam_client(self.home)

    def test_only_report_explicitly_missing_runtime_service(self):
        self.open_client()
        (self.config / "steam.pid").write_text(str(os.getpid()))
        environment = (b"SRT_LAUNCHER_SERVICE_ALONGSIDE_STEAM=com.example.Steam\0"
                       b"DBUS_SESSION_BUS_ADDRESS=unix:path=/run/test-bus\0")
        with patch.object(Path, "read_bytes", return_value=environment), patch("steam_ready.subprocess.run") as query:
            query.return_value.returncode = 0
            query.return_value.stdout = b"b false\n"
            with self.assertRaisesRegex(ValueError, "Exit Steam"):
                check_linux_steam_client(self.home)
            args = query.call_args.args[0]
            self.assertIn(f"--address=unix:path=/proc/{os.getpid()}/root/run/test-bus", args)
            self.assertEqual(args[-1], "com.example.Steam")
            query.return_value.stdout = b"b true\n"
            check_linux_steam_client(self.home)
            query.side_effect = FileNotFoundError
            check_linux_steam_client(self.home)

    def test_alternate_install_and_unknown_layout(self):
        alt = self.home / ".var/app/com.valvesoftware.Steam/.steam"
        alt.mkdir(parents=True)
        pipe = alt / "steam.pipe"
        os.mkfifo(pipe)
        self.addCleanup(os.close, os.open(pipe, os.O_NONBLOCK | os.O_RDONLY))
        check_linux_steam_client(self.home)
        check_linux_steam_client(self.home / "other")


if __name__ == "__main__":
    unittest.main()
