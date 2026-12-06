"""打包脚本的换行处理：Windows 批处理必须是 CRLF。"""
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

import package_windows_client as pkg  # noqa: E402


def test_bat_and_cmd_forced_to_crlf():
    assert pkg.windows_script_bytes("client-startup.cmd", b"a\nb\n") == b"a\r\nb\r\n"
    assert pkg.windows_script_bytes("install.bat", b"a\r\nb\r\n") == b"a\r\nb\r\n"
    # 混合换行也要收敛成单一 CRLF，不能留下孤立的 LF
    assert pkg.windows_script_bytes("x.cmd", b"a\rb\nc\r\n") == b"a\r\nb\r\nc\r\n"


def test_python_sources_untouched():
    payload = b"print(1)\nprint(2)\n"
    assert pkg.windows_script_bytes("autopilot.py", payload) == payload


def test_packaged_launcher_keeps_its_arguments():
    """回归：LF 版本会让 cmd.exe 把带参数的行截断，这里守住 zip 里的字节。"""
    source = (ROOT / "deploy" / "client" / "client-startup.cmd").read_bytes()
    packed = pkg.windows_script_bytes("client-startup.cmd", source)
    assert b"\n" not in packed.replace(b"\r\n", b"")
    assert b'client_updater.py --supervise' in packed
    assert b"\r\n" in packed
