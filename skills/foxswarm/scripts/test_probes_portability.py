"""Focused tests for foxswarm_probes_ext portability and cache invalidation upgrades."""

import os
import sys
import tempfile
import types
import unittest

SCRIPTS_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, SCRIPTS_DIR)

import foxswarm_probes_ext as pe  # noqa: E402


class TestProbesPortability(unittest.TestCase):
    def test_lockfiles_skipped_for_pii(self):
        for name in ("uv.lock", "poetry.lock", "cargo.lock"):
            self.assertIn(name, pe._PII_SKIP_BASENAMES)

    def test_oversized_config_reported_in_stats(self):
        with tempfile.TemporaryDirectory() as tmp:
            big = os.path.join(tmp, "big.toml")
            with open(big, "w", encoding="utf-8") as fh:
                fh.write("a = 1\n" * 100000)
            stats = {"hits": 0, "misses": 0}
            pe.probe_config_syntax_files(["big.toml"], tmp, probe_cache={}, failed_fps=set(), cache_stats=stats)
            self.assertIn("big.toml", stats.get("skipped_oversized", []))

    def test_tsc_cache_invalidates_on_other_ts_file_edit(self):
        with tempfile.TemporaryDirectory() as tmp:
            with open(os.path.join(tmp, "tsconfig.json"), "w", encoding="utf-8") as fh:
                fh.write('{"compilerOptions": {"noEmit": true}}')
            f1 = os.path.join(tmp, "a.ts")
            f2 = os.path.join(tmp, "b.ts")
            with open(f1, "w", encoding="utf-8") as fh:
                fh.write("export const a = 1;\n")
            with open(f2, "w", encoding="utf-8") as fh:
                fh.write("export const b = 2;\n")
            calls = []

            def fake_run(cmd, cwd=None, timeout=None, text=True):
                calls.append(cmd)
                return types.SimpleNamespace(returncode=0, stdout="", stderr="")

            cache = {}
            stats = {"hits": 0, "misses": 0}
            pe.probe_typescript_tsc(["a.ts", "b.ts"], tmp, probe_cache=cache, failed_fps=set(), cache_stats=stats, subprocess_runner=fake_run)
            self.assertEqual(stats["misses"], 1)
            with open(f2, "w", encoding="utf-8") as fh:
                fh.write("export const b: string = 'changed';\n")
            pe.probe_typescript_tsc(["a.ts", "b.ts"], tmp, probe_cache=cache, failed_fps=set(), cache_stats=stats, subprocess_runner=fake_run)
            self.assertEqual(stats["misses"], 2)

    def test_low_fps_hits_classified_mechanical(self):
        res = pe.classify_mechanical_preflight_blockers({"animation_quality": {"low_fps_hits": ["hero.webm: 12 fps"]}})
        self.assertTrue(res["has_mechanical_blockers"])
        self.assertTrue(any("low-FPS" in b for b in res["blockers"]))


if __name__ == "__main__":
    unittest.main()
