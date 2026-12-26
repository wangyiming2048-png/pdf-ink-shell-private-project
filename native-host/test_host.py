import base64
import json
import os
import sqlite3
import struct
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HOST_SCRIPT = Path(__file__).parent / "pdf_save_host.py"


def create_mock_ecdict(db_path: Path):
    conn = sqlite3.connect(str(db_path))
    conn.execute(
        """
        CREATE TABLE stardict (
            id INTEGER PRIMARY KEY,
            word VARCHAR(64) NOT NULL UNIQUE COLLATE NOCASE,
            sw VARCHAR(64),
            phonetic VARCHAR(64),
            definition TEXT,
            translation TEXT,
            pos VARCHAR(16),
            collins INTEGER,
            oxford INTEGER,
            tag VARCHAR(64),
            bnc INTEGER,
            frq INTEGER,
            exchange TEXT,
            detail TEXT,
            audio TEXT
        )
        """
    )
    rows = [
        (
            1,
            "nucleophilic",
            "nucleophilic",
            "ˌnjuːkliəˈfɪlɪk",
            "Having a tendency to donate electrons to an electron-deficient atom.",
            "adj. [化] 亲核的；亲核试剂的",
            "j:100",
            1,
            0,
            "gre",
            0,
            0,
            "",
            None,
            None,
        ),
        (
            2,
            "substitute",
            "substitute",
            "ˈsʌbstɪtjuːt",
            "A person or thing acting or serving in place of another.",
            "n. 代替者；代用品\nv. 代替；取代",
            "n:60/v:40",
            3,
            1,
            "cet4 cet6 toefl ielts gre",
            2000,
            2100,
            "p:substituted/d:substituted/i:substituting/3:substitutes/s:substitutes",
            None,
            None,
        ),
        (
            3,
            "substituted",
            "substituted",
            "",
            "",
            "v. 代替（substitute 的过去式和过去分词）\nadj. [化] 取代的",
            "",
            0,
            0,
            "",
            0,
            0,
            "0:substitute/1:pd",
            None,
            None,
        ),
        (
            4,
            "halide",
            "halide",
            "ˈhælaɪd",
            "A binary compound of a halogen with another element.",
            "n. [化] 卤化物",
            "n:100",
            0,
            0,
            "gre",
            0,
            0,
            "s:halides",
            None,
            None,
        ),
        (5, "happy", "happy", "ˈhæpi", "Feeling pleasure.", "adj. 快乐的", "j:100", 5, 1, "zk gk", 1000, 1000, "", None, None),
        (6, "big", "big", "bɪɡ", "Of considerable size.", "adj. 大的", "j:100", 5, 1, "zk gk", 500, 500, "", None, None),
        (7, "use", "use", "juːz", "Take or consume.", "v. 使用", "v:100", 5, 1, "zk gk", 200, 200, "", None, None),
    ]
    conn.executemany(
        "INSERT INTO stardict VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        rows,
    )
    conn.commit()
    conn.close()


def encode_native_message(obj: dict) -> bytes:
    body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
    return struct.pack("<I", len(body)) + body


def decode_native_messages(stream_bytes: bytes) -> list[dict]:
    out = []
    idx = 0
    while idx + 4 <= len(stream_bytes):
        length = struct.unpack("<I", stream_bytes[idx : idx + 4])[0]
        idx += 4
        payload = stream_bytes[idx : idx + length]
        idx += length
        out.append(json.loads(payload.decode("utf-8")))
    return out


