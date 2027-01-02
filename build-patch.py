import argparse
import hashlib
import json
import os
import re
import struct
import subprocess
import time

BLOCK_SIZE = 4194304
PROJECT_DIR = os.path.dirname(os.path.abspath(__file__))
DEFAULT_BASE = r"C:\Users\lop\AppData\Local\Programs\Qoder CN\.qoder-versions"
LAUNCHER_STATE = r"C:\Users\lop\AppData\Local\Qoder CN\Qoder CN Launcher\state.ini"


def default_version() -> str:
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
    if os.path.isdir(DEFAULT_BASE):
        dirs = [d for d in os.listdir(DEFAULT_BASE) if os.path.isdir(os.path.join(DEFAULT_BASE, d))]
        candidates.extend(sorted(dirs, key=lambda s: [int(x) if x.isdigit() else 0 for x in s.split(".")], reverse=True))
    for v in candidates:
        if os.path.isdir(os.path.join(DEFAULT_BASE, v)):
            return v
    return "0.6.12"


def sha256_hex(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def file_integrity(content: bytes) -> dict:
    blocks = [sha256_hex(content[i:i + BLOCK_SIZE]) for i in range(0, len(content), BLOCK_SIZE)]
    return {
        "algorithm": "SHA256",
        "hash": sha256_hex(content),
        "blockSize": BLOCK_SIZE,
        "blocks": blocks or [sha256_hex(b"")],
    }


def parse_asar(buf: bytes):
    _, b, _, json_len = struct.unpack_from("<4I", buf, 0)
    data_offset = 8 + b
    hdr_bytes = bytes(buf[16:16 + json_len])
    header = json.loads(hdr_bytes.decode("utf-8"))
    return header, hdr_bytes, data_offset


def build_header_blob(header: dict):
    json_bytes = json.dumps(header, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    padded_len = (len(json_bytes) + 3) & ~3
    inner_payload_size = 4 + padded_len
    inner_pickle_size = 4 + inner_payload_size
    prefix = struct.pack("<4I", 4, inner_pickle_size, inner_payload_size, len(json_bytes))
    blob = prefix + json_bytes + b"\x00" * (padded_len - len(json_bytes))
    return blob, json_bytes


def get_entry(header: dict, rel_path: str):
    cur = header
    for part in rel_path.split("/"):
        cur = cur["files"][part]
    return cur


def match_brace_end(text: str, open_idx: int) -> int:
    depth = 0
    i = open_idx
    n = len(text)
    while i < n:
        ch = text[i]
        if ch in "'\"`":
            q = ch
            i += 1
            while i < n:
                if text[i] == "\\":
                    i += 2
                    continue
                if q == "`" and text[i] == "$" and i + 1 < n and text[i + 1] == "{":
                    i = match_brace_end(text, i + 1) + 1
                    continue
                if text[i] == q:
                    break
                i += 1
        elif ch == "/" and i + 1 < n and text[i + 1] == "/":
            j = text.find("\n", i)
            i = (j if j != -1 else n) - 1
        elif ch == "/" and i + 1 < n and text[i + 1] == "*":
            j = text.find("*/", i + 2)
            i = (j if j != -1 else n) + 1
        elif ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return i
        i += 1
    raise RuntimeError("unclosed brace")


def find_chat_session_class_var(js: str) -> str:
    candidates = []
    for m in re.finditer(r"resolveModelPolicy\([a-zA-Z0-9_$]+,[a-zA-Z0-9_$]+,[a-zA-Z0-9_$]+(?:,[a-zA-Z0-9_$]+=[^)]*)?\)\{", js):
        pos = m.start()
        class_matches = list(re.finditer(r"\bclass(?:\s+[A-Za-z0-9_$]+)?(?:\s+extends\s+[A-Za-z0-9_$.]+)?\s*\{", js[max(0, pos - 600000):pos]))
        for cm in reversed(class_matches[-40:]):
            snippet = cm.group(0)
            nm = re.match(r"\bclass\s+([A-Za-z0-9_$]+)", snippet)
            if not nm:
                continue
            cname = nm.group(1)
            abs_start = max(0, pos - 600000) + cm.start()
            brace_pos = max(0, pos - 600000) + cm.end() - 1
            end = match_brace_end(js, brace_pos)
            if abs_start < pos < end:
                cls_body = js[brace_pos:end]
                if "this.options" in cls_body and "sessionId" in cls_body:
                    candidates.append((pos, cname))
                    break
    if not candidates:
        raise RuntimeError("Cannot locate ChatSession class containing resolveModelPolicy")
    # If multiple classes matched, pick the one with highest occurrence count of sessionId policy logic (or unique)
    names = sorted(set(c[1] for c in candidates))
    if len(names) != 1:
        raise RuntimeError(f"Ambiguous ChatSession class candidates: {names}")
    return names[0]


def find_electron_imports(js: str) -> dict:
    m = re.search(r'import\s*\{([^}]+)\}\s*from\s*"electron"', js[:20000])
    result = {}
    if m:
        for part in m.group(1).split(","):
            part = part.strip()
            if not part:
                continue
            if " as " in part:
                orig, alias = part.split(" as ")
                result[orig.strip()] = alias.strip()
            else:
                result[part] = part
    ns = re.search(r'import\s*\*\s*as\s*([A-Za-z0-9_$]+)\s*from\s*"electron"', js[:20000])
    ns_name = ns.group(1) if ns else None
    out = {}
    for key in ("app", "webContents", "ipcMain"):
        if key in result:
            out[key] = result[key]
        elif ns_name:
            out[key] = f"{ns_name}.{key}"
        else:
            raise RuntimeError(f"Cannot resolve electron import for {key}")
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--version", default=default_version())
    args = ap.parse_args()

    ver_dir = os.path.join(DEFAULT_BASE, args.version)
    bdir = os.path.join(PROJECT_DIR, "backup", args.version)
    b_asar_p = os.path.join(bdir, "app.asar")
    b_exe_p = os.path.join(bdir, "Qoder CN.exe")
    if os.path.exists(b_asar_p) and os.path.exists(b_exe_p):
        asar_path, exe_path = b_asar_p, b_exe_p
    else:
        asar_path = os.path.join(ver_dir, "resources", "app.asar")
        exe_path = os.path.join(ver_dir, "Qoder CN.exe")

    with open(asar_path, "rb") as f:
        asar = f.read()
    with open(exe_path, "rb") as f:
        exe = f.read()

    header, hdr_bytes, data_offset = parse_asar(asar)
    orig_hdr_sha = sha256_hex(hdr_bytes)

    # 1. Verify exe embedded hash matches original header sha256 and is unique
    exe_re = re.compile(rb'\[\{"file":"resources\\\\app\.asar","alg":"SHA256","value":"([0-9a-f]{64})"\}\]')
    exe_matches = list(exe_re.finditer(exe))
    if len(exe_matches) != 1:
        raise RuntimeError(f"Expected 1 integrity record in exe, found {len(exe_matches)}")
    exe_hash_val = exe_matches[0].group(1).decode("ascii")
    if exe_hash_val != orig_hdr_sha:
        raise RuntimeError(f"exe embedded hash {exe_hash_val} != asar header sha {orig_hdr_sha}")

    # 2. Build patched electronMain.js by appending payload (original bytes untouched)
    orig_js_bytes = asar[data_offset + int(get_entry(header, "out/main/electronMain.js")["offset"]):][:get_entry(header, "out/main/electronMain.js")["size"]]
    js_text = orig_js_bytes.decode("utf-8")

    for token in ("__seFs", "__sePath", "__SeAls", "__installQoderSessionEffort", "__installQoderPromptSlim", "__QPS_BASE_PROMPT", "__qpsTransformSessionOptions"):
        if token in js_text:
            raise RuntimeError(f"Token collision in bundle: {token}")

    electron_names = find_electron_imports(js_text)
    cls_var = find_chat_session_class_var(js_text)
    d8n_var = None
    for m in re.finditer(r"function\s+([A-Za-z0-9_$]+)\([A-Za-z0-9_$]+,[A-Za-z0-9_$]+,[A-Za-z0-9_$]+,[A-Za-z0-9_$]+\)\{", js_text):
        body_head = js_text[m.end():m.end() + 2000]
        if "chatModelPreferencesGet" in body_head and "chatModelPreferencesSave" in body_head:
            d8n_var = m.group(1)
            break
    if not d8n_var:
        raise RuntimeError("Cannot locate model preference handler registration function (d8n)")

    qps_candidates = []
    for m in re.finditer(r"let\s+([A-Za-z0-9_$]+)\s*=\s*class(?:\s+[A-Za-z0-9_$]+)?\s+extends\s+[A-Za-z0-9_$.]+\s*\{", js_text):
        pre = js_text[max(0, m.start() - 300):m.start()]
        if "qoderAgentService" not in pre:
            continue
        try:
            brace_pos = m.end() - 1
            body = js_text[brace_pos:match_brace_end(js_text, brace_pos)]
        except RuntimeError:
            continue
        if "createSessionInternal(" in body and "wrapSdkQuery(" in body:
            qps_candidates.append(m.group(1))
    qps_names = sorted(set(qps_candidates))
    if len(qps_names) != 1:
        raise RuntimeError(f"Expected 1 QoderAgentService class var, found {qps_names}")
    qps_var = qps_names[0]

    anchor_pos = js_text.find('async createRequest(e){if(e.mode==="fork"&&!e.forkSource)throw new Error("EXECUTION_FORK_SOURCE_MISSING")')
    if anchor_pos < 0:
        raise RuntimeError("Cannot locate iVr createRequest anchor")
    prior_classes = list(re.finditer(r"\bclass\s+([A-Za-z0-9_$]+)\s*\{", js_text[:anchor_pos]))
    rt_var = None
    for m in reversed(prior_classes[-80:]):
        try:
            cend = match_brace_end(js_text, m.end() - 1)
        except RuntimeError:
            continue
        if m.end() - 1 < anchor_pos < cend:
            rt_var = m.group(1)
            break
    if not rt_var:
        raise RuntimeError("Cannot locate innermost createRequest runtime class var")

    payload_path = os.path.join(PROJECT_DIR, "payload.js")
    with open(payload_path, encoding="utf-8") as pf:
        payload_src = pf.read()
    prompt_slim_path = os.path.join(PROJECT_DIR, "prompt-slim.js")
    with open(prompt_slim_path, encoding="utf-8") as pf:
        prompt_slim_src = pf.read()

    call_src = (
        "\nimport * as __seFs from \"node:fs\";\n"
        "import * as __sePath from \"node:path\";\n"
        "import { AsyncLocalStorage as __SeAls } from \"node:async_hooks\";\n"
        + payload_src + "\n" + prompt_slim_src + "\n"
        ";(function(){try{__installQoderSessionEffort({"
        "fs:__seFs,path:__sePath,AlsClass:__SeAls,"
        f"ipcMain:{electron_names['ipcMain']},"
        f"webContentsClass:{electron_names['webContents']},"
        f"app:{electron_names['app']},"
        f"chatSessionClass:{cls_var},"
        f"d8nRef:{{get:function(){{return {d8n_var};}},set:function(f){{{d8n_var}=f;}}}}"
        "});}catch(e){try{console.error('[sess-effort] top-level install error',e);}catch(_){}}})();\n"
        + (
            ';(function(){try{if(!__installQoderPromptSlim({qoderAgentServiceClassRef:{get:function(){return '
            + qps_var
            + '}},createRequestRuntimeClassRef:{get:function(){return '
            + rt_var
            + '}},fs:__seFs,logPath:__sePath.join('
            + electron_names['app']
            + '.getPath("userData"),"prompt-slim.log")}))console.error("[prompt-slim] install returned false");}catch(e){try{console.error("[prompt-slim] install error",e);}catch(_){}}})();\n'
        )
    )
    new_js_bytes = orig_js_bytes + call_src.encode("utf-8")

    # 3. Rebuild asar: header + original data region (untouched) + appended new electronMain.js
    orig_data_region = asar[data_offset:]
    new_entry = dict(get_entry(header, "out/main/electronMain.js"))
    new_entry["size"] = len(new_js_bytes)
    new_entry["offset"] = str(len(orig_data_region))
    new_entry["integrity"] = file_integrity(new_js_bytes)
    header["files"]["out"]["files"]["main"]["files"]["electronMain.js"] = new_entry

    new_hdr_blob, new_hdr_json_bytes = build_header_blob(header)
    new_hdr_sha = sha256_hex(new_hdr_json_bytes)
    new_asar = new_hdr_blob + orig_data_region + new_js_bytes

    # 4. Self-verify new asar structure & file integrity hashes
    v_header, v_hdr_bytes, v_data_offset = parse_asar(new_asar)
    assert sha256_hex(v_hdr_bytes) == new_hdr_sha
    assert v_header["files"]["out"]["files"]["main"]["files"]["electronMain.js"]["offset"] == str(len(orig_data_region))

    sample_paths = ["package.json", "out/main/electronMain.js", "out/preload/index.cjs"]
    chunk_files = v_header["files"]["out"]["files"]["main"]["files"].get("chunks", {}).get("files", {})
    sample_paths.extend("out/main/chunks/" + name for name in sorted(chunk_files)[:2])
    for p in sample_paths:
        e = get_entry(v_header, p)
        off = v_data_offset + int(e["offset"])
        content = new_asar[off:off + e["size"]]
        assert len(content) == e["size"], f"size mismatch {p}"
        assert file_integrity(content) == e["integrity"], f"integrity mismatch {p}"

    # 5. Patch exe embedded hash (exact 64-byte replacement, nothing else changes)
    em = exe_matches[0]
    val_start, val_end = em.span(1)
    new_exe = exe[:val_start] + new_hdr_sha.encode("ascii") + exe[val_end:]
    assert len(new_exe) == len(exe)
    diff_positions = [i for i in range(len(exe)) if exe[i] != new_exe[i]]
    assert all(val_start <= i < val_end for i in diff_positions), "Unexpected byte changes in exe"

    stage_dir = os.path.join(PROJECT_DIR, "stage")
    os.makedirs(stage_dir, exist_ok=True)
    out_asar = os.path.join(stage_dir, "app.asar")
    out_exe = os.path.join(stage_dir, "Qoder CN.exe")
    with open(out_asar, "wb") as f:
        f.write(new_asar)
    with open(out_exe, "wb") as f:
        f.write(new_exe)

    manifest = {
        "version": args.version,
        "builtAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "targetDir": ver_dir,
        "orig": {
            "asarSha256": sha256_hex(asar),
            "exeSha256": sha256_hex(exe),
            "headerSha256": orig_hdr_sha,
        },
        "patched": {
            "asarSha256": sha256_hex(new_asar),
            "exeSha256": sha256_hex(new_exe),
            "headerSha256": new_hdr_sha,
        },
        "symbols": {
            "electron": electron_names,
            "chatSessionClass": cls_var,
            "prefsIpcRegistrar": d8n_var,
        },
    }
    with open(os.path.join(stage_dir, "manifest.json"), "w", encoding="utf-8") as f:
        json.dump(manifest, f, ensure_ascii=False, indent=2)

    print("BUILD OK")
    print("  symbols:", manifest["symbols"])
    print("  new header sha256:", new_hdr_sha)
    print("  stage asar sha256:", manifest["patched"]["asarSha256"])
    print("  stage exe sha256 :", manifest["patched"]["exeSha256"])
    print("  exe diff bytes   :", len(diff_positions), "(expected <=64)")


if __name__ == "__main__":
    main()
