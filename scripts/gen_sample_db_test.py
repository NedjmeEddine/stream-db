import hashlib
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest

SCRIPT = os.path.join(os.path.dirname(__file__), "gen_sample_db.py")


class GenSampleDbTest(unittest.TestCase):
    def test_demo_deterministic_schema_size_and_queries(self):
        with tempfile.TemporaryDirectory() as tmp:
            out1 = os.path.join(tmp, "demo1.sqlite")
            out2 = os.path.join(tmp, "demo2.sqlite")
            for out in (out1, out2):
                subprocess.run(
                    [sys.executable, SCRIPT, "--profile", "demo", "--page-size", "8192", "--out", out],
                    check=True,
                )

            size = os.path.getsize(out1)
            self.assertGreaterEqual(size, 13 * 1024 * 1024, f"demo DB too small: {size}")
            self.assertLessEqual(size, 17 * 1024 * 1024, f"demo DB too large: {size}")

            with open(out1, "rb") as f1, open(out2, "rb") as f2:
                h1 = hashlib.sha256(f1.read()).hexdigest()
                h2 = hashlib.sha256(f2.read()).hexdigest()
            self.assertEqual(h1, h2, "demo DB generation must be byte-for-byte deterministic")

            conn = sqlite3.connect(out1)
            try:
                page_size = conn.execute("PRAGMA page_size").fetchone()[0]
                self.assertEqual(page_size, 8192)

                # Indexed point lookup
                row = conn.execute(
                    "SELECT id, sku, category, price_cents FROM products WHERE id = ?",
                    (4242,),
                ).fetchone()
                self.assertIsNotNone(row)
                self.assertEqual(row[0], 4242)
                self.assertEqual(row[1], "SKU-004242")

                # Indexed range + JOIN
                joined = conn.execute(
                    "SELECT p.sku, COUNT(e.id) "
                    "FROM products p JOIN events e ON e.product_id = p.id "
                    "WHERE p.category = 'optics' AND p.price_cents BETWEEN 1000 AND 5000 "
                    "GROUP BY p.id ORDER BY p.id LIMIT 5"
                ).fetchall()
                self.assertGreater(len(joined), 0)

                # FTS5 MATCH
                fts = conn.execute(
                    "SELECT product_id, title FROM docs_fts WHERE docs_fts MATCH 'quantum' ORDER BY product_id LIMIT 5"
                ).fetchall()
                self.assertGreater(len(fts), 0)

                # 0x00..0xFF BLOB round-trip
                blob = conn.execute(
                    "SELECT data FROM binary_assets WHERE name = 'byte_ramp_256'"
                ).fetchone()[0]
                self.assertEqual(blob, bytes(range(256)))
            finally:
                conn.close()

    def test_secondary_profile_and_page_size_override(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = os.path.join(tmp, "secondary.sqlite")
            subprocess.run(
                [sys.executable, SCRIPT, "--profile", "secondary", "--page-size", "4096", "--out", out],
                check=True,
            )
            conn = sqlite3.connect(out)
            try:
                self.assertEqual(conn.execute("PRAGMA page_size").fetchone()[0], 4096)
                row = conn.execute(
                    "SELECT tag, body FROM notes WHERE tag = 'secondary-check'"
                ).fetchone()
                self.assertEqual(row, ("secondary-check", "isolated-opfs-ok"))
            finally:
                conn.close()


if __name__ == "__main__":
    unittest.main()
