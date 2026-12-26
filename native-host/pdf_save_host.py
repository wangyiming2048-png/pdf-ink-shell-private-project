#!/usr/bin/env python3
"""
Chrome Native Messaging Host for Chrome PDF Ink Bridge.
Zero third-party dependencies (Python 3 standard library only).
Supports chunked base64 streaming over chrome.runtime.connectNative()
and atomic in-place PDF replacement via os.replace().
"""

import base64
import ctypes
import json
import os
import sqlite3
import stat
import struct
import sys
import time
from pathlib import Path
from urllib.parse import unquote, urlparse

HOST_VERSION = "1.3.0"
SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
DEFAULT_ECDICT_PATH = os.path.join(SCRIPT_DIR, "ecdict.db")

if sys.platform == "win32":
    import msvcrt

    msvcrt.setmode(sys.stdin.fileno(), os.O_BINARY)
    msvcrt.setmode(sys.stdout.fileno(), os.O_BINARY)


def file_url_to_local_path(file_url: str) -> str:
    """Convert a file:/// URL (including Chinese/Unicode chars) to a local OS path."""
    if not isinstance(file_url, str) or not file_url.strip():
        raise ValueError("Missing fileUrl")

    parsed = urlparse(file_url)
    if parsed.scheme.lower() != "file":
        raise ValueError("Only file:// URLs are allowed")

    raw_path = unquote(parsed.path)
    if sys.platform == "win32":
        # Handle UNC paths like file://server/share/doc.pdf
        if parsed.netloc and parsed.netloc.lower() != "localhost":
            local_path = f"\\\\{parsed.netloc}{raw_path.replace('/', os.sep)}"
        else:
            # Strip leading slash before Windows drive letter: /D:/foo -> D:\foo
            if len(raw_path) >= 3 and raw_path[0] == "/" and raw_path[2] == ":":
                raw_path = raw_path[1:]
            local_path = raw_path.replace("/", os.sep)
    else:
        local_path = raw_path

    abs_path = os.path.abspath(local_path)
    if not abs_path.lower().endswith(".pdf"):
        raise ValueError("Security check failed: target file must end with .pdf")
    parent_dir = os.path.dirname(abs_path)
    if not parent_dir or not os.path.isdir(parent_dir):
        raise ValueError(f"Parent directory does not exist: {parent_dir}")
    return abs_path


def is_file_readonly(path: str) -> bool:
    if not path or not os.path.exists(path):
        return False
    if sys.platform == "win32":
        attrs = ctypes.windll.kernel32.GetFileAttributesW(path)
        if attrs != 0xFFFFFFFF:
            return bool(attrs & 0x1)
    return not os.access(path, os.W_OK)


def clear_file_readonly(path: str) -> bool:
    if not path or not os.path.exists(path):
        return False
    if sys.platform == "win32":
        attrs = ctypes.windll.kernel32.GetFileAttributesW(path)
        if attrs != 0xFFFFFFFF and (attrs & 0x1):
            next_attrs = attrs & ~0x1
            if next_attrs == 0:
                next_attrs = 0x80  # FILE_ATTRIBUTE_NORMAL
            ctypes.windll.kernel32.SetFileAttributesW(path, next_attrs)
    if is_file_readonly(path):
        try:
            mode = os.stat(path).st_mode
            os.chmod(path, mode | stat.S_IWRITE | stat.S_IREAD)
        except OSError:
            pass
    return not is_file_readonly(path)


def read_message():
    raw_len = sys.stdin.buffer.read(4)
    if not raw_len or len(raw_len) < 4:
        return None
    msg_len = struct.unpack("<I", raw_len)[0]
    if msg_len == 0:
        return None
    raw_msg = sys.stdin.buffer.read(msg_len)
    if len(raw_msg) < msg_len:
        return None
    return json.loads(raw_msg.decode("utf-8"))


def send_message(payload: dict):
    encoded = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    sys.stdout.buffer.write(struct.pack("<I", len(encoded)))
    sys.stdout.buffer.write(encoded)
    sys.stdout.buffer.flush()


