"""Disposable operator review checks. Never run a real privileged command."""
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'mcp'))
import admin_request as admin
sys.path.pop(0)


class ReviewTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name) / 'review'
        for mock in (patch.object(admin, 'ROOT', root), patch.object(admin.os, 'geteuid', return_value=1000),
                     patch.object(sys.stdin, 'isatty', return_value=True),
                     patch.object(sys.stdout, 'isatty', return_value=True), patch('builtins.print')):
            mock.start()
            self.addCleanup(mock.stop)
        mock = patch.object(admin.subprocess, 'run', return_value=subprocess.CompletedProcess([], 0))
        self.run_command = mock.start()
        self.addCleanup(mock.stop)

    def test_no_direct_execution_or_cached_sudo(self):
        req = admin.request(['/usr/bin/id', '-u'])
        self.assertEqual(req['status'], 'pending')
        self.assertEqual((admin.ROOT / 'request.json').stat().st_mode & 0o777, 0o600)
        self.run_command.assert_not_called()
        with patch('builtins.input', return_value=req['code']):
            self.assertEqual(admin.review(), 0)
            admin.review()
        self.run_command.assert_called_once()
        args, kw = self.run_command.call_args
        self.assertEqual(args[0], ['/usr/bin/sudo','-k','--','/usr/bin/id','-u'])
        self.assertIs(kw['stdin'], subprocess.DEVNULL)
        self.assertFalse(kw.get('shell'))
        self.assertEqual(admin.status(req['code'])['status'], 'succeeded')
        self.assertNotIn('argv', admin.load())

    def test_noninteractive_denied_and_queue_unchanged(self):
        req = admin.request(['/usr/bin/id', '-u'])
        with patch.object(admin.os, 'geteuid', return_value=0), self.assertRaises(PermissionError):
            admin.review()
        with patch.object(sys.stdin, 'isatty', return_value=False), self.assertRaises(PermissionError):
            admin.review()
        with self.assertRaises(ValueError):
            admin.request(['/usr/bin/id'])
        self.assertEqual(admin.status(req['code'])['status'], 'pending')
        self.run_command.assert_not_called()

    def test_reject_and_expire(self):
        req = admin.request(['/usr/bin/id','-u'])
        with patch('builtins.input', return_value=''):
            admin.review()
        self.assertEqual(admin.status(req['code'])['status'], 'rejected')
        req = admin.request(['/usr/bin/id','-u'])
        with patch.object(admin.time, 'time', return_value=admin.time.time() + 700):
            admin.review()
            self.assertEqual(admin.status(req['code'])['status'], 'expired')
        self.run_command.assert_not_called()

    def test_command_changed_after_review(self):
        req = admin.request(['/usr/bin/id','-u'])
        def change(_prompt):
            item = admin.load()
            item['argv'] = ['/usr/bin/id','-g']
            admin.save(item)
            return req['code']
        with patch('builtins.input', side_effect=change), self.assertRaises(ValueError):
            admin.review()
        self.run_command.assert_not_called()

    def test_only_direct_commands_no_controls(self):
        for argv in [[], ['sudo'], ['/usr/bin/bash','-c','id'], ['/tmp/other'], ['/usr/bin/id','x\ny'],
                     ['/bin/id','--token=fixture']]:
            with self.assertRaises(ValueError):
                admin.request(argv)
        self.run_command.assert_not_called()

    def test_authentication_failure(self):
        self.run_command.return_value = subprocess.CompletedProcess([], 1)
        req = admin.request(['/usr/bin/id','-u'])
        with patch('builtins.input', return_value=req['code']):
            self.assertEqual(admin.review(), 1)
        self.assertEqual(admin.status(req['code'])['status'], 'failed')


if __name__ == '__main__':
    unittest.main()
