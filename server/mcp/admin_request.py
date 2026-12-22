#!/usr/bin/python3 -I
"""Unprivileged, one-time operator review for a THECAST Linux maintenance task."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shlex
import stat
import subprocess
import sys
import tempfile
import time
from contextlib import contextmanager

TTL = 600
ROOT = Path('/run/user') / str(os.getuid()) / 'thecast-review'
TERMINAL = '연결한 Linux 터미널에서 ~/.local/bin/thecast-admin 을 실행하고 실제 명령과 확인 번호를 대조하세요.'


def validate(argv):
    if (not isinstance(argv, list) or not 1 <= len(argv) <= 48
            or any(not isinstance(a, str) or not a.isprintable() for a in argv)
            or sum(map(len, argv)) > 1500):
        raise ValueError('한 개의 짧은 명령과 인수를 지정하세요.')
    if not re.fullmatch(r'/(?:usr/)?s?bin/[A-Za-z0-9_][A-Za-z0-9_.+-]*', argv[0]):
        raise ValueError('시스템 명령의 절대 경로를 지정하세요.')
    # This is an attended console, not an unattended shell.
    if Path(argv[0]).name in ('sh','bash','dash','zsh','su','sudo','pkexec','env','xargs','runuser','ssh'):
        raise ValueError('셸이나 권한 위임 대신 실제 관리 명령을 지정하세요.')
    if any(re.search(r'(?i)(?:password|passwd|secret|bearer |api[_-]?key|token=|://[^/\s]+@)', a) for a in argv):
        raise ValueError('명령 인수에 비밀정보를 포함할 수 없습니다.')


def fingerprint(ticket, argv):
    data = json.dumps([ticket, argv], ensure_ascii=True).encode()
    return hashlib.sha256(data).hexdigest()[:10]


@contextmanager
def locked():
    ROOT.mkdir(mode=0o700, exist_ok=True)
    meta = ROOT.lstat()
    if not stat.S_ISDIR(meta.st_mode) or meta.st_uid != os.getuid() or meta.st_mode & 0o077:
        raise PermissionError('잘못된 요청 폴더')
    handle = os.open(ROOT, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(handle, fcntl.LOCK_EX)
        yield
    finally:
        os.close(handle)


def save(item):
    with tempfile.NamedTemporaryFile(mode='w', dir=ROOT, delete=False) as f:
        json.dump(item, f)
    os.replace(f.name, ROOT / 'request.json')


def load():
    try:
        with (ROOT / 'request.json').open() as f:
            item = json.load(f)
    except FileNotFoundError:
        return None
    if item['status'] == 'pending' and item['expires'] <= time.time():
        item['status'] = 'expired'
        item.pop('argv', None)
        save(item)
    return item


def request(argv: list[str]) -> dict:
    """Propose ONE explicit noninteractive Linux maintenance command for terminal review.
    No passwords, shell scripts, obfuscated commands, remote sessions or secret arguments.
    Relay the number, exact command, impact and review instructions to the operator.
    A request does not run anything. Use admin_status after the operator responds.
    """
    validate(argv)
    with locked():
        current = load()
        if current and current['status'] in ('pending', 'running'):
            raise ValueError('기존 관리자 작업을 먼저 확인하세요.')
        ticket = secrets.token_hex(16)
        code = fingerprint(ticket, argv)
        save(dict(ticket=ticket, code=code, argv=argv, status='pending', expires=time.time()+TTL))
    return dict(code=code, command=shlex.join(argv), status='pending', expires_in_seconds=TTL, review=TERMINAL)


def status(code: str) -> dict:
    """Check the last interactive admin review using its 10-character confirmation number."""
    with locked():
        item = load()
        if not item or code != item['code']:
            return {'status':'unknown'}
        return {key:item[key] for key in ('code','status','exit_code') if key in item}


def transition(ticket, code, expected, new, result=None):
    with locked():
        item = load()
        if (not item or item['ticket'] != ticket or item['code'] != code or item['status'] != expected
                or ('argv' in item and fingerprint(ticket, item['argv']) != code)):
            raise ValueError('요청이 변경됐거나 만료됐습니다.')
        item['status'] = new
        item.pop('argv', None)
        if result is not None:
            item['exit_code'] = result
        save(item)


def review():
    if os.geteuid() == 0 or not (sys.stdin.isatty() and sys.stdout.isatty()):
        raise PermissionError('일반 계정의 대화형 터미널에서 실행하세요. 이 프로그램 자체에 sudo를 붙이지 마세요.')
    with locked():
        item = load()
    if not item or item['status'] != 'pending':
        print('대기 중인 관리자 요청이 없습니다.')
        return
    argv, ticket, code = item['argv'], item['ticket'], item['code']
    validate(argv)
    if fingerprint(ticket, argv) != code:
        raise ValueError('관리자 요청 확인 번호가 일치하지 않습니다.')
    target = Path(argv[0]).resolve(strict=True)
    for path in [target, *target.parents]:
        if path.stat().st_uid != 0 or path.stat().st_mode & 0o022:
            raise ValueError('시스템 소유 실행 파일만 허용됩니다.')
    if not target.is_file():
        raise ValueError('시스템 실행 파일이 아닙니다.')
    print('THECAST-AI  |  Linux 서버 관리자 작업  |  한 번만 실행')
    print('실행 위치 /   사용자 root')
    print('명령  ' + shlex.join(argv))
    print('인수  ' + json.dumps(argv, ensure_ascii=True))
    print('확인 번호  ' + code)
    print('앱의 요청과 일치하고 영향을 이해한 경우에만 승인하세요. Enter만 누르면 거절됩니다.')
    if input('확인 번호 입력 > ').strip() != code:
        transition(ticket, code, 'pending', 'rejected')
        print('거절했습니다.')
        return
    transition(ticket, code, 'pending', 'running')
    result = None
    try:
        # sudo reads authentication from the controlling terminal itself.
        # No shell, password capture, timestamp reuse, or privileged listener.
        result = subprocess.run(['/usr/bin/sudo','-k','--',*argv], cwd='/', stdin=subprocess.DEVNULL,
            env={'PATH':'/usr/sbin:/usr/bin:/sbin:/bin','LANG':'C.UTF-8','TERM':'xterm-256color'}).returncode
    finally:
        transition(ticket, code, 'running', 'succeeded' if result == 0 else 'failed', result)
    print('완료' if result == 0 else '실패 (인증 또는 명령 오류)')
    return result


if __name__ == '__main__':
    try:
        sys.exit(review())
    except (ValueError, OSError, EOFError, KeyboardInterrupt) as exc:
        print(str(exc) or '취소했습니다.', file=sys.stderr)
        sys.exit(1)
