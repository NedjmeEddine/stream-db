#!/usr/bin/env python3
"""Deterministic sample SQLite database generator for stream-db."""

import argparse
import os
import sqlite3

VALID_PAGE_SIZES = (512, 1024, 2048, 4096, 8192, 16384, 32768, 65536)
CATEGORIES = ("optics", "sensors", "valves", "actuators", "telemetry")
EVENT_TYPES = ("view", "cart", "order", "ship")
WORDS = ("laser", "mirror", "prism", "encoder", "manifold", "coupler", "driver", "relay")


def build_demo(conn: sqlite3.Connection) -> None:
    conn.executescript(
        """
        CREATE TABLE products (
            id INTEGER PRIMARY KEY,
            sku TEXT UNIQUE NOT NULL,
            category TEXT NOT NULL,
            price_cents INTEGER NOT NULL,
            description TEXT NOT NULL
        );
        CREATE INDEX idx_products_category_price ON products(category, price_cents);

        CREATE TABLE events (
            id INTEGER PRIMARY KEY,
            product_id INTEGER NOT NULL,
            event_type TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            payload TEXT NOT NULL
        );
        CREATE INDEX idx_events_product_created ON events(product_id, created_at);

        CREATE VIRTUAL TABLE docs_fts USING fts5(title, body, product_id UNINDEXED);

        CREATE TABLE binary_assets (
            id INTEGER PRIMARY KEY,
            name TEXT UNIQUE NOT NULL,
            data BLOB NOT NULL
        );
        """
    )

    with conn:
        conn.executemany(
            "INSERT INTO products (id, sku, category, price_cents, description) VALUES (?, ?, ?, ?, ?)",
            (
                (
                    i,
                    f"SKU-{i:06d}",
                    CATEGORIES[i % len(CATEGORIES)],
                    500 + (i * 73) % 10000,
                    f"Precision {CATEGORIES[i % len(CATEGORIES)]} assembly #{i} calibrated for streaming telemetry block benchmarks.",
                )
                for i in range(1, 5001)
            ),
        )

        conn.executemany(
            "INSERT INTO events (id, product_id, event_type, created_at, payload) VALUES (?, ?, ?, ?, ?)",
            (
                (
                    i,
                    ((i - 1) % 5000) + 1,
                    EVENT_TYPES[i % len(EVENT_TYPES)],
                    1700000000 + i * 17,
                    f"trace={i:08x};region=eu-west-{(i % 4) + 1};node=w{(i % 16):02d};batch={(i // 100):04d};flags=0x{(i & 0xFF):02x}",
                )
                for i in range(1, 125001)
            ),
        )

        conn.executemany(
            "INSERT INTO docs_fts (title, body, product_id) VALUES (?, ?, ?)",
            (
                (
                    f"{'Quantum ' if i % 10 == 0 else ''}{WORDS[i % len(WORDS)].title()} Spec {i}",
                    f"Manual for SKU-{i:06d} in {CATEGORIES[i % len(CATEGORIES)]}. "
                    f"{'Includes quantum phase calibration notes. ' if i % 10 == 0 else ''}"
                    f"Nominal operating revision r{(i % 9) + 1}.",
                    i,
                )
                for i in range(1, 5001)
            ),
        )

        conn.execute(
            "INSERT INTO binary_assets (id, name, data) VALUES (?, ?, ?)",
            (1, "byte_ramp_256", sqlite3.Binary(bytes(range(256)))),
        )
        conn.execute(
            "INSERT INTO binary_assets (id, name, data) VALUES (?, ?, ?)",
            (2, "pattern_4096", sqlite3.Binary(bytes((i * 17) & 0xFF for i in range(4096)))),
        )


def build_secondary(conn: sqlite3.Connection) -> None:
    conn.executescript(
        """
        CREATE TABLE notes (
            id INTEGER PRIMARY KEY,
            tag TEXT NOT NULL,
            body TEXT NOT NULL
        );
        CREATE INDEX idx_notes_tag ON notes(tag);
        """
    )

    with conn:
        conn.execute(
            "INSERT INTO notes (id, tag, body) VALUES (?, ?, ?)",
            (1, "secondary-check", "isolated-opfs-ok"),
        )
        conn.executemany(
            "INSERT INTO notes (id, tag, body) VALUES (?, ?, ?)",
            (
                (i, f"batch-{(i % 10):02d}", f"Secondary database entry #{i:04d} verifying per-dbId OPFS partitioning.")
                for i in range(2, 501)
            ),
        )


def generate(profile: str, out_path: str, page_size: int) -> None:
    if page_size not in VALID_PAGE_SIZES:
        raise ValueError(f"invalid page_size {page_size}; expected one of {VALID_PAGE_SIZES}")

    parent = os.path.dirname(os.path.abspath(out_path))
    if parent:
        os.makedirs(parent, exist_ok=True)
    if os.path.exists(out_path):
        os.unlink(out_path)

    conn = sqlite3.connect(out_path)
    try:
        conn.execute(f"PRAGMA page_size = {page_size}")
        conn.execute("PRAGMA journal_mode = DELETE")
        conn.execute("PRAGMA synchronous = OFF")
        conn.execute("PRAGMA temp_store = MEMORY")

        if profile == "demo":
            build_demo(conn)
        elif profile == "secondary":
            build_secondary(conn)
        else:
            raise ValueError(f"unknown profile: {profile}")

        conn.execute("ANALYZE")
        conn.execute("VACUUM")
        conn.commit()
    finally:
        conn.close()


def main() -> None:
    parser = argparse.ArgumentParser(description="Generate deterministic SQLite DBs for stream-db")
    parser.add_argument("--profile", choices=("demo", "secondary"), default="demo")
    parser.add_argument("--page-size", type=int, default=8192)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()
    generate(args.profile, args.out, args.page_size)


if __name__ == "__main__":
    main()