class TestPdfSaveHost(unittest.TestCase):
    def _run_host(self, messages: list[dict], env_extra: dict | None = None) -> list[dict]:
        stdin_data = b"".join(encode_native_message(m) for m in messages)
        env = os.environ.copy()
        if env_extra:
            env.update(env_extra)
        proc = subprocess.run(
            [sys.executable, str(HOST_SCRIPT)],
            input=stdin_data,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
            check=True,
        )
        return decode_native_messages(proc.stdout)

    def test_ping(self):
        resps = self._run_host([{"action": "ping"}])
        self.assertEqual(len(resps), 1)
        self.assertTrue(resps[0]["ok"])
        self.assertIn("ecdictReady", resps[0])

    def test_ecdict_exact_lemma_stem_and_missing(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            db_path = Path(tmpdir) / "ecdict.db"
            create_mock_ecdict(db_path)
            env = {"PDF_INK_ECDICT_PATH": str(db_path)}

            resps = self._run_host(
                [
                    {"action": "ping"},
                    {"action": "dict_lookup", "word": "Nucleophilic."},
                    {"action": "dict_lookup", "word": "substituted"},
                    {"action": "dict_lookup", "word": "halides"},
                    {"action": "dict_lookup", "word": "organohalide"},
                ],
                env_extra=env,
            )
            self.assertTrue(resps[0]["ecdictReady"])

            exact = resps[1]
            self.assertTrue(exact["found"])
            self.assertEqual(exact["entry"]["word"], "nucleophilic")
            self.assertEqual(exact["entry"]["phonetic"], "ˌnjuːkliəˈfɪlɪk")

            lemma_linked = resps[2]
            self.assertTrue(lemma_linked["found"])
            self.assertEqual(lemma_linked["entry"]["phonetic"], "ˈsʌbstɪtjuːt")
            self.assertEqual(lemma_linked["lemma"]["word"], "substitute")

            stemmed = resps[3]
            self.assertTrue(stemmed["found"])
            self.assertEqual(stemmed["entry"]["word"], "halide")
            self.assertTrue(stemmed["matchedVia"].startswith("stem:"))

            unknown = resps[4]
            self.assertFalse(unknown["found"])
            self.assertTrue(unknown["dbReady"])

    def test_ecdict_uri_special_chars_and_extra_stems(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            special_dir = Path(tmpdir) / "dict #1 100%"
            special_dir.mkdir()
            db_path = special_dir / "ecdict.db"
            create_mock_ecdict(db_path)
            env = {"PDF_INK_ECDICT_PATH": str(db_path)}

            resps = self._run_host(
                [
                    {"action": "dict_lookup", "word": "happily"},
                    {"action": "dict_lookup", "word": "bigger"},
                    {"action": "dict_lookup", "word": "using"},
                ],
                env_extra=env,
            )
            self.assertTrue(resps[0]["found"])
            self.assertEqual(resps[0]["entry"]["word"], "happy")
            self.assertTrue(resps[1]["found"])
            self.assertEqual(resps[1]["entry"]["word"], "big")
            self.assertTrue(resps[2]["found"])
            self.assertEqual(resps[2]["entry"]["word"], "use")

    def test_ecdict_missing_db_graceful(self):
        resps = self._run_host(
            [{"action": "dict_lookup", "word": "test"}],
            env_extra={"PDF_INK_ECDICT_PATH": "Z:\\definitely_nonexistent_ecdict.db"},
        )
        self.assertTrue(resps[0]["ok"])
        self.assertFalse(resps[0]["found"])
        self.assertFalse(resps[0]["dbReady"])

    def test_chunked_atomic_overwrite_with_unicode_path(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            pdf_path = Path(tmpdir) / "2026-12-06_有机化学_格氏试剂.pdf"
            pdf_path.write_bytes(b"%PDF-1.7\noriginal content\n%%EOF\n")

            file_url = pdf_path.as_uri()
            # Simulate a multi-chunk PDF payload (> 2 chunks)
            new_pdf = b"%PDF-1.7\n" + (b"A" * 150000) + b"\n%%EOF\n"
            chunk_size = 60000
            chunks = [
                base64.b64encode(new_pdf[i : i + chunk_size]).decode("ascii")
                for i in range(0, len(new_pdf), chunk_size)
            ]

            msgs = [{"action": "start", "id": "save1", "fileUrl": file_url}]
            for c in chunks:
                msgs.append({"action": "chunk", "id": "save1", "data": c})
            msgs.append({"action": "commit", "id": "save1"})

            resps = self._run_host(msgs)
            self.assertTrue(all(r["ok"] for r in resps), resps)
            self.assertEqual(pdf_path.read_bytes(), new_pdf)
            # Ensure no leftover .tmp files
            leftovers = list(Path(tmpdir).glob("*.tmp"))
            self.assertEqual(leftovers, [])

    def test_reject_non_pdf_path(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            txt_path = Path(tmpdir) / "secret.txt"
            txt_path.write_text("do not touch", encoding="utf-8")
            resps = self._run_host(
                [{"action": "start", "id": "bad1", "fileUrl": txt_path.as_uri()}]
            )
            self.assertFalse(resps[0]["ok"])
            self.assertIn(".pdf", resps[0]["error"])

    def test_reject_corrupted_non_pdf_header(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            pdf_path = Path(tmpdir) / "valid.pdf"
            original = b"%PDF-1.7\noriginal\n%%EOF\n"
            pdf_path.write_bytes(original)
            resps = self._run_host(
                [
                    {"action": "start", "id": "badhdr", "fileUrl": pdf_path.as_uri()},
                    {
                        "action": "chunk",
                        "id": "badhdr",
                        "data": base64.b64encode(b"NOT_A_PDF_AT_ALL_123456").decode("ascii"),
                    },
                    {"action": "commit", "id": "badhdr"},
                ]
            )
            self.assertFalse(resps[-1]["ok"])
            # Original PDF must remain untouched!
            self.assertEqual(pdf_path.read_bytes(), original)
            self.assertEqual(list(Path(tmpdir).glob("*.tmp")), [])

    def test_readonly_detect_and_clear_unlock(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            pdf_path = Path(tmpdir) / "readonly_lecture.pdf"
            original = b"%PDF-1.7\nreadonly original\n%%EOF\n"
            updated = b"%PDF-1.7\nunlocked updated\n%%EOF\n"
            pdf_path.write_bytes(original)
            os.chmod(pdf_path, 0o444)
            try:
                file_url = pdf_path.as_uri()
                # 1. check_file detects readOnly=True, and start rejects cleanly with READONLY_TARGET
                resps1 = self._run_host(
                    [
                        {"action": "check_file", "fileUrl": file_url},
                        {"action": "start", "id": "ro1", "fileUrl": file_url},
                    ]
                )
                self.assertTrue(resps1[0]["ok"])
                self.assertTrue(resps1[0]["readOnly"])
                self.assertFalse(resps1[1]["ok"])
                self.assertEqual(resps1[1].get("code"), "READONLY_TARGET")

                # 2. clear_readonly removes flag, and subsequent atomic save succeeds
                resps2 = self._run_host(
                    [
                        {"action": "clear_readonly", "fileUrl": file_url},
                        {"action": "start", "id": "ro2", "fileUrl": file_url},
                        {
                            "action": "chunk",
                            "id": "ro2",
                            "data": base64.b64encode(updated).decode("ascii"),
                        },
                        {"action": "commit", "id": "ro2"},
                    ]
                )
                self.assertTrue(all(r["ok"] for r in resps2), resps2)
                self.assertFalse(resps2[0]["readOnly"])
                self.assertEqual(pdf_path.read_bytes(), updated)
            finally:
                try:
                    os.chmod(pdf_path, 0o666)
                except OSError:
                    pass


if __name__ == "__main__":
    unittest.main()
