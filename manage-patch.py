import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

PROJECT_DIR = os.path.dirname(os.path.abspath(__file__))
VERSIONS_BASE = r"C:\Users\lop\AppData\Local\Programs\Qoder CN\.qoder-versions"
LAUNCHER_STATE = r"C:\Users\lop\AppData\Local\Qoder CN\Qoder CN Launcher\state.ini"
LAUNCHER_EXE = r"C:\Users\lop\AppData\Local\Qoder CN\Qoder CN Launcher\Qoder CN Launcher.exe"


def default_version_dir() -> str:
    candidates = []
    try:
        r = subprocess.run(
            ["powershell", "-NoProfile", "-Command", "(Get-CimInstance Win32_Process -Filter \"Name='Qoder CN.exe'\" | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.Contains('.qoder-versions') } | Select-Object -First 1 -ExpandProperty ExecutablePath)"],
            capture_output=True, text=True, timeout=10, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        m = re.search(r"\.qoder-versions\\([^\\]+)\\Qoder CN\.exe", r.stdout, re.I)
        if m:
            candidates.append(m.group(1))
    except Exception:
        pass
    try:
        with open(LAUNCHER_STATE, encoding="utf-8", errors="replace") as f:
            m = re.search(r"(?m)^targetVersion\s*=\s*(\S+)", f.read())
            if m:
                candidates.append(m.group(1).strip())
    except Exception:
        pass
    if os.path.isdir(VERSIONS_BASE):
        dirs = [d for d in os.listdir(VERSIONS_BASE) if os.path.isdir(os.path.join(VERSIONS_BASE, d))]
        candidates.extend(sorted(dirs, key=lambda s: [int(x) if x.isdigit() else 0 for x in s.split(".")], reverse=True))
    for v in candidates:
        if os.path.isdir(os.path.join(VERSIONS_BASE, v)):
            return os.path.join(VERSIONS_BASE, v)
    return os.path.join(VERSIONS_BASE, "0.6.12")


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def is_qoder_running() -> bool:
    r = subprocess.run(
        ["tasklist", "/FI", "IMAGENAME eq Qoder CN.exe", "/FO", "CSV", "/NH"],
        capture_output=True, text=True, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    for line in r.stdout.splitlines():
        if line.lower().startswith('"qoder cn.exe"'):
            return True
    return False


def atomic_copy(src: str, dst: str):
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    tmp = dst + ".se-tmp-" + str(os.getpid())
    shutil.copyfile(src, tmp)
    os.replace(tmp, dst)


def load_manifest():
    mp = os.path.join(PROJECT_DIR, "stage", "manifest.json")
    if not os.path.exists(mp):
        raise RuntimeError("缺少 stage/manifest.json，请先运行 build-patch.py 构建补丁")
    with open(mp, encoding="utf-8") as f:
        return json.load(f)


def backup_dir_for(version: str) -> str:
    return os.path.join(PROJECT_DIR, "backup", version)


def launch_qoder():
    if not os.path.exists(LAUNCHER_EXE):
        print("未找到官方启动器，请手动从开始菜单打开 Qoder CN：", LAUNCHER_EXE)
        return
    flags = getattr(subprocess, "DETACHED_PROCESS", 0) | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
    subprocess.Popen([LAUNCHER_EXE], cwd=os.path.dirname(LAUNCHER_EXE), creationflags=flags, close_fds=True)
    print("已通过官方启动器拉起 Qoder CN。")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("action", choices=["status", "apply", "revert"])
    ap.add_argument("--no-launch", action="store_true", help="只替换文件，不自动启动 Qoder")
    ap.add_argument("--target-dir", default=None, help="自定义目标版本目录（测试用）")
    ap.add_argument("--skip-running-check", action="store_true", help=argparse.SUPPRESS)
    args = ap.parse_args()

    manifest = load_manifest()
    target_dir = args.target_dir or default_version_dir()
    asar_dst = os.path.join(target_dir, "resources", "app.asar")
    exe_dst = os.path.join(target_dir, "Qoder CN.exe")
    stage_asar = os.path.join(PROJECT_DIR, "stage", "app.asar")
    stage_exe = os.path.join(PROJECT_DIR, "stage", "Qoder CN.exe")

    if not os.path.exists(asar_dst) or not os.path.exists(exe_dst):
        print("目标文件不存在：", target_dir)
        sys.exit(1)

    cur_asar_sha = sha256_file(asar_dst)
    cur_exe_sha = sha256_file(exe_dst)
    orig = manifest["orig"]
    patched = manifest["patched"]
    bdir = backup_dir_for(manifest["version"])
    b_asar = os.path.join(bdir, "app.asar")
    b_exe = os.path.join(bdir, "Qoder CN.exe")

    def state_name() -> str:
        if cur_asar_sha == orig["asarSha256"] and cur_exe_sha == orig["exeSha256"]:
            return "官方原版（未打补丁）"
        if cur_asar_sha == patched["asarSha256"] and cur_exe_sha == patched["exeSha256"]:
            return "已打「会话强度 + 精简提示词」补丁"
        return "未知状态（文件哈希与原版和本补丁均不一致，可能是版本已升级或部分替换）"

    if args.action == "status":
        print("目标版本目录：", target_dir)
        print("当前状态：", state_name())
        store_file = os.path.join(os.environ["APPDATA"], "com.qodercn.app.stable", "session-reasoning-effort.json")
        print("会话强度存储文件：", store_file, "存在=" + str(os.path.exists(store_file)))
        b_ok = os.path.exists(b_asar) and os.path.exists(b_exe) and sha256_file(b_asar) == orig["asarSha256"] and sha256_file(b_exe) == orig["exeSha256"]
        print("原版备份完整可用：", b_ok, bdir)
        return

    if not args.skip_running_check and is_qoder_running():
        print("检测到 Qoder CN 正在运行。为避免文件占用与数据损坏，未做任何修改。")
        print("请先完全退出 Qoder（包括右下角托盘图标右键退出），然后重新双击本脚本。")
        sys.exit(2)

    # Verify stage integrity against manifest
    if sha256_file(stage_asar) != patched["asarSha256"] or sha256_file(stage_exe) != patched["exeSha256"]:
        print("stage 中的补丁文件哈希与 manifest 不符，已中止。请重新运行 build-patch.py。")
        sys.exit(1)

    if args.action == "apply":
        if cur_asar_sha == patched["asarSha256"] and cur_exe_sha == patched["exeSha256"]:
            print("当前已经是补丁版本，无需重复替换。")
            if not args.no_launch:
                launch_qoder()
            return
        if not (cur_asar_sha == orig["asarSha256"] and cur_exe_sha == orig["exeSha256"]):
            print("当前安装文件既不是官方原版也不是本补丁版本（版本号可能已变化），拒绝覆盖。当前状态：" + state_name())
            sys.exit(3)

        # Ensure pristine backup exists and matches orig hashes
        if os.path.exists(b_asar) or os.path.exists(b_exe):
            if not (os.path.exists(b_asar) and os.path.exists(b_exe) and sha256_file(b_asar) == orig["asarSha256"] and sha256_file(b_exe) == orig["exeSha256"]):
                print("已存在的备份文件与原版哈希不符，为保护原文件已中止：", bdir)
                sys.exit(4)
        else:
            print("正在备份官方原版到：", bdir)
            os.makedirs(bdir, exist_ok=True)
            atomic_copy(asar_dst, b_asar)
            atomic_copy(exe_dst, b_exe)
            assert sha256_file(b_asar) == orig["asarSha256"] and sha256_file(b_exe) == orig["exeSha256"]

        print("正在原子替换 app.asar 和 Qoder CN.exe ...")
        try:
            atomic_copy(stage_asar, asar_dst)
            try:
                atomic_copy(stage_exe, exe_dst)
            except Exception:
                # Roll back asar so we never leave mismatched pair
                atomic_copy(b_asar, asar_dst)
                raise
        except Exception as e:
            print("替换失败（已自动回滚本次替换）：", repr(e))
            sys.exit(5)

        assert sha256_file(asar_dst) == patched["asarSha256"] and sha256_file(exe_dst) == patched["exeSha256"]
        print("补丁应用成功！原版已备份，可随时通过 revert-patch.cmd 还原。")

    elif args.action == "revert":
        if not (os.path.exists(b_asar) and os.path.exists(b_exe)):
            print("未找到原版备份，无法自动还原：", bdir)
            sys.exit(4)
        if sha256_file(b_asar) != orig["asarSha256"] or sha256_file(b_exe) != orig["exeSha256"]:
            print("备份文件哈希与官方原版不符，中止还原以保护文件。")
            sys.exit(4)
        if cur_asar_sha == orig["asarSha256"] and cur_exe_sha == orig["exeSha256"]:
            print("当前已是官方原版，无需还原。")
        else:
            print("正在从备份还原官方原版 ...")
            try:
                atomic_copy(b_asar, asar_dst)
                try:
                    atomic_copy(b_exe, exe_dst)
                except Exception:
                    atomic_copy(stage_asar, asar_dst) if cur_asar_sha == patched["asarSha256"] else None
                    raise
            except Exception as e:
                print("还原过程中出错：", repr(e))
                sys.exit(5)
            assert sha256_file(asar_dst) == orig["asarSha256"] and sha256_file(exe_dst) == orig["exeSha256"]
            print("已成功还原为官方原版！")

    if not args.no_launch:
        launch_qoder()


if __name__ == "__main__":
    main()
