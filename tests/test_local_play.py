"""Exercise shutdown without launching Steam or signaling real applications."""
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "bin"))
import local_play


@unittest.skipUnless(hasattr(signal, "pidfd_send_signal"), "Linux pidfds required")
class LocalPlayTests(unittest.TestCase):
    def test_client_identity(self):
        with tempfile.TemporaryDirectory() as folder:
            proc = Path(folder)
            (proc / "comm").write_bytes(b"MainThrd\n")
            exe = rb"S:\steamapps\common\Deadlock\game\bin\win64\deadlock.exe"
            args = [exe, b"-steam", b"-console", b"-condebug", b"+connect", b"127.0.0.1:27067"]
            for cmd in (args, args[:-2], [b"proton"] + args, [b"modlock-host.exe"] + args[1:],
                        args[:-1] + [b"127.0.0.1:27068"], args[:-1] + [b"example.org:27067"]):
                (proc / "cmdline").write_bytes(b"\0".join(cmd + [b""]))
                self.assertEqual(local_play.is_client(proc), cmd == args)
            (proc / "cmdline").unlink()
            self.assertFalse(local_play.is_client(proc))

    def test_terminal_signals_close_only_new_client_and_interrupt_host(self):
        for sig in (signal.SIGINT, signal.SIGHUP, signal.SIGTERM):
            with self.subTest(signal=sig):
                previous = signal.getsignal(sig)
                old, new = Path("/proc/123"), Path("/proc/456")

                def discovered():
                    signal.raise_signal(sig)
                    return {old, new}

                with (patch.object(local_play, "clients") as listing,
                      patch.object(local_play, "is_client", return_value=True),
                      patch("subprocess.Popen") as popen, patch("os.pidfd_open", return_value=99) as attach,
                      patch("os.close"), patch.object(local_play, "close_client") as close):
                    calls = iter([lambda: {old}, discovered])
                    listing.side_effect = lambda: next(calls)()
                    host = popen.return_value.__enter__.return_value
                    host.poll.return_value = None
                    with self.assertRaises(SystemExit) as stopped:
                        local_play.play_local(["modlock"], {})
                    self.assertEqual(stopped.exception.code, 128 + sig)
                    attach.assert_called_once_with(456)
                    close.assert_called_once_with(456, 99)
                    host.send_signal.assert_called_once_with(signal.SIGINT)
                    host.wait.assert_called_once()
                self.assertIs(signal.getsignal(sig), previous)

    def test_client_exit_requests_clean_host_shutdown(self):
        with (patch.object(local_play, "clients", return_value=set()),
              patch.object(local_play, "find_client", return_value=(456, 99)),
              patch("subprocess.Popen") as popen, patch("select.poll") as poll,
              patch.object(local_play, "close_client") as close):
            host = popen.return_value.__enter__.return_value
            host.poll.return_value = None
            host.returncode = 0
            poll.return_value.poll.return_value = [(99, 1)]
            local_play.play_local(["modlock"], {})
            host.send_signal.assert_called_once_with(signal.SIGINT)
            close.assert_not_called()

    def test_host_failure_is_reported(self):
        with (patch.object(local_play, "clients", return_value=set()),
              patch.object(local_play, "close_client") as close,
              self.assertRaises(subprocess.CalledProcessError) as error):
            local_play.play_local([sys.executable, "-c", "raise SystemExit(3)"], os.environ)
        self.assertEqual(error.exception.returncode, 3)
        close.assert_not_called()

    def test_hyprland_close_precedes_termination_and_only_escalates_if_needed(self):
        for hung in (True, False):
            with (patch.dict(os.environ, HYPRLAND_INSTANCE_SIGNATURE="test"),
                  patch("select.poll") as poll, patch("subprocess.run") as run,
                  patch("signal.pidfd_send_signal") as terminate):
                poll.return_value.poll.side_effect = [[], [] if hung else [(99, 1)]]
                local_play.close_client(456, 99)
                self.assertIn("pid:456", run.call_args.args[0][2])
                if hung:
                    terminate.assert_called_once_with(99, signal.SIGTERM)
                else:
                    terminate.assert_not_called()