class EcdictLookup:
    """Zero-dependency SQLite ECDICT reader with exchange & inflection lemmatization."""

    COLUMNS = (
        "word, phonetic, definition, translation, pos, collins, oxford, tag, exchange"
    )

    def __init__(self, db_path: str | None = None):
        self.db_path = db_path or os.environ.get("PDF_INK_ECDICT_PATH") or DEFAULT_ECDICT_PATH
        self._conn = None

    def is_available(self) -> bool:
        return os.path.isfile(self.db_path)

    def _get_conn(self):
        if self._conn is not None:
            return self._conn
        if not self.is_available():
            return None
        uri = f"{Path(self.db_path).resolve().as_uri()}?mode=ro"
        conn = sqlite3.connect(uri, uri=True, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        self._conn = conn
        return conn

    def _query_one(self, conn, word: str):
        cur = conn.execute(
            f"SELECT {self.COLUMNS} FROM stardict WHERE word = ? COLLATE NOCASE LIMIT 1",
            (word,),
        )
        return cur.fetchone()

    @staticmethod
    def _parse_lemma_from_exchange(exchange: str | None) -> str | None:
        if not exchange:
            return None
        for part in exchange.split("/"):
            if part.startswith("0:") and len(part) > 2:
                return part[2:].strip()
        return None

    @staticmethod
    def _candidate_stems(word: str) -> list[str]:
        w = word.lower()
        cands = []
        if len(w) <= 3:
            return cands
        if w.endswith("ies") and len(w) > 4:
            cands.append(w[:-3] + "y")
        if w.endswith("ied") and len(w) > 4:
            cands.append(w[:-3] + "y")
        if w.endswith("ves") and len(w) > 4:
            cands.extend([w[:-3] + "f", w[:-3] + "fe"])
        if w.endswith("es") and len(w) > 4:
            cands.extend([w[:-2], w[:-1]])
        if w.endswith("s") and not w.endswith("ss"):
            cands.append(w[:-1])
        if w.endswith("ing") and len(w) >= 5:
            stem = w[:-3]
            cands.extend([stem, stem + "e"])
            if len(stem) >= 2 and stem[-1] == stem[-2]:
                cands.append(stem[:-1])
        if w.endswith("ed") and len(w) > 4:
            stem = w[:-2]
            cands.extend([stem, stem + "e"])
            if len(stem) >= 2 and stem[-1] == stem[-2]:
                cands.append(stem[:-1])
        if w.endswith("ily") and len(w) > 4:
            cands.append(w[:-3] + "y")
        if w.endswith("ly") and len(w) > 4:
            cands.append(w[:-2])
        if w.endswith("ier") and len(w) > 4:
            cands.append(w[:-3] + "y")
        if w.endswith("er") and len(w) > 4:
            stem = w[:-2]
            cands.extend([stem, stem + "e"])
            if len(stem) >= 2 and stem[-1] == stem[-2]:
                cands.append(stem[:-1])
        if w.endswith("iest") and len(w) > 5:
            cands.append(w[:-4] + "y")
        if w.endswith("est") and len(w) > 5:
            stem = w[:-3]
            cands.extend([stem, stem + "e"])
            if len(stem) >= 2 and stem[-1] == stem[-2]:
                cands.append(stem[:-1])
        return list(dict.fromkeys(cands))

    @staticmethod
    def _row_to_dict(row) -> dict:
        return {
            "word": row["word"] or "",
            "phonetic": row["phonetic"] or "",
            "definition": row["definition"] or "",
            "translation": row["translation"] or "",
            "pos": row["pos"] or "",
            "collins": row["collins"] or 0,
            "oxford": row["oxford"] or 0,
            "tag": row["tag"] or "",
            "exchange": row["exchange"] or "",
        }

    def lookup(self, raw_word: str) -> dict:
        query = (raw_word or "").strip().strip(".,;:!?\"'()[]{}")
        if not query:
            return {"ok": True, "found": False, "dbReady": self.is_available(), "query": raw_word}

        conn = self._get_conn()
        if conn is None:
            return {
                "ok": True,
                "found": False,
                "dbReady": False,
                "query": query,
                "reason": "ecdict_missing",
            }

        row = self._query_one(conn, query)
        matched_via = "exact"
        lemma_entry = None

        if row is not None:
            lemma_word = self._parse_lemma_from_exchange(row["exchange"])
            if lemma_word and lemma_word.lower() != (row["word"] or "").lower():
                lrow = self._query_one(conn, lemma_word)
                if lrow is not None:
                    lemma_entry = self._row_to_dict(lrow)
        else:
            for stem in self._candidate_stems(query):
                srow = self._query_one(conn, stem)
                if srow is not None:
                    row = srow
                    matched_via = f"stem:{stem}"
                    break

        if row is None:
            return {"ok": True, "found": False, "dbReady": True, "query": query}

        entry = self._row_to_dict(row)
        # If inflected word lacks phonetic/full translation, enrich from lemma
        if lemma_entry:
            if not entry["phonetic"]:
                entry["phonetic"] = lemma_entry["phonetic"]
            if not entry["definition"]:
                entry["definition"] = lemma_entry["definition"]
            if not entry["collins"]:
                entry["collins"] = lemma_entry["collins"]
            if not entry["tag"]:
                entry["tag"] = lemma_entry["tag"]

        return {
            "ok": True,
            "found": True,
            "dbReady": True,
            "query": query,
            "matchedVia": matched_via,
            "entry": entry,
            "lemma": lemma_entry,
        }

    def close(self):
        if self._conn is not None:
            try:
                self._conn.close()
            except Exception:
                pass
            self._conn = None


class SaveSessionManager:
    def __init__(self, ecdict: EcdictLookup | None = None):
        self.sessions = {}
        self.ecdict = ecdict or EcdictLookup()

    def handle_request(self, msg: dict) -> dict:
        action = msg.get("action")
        if action == "ping":
            return {
                "ok": True,
                "version": HOST_VERSION,
                "ecdictReady": self.ecdict.is_available(),
            }
        if action == "dict_lookup":
            return self.ecdict.lookup(msg.get("word", ""))
        if action == "check_file":
            target_path = file_url_to_local_path(msg.get("fileUrl", ""))
            return {
                "ok": True,
                "exists": os.path.exists(target_path),
                "readOnly": is_file_readonly(target_path),
                "targetPath": target_path,
            }
        if action == "clear_readonly":
            target_path = file_url_to_local_path(msg.get("fileUrl", ""))
            if not os.path.exists(target_path):
                raise FileNotFoundError(f"Target file does not exist: {target_path}")
            cleared = clear_file_readonly(target_path)
            if not cleared:
                return {
                    "ok": False,
                    "readOnly": True,
                    "targetPath": target_path,
                    "error": "无法清除只读属性，请检查系统权限或文件是否被其他程序占用",
                }
            return {
                "ok": True,
                "readOnly": False,
                "targetPath": target_path,
            }

        session_id = str(msg.get("id", "default"))
        if action == "start":
            return self._start(
                session_id,
                msg.get("fileUrl", ""),
                bool(msg.get("allowClearReadOnly", False)),
            )
        if action == "chunk":
            return self._chunk(session_id, msg.get("data", ""))
        if action == "commit":
            return self._commit(session_id)
        if action == "abort":
            return self._abort(session_id)

        return {"ok": False, "error": f"Unknown action: {action}"}

    def _start(self, session_id: str, file_url: str, allow_clear_readonly: bool = False) -> dict:
        self._cleanup_session(session_id)
        target_path = file_url_to_local_path(file_url)
        if os.path.exists(target_path) and is_file_readonly(target_path) and not allow_clear_readonly:
            return {
                "ok": False,
                "id": session_id,
                "code": "READONLY_TARGET",
                "targetPath": target_path,
                "error": "目标 PDF 带有“只读”属性，需要解除只读后才能覆盖保存",
            }
        safe_id = "".join(c for c in session_id if c.isalnum() or c in ("-", "_"))[:32] or "tmp"
        tmp_path = f"{target_path}.inkbridge.{safe_id}.tmp"
        fh = open(tmp_path, "wb")
        self.sessions[session_id] = {
            "target_path": target_path,
            "tmp_path": tmp_path,
            "fh": fh,
            "bytes_written": 0,
            "header": b"",
            "allow_clear_readonly": allow_clear_readonly,
        }
        return {"ok": True, "id": session_id, "targetPath": target_path}

    def _chunk(self, session_id: str, b64_data: str) -> dict:
        sess = self.sessions.get(session_id)
        if not sess:
            return {"ok": False, "id": session_id, "error": "Session not found"}
        raw = base64.b64decode(b64_data)
        if len(sess["header"]) < 5:
            needed = 5 - len(sess["header"])
            sess["header"] += raw[:needed]
        sess["fh"].write(raw)
        sess["bytes_written"] += len(raw)
        return {"ok": True, "id": session_id, "bytesWritten": sess["bytes_written"]}

    def _commit(self, session_id: str) -> dict:
        sess = self.sessions.pop(session_id, None)
        if not sess:
            return {"ok": False, "id": session_id, "error": "Session not found"}
        fh = sess["fh"]
        tmp_path = sess["tmp_path"]
        target_path = sess["target_path"]
        try:
            fh.flush()
            os.fsync(fh.fileno())
            fh.close()

            if sess["bytes_written"] < 16 or not sess["header"].startswith(b"%PDF-"):
                raise ValueError("Invalid PDF payload: missing %PDF- header")

            if sess.get("allow_clear_readonly") and os.path.exists(target_path) and is_file_readonly(target_path):
                clear_file_readonly(target_path)

            # Retry briefly in case Windows Explorer/AV holds a transient read handle
            last_err = None
            for attempt in range(6):
                try:
                    os.replace(tmp_path, target_path)
                    last_err = None
                    break
                except PermissionError as exc:
                    last_err = exc
                    if is_file_readonly(target_path):
                        break
                    time.sleep(0.15 * (attempt + 1))

            if last_err is not None:
                if is_file_readonly(target_path):
                    if os.path.exists(tmp_path):
                        try:
                            os.remove(tmp_path)
                        except OSError:
                            pass
                    return {
                        "ok": False,
                        "id": session_id,
                        "code": "READONLY_TARGET",
                        "targetPath": target_path,
                        "error": "目标 PDF 带有“只读”属性，需要解除只读后才能覆盖保存",
                    }
                raise last_err

            return {
                "ok": True,
                "id": session_id,
                "targetPath": target_path,
                "bytesWritten": sess["bytes_written"],
            }
        except Exception:
            try:
                if not fh.closed:
                    fh.close()
            except Exception:
                pass
            if os.path.exists(tmp_path):
                try:
                    os.remove(tmp_path)
                except OSError:
                    pass
            raise

    def _abort(self, session_id: str) -> dict:
        self._cleanup_session(session_id)
        return {"ok": True, "id": session_id}

    def _cleanup_session(self, session_id: str):
        sess = self.sessions.pop(session_id, None)
        if not sess:
            return
        try:
            if not sess["fh"].closed:
                sess["fh"].close()
        except Exception:
            pass
        if os.path.exists(sess["tmp_path"]):
            try:
                os.remove(sess["tmp_path"])
            except OSError:
                pass

    def cleanup_all(self):
        for sid in list(self.sessions.keys()):
            self._cleanup_session(sid)
        self.ecdict.close()


def main():
    manager = SaveSessionManager()
    try:
        while True:
            msg = read_message()
            if msg is None:
                break
            try:
                resp = manager.handle_request(msg)
            except Exception as exc:
                resp = {"ok": False, "id": msg.get("id"), "error": str(exc)}
            send_message(resp)
    finally:
        manager.cleanup_all()


if __name__ == "__main__":
    main()
