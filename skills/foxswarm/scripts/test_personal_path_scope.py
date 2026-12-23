"""Regression and positive tests for scoped personal-path probing, cap metadata and files_touched merging.

Reproduces run 20261222_142428: an UNMODIFIED host-managed ~/.gemini/config/config.json listed in
files_touched produced 8 per-line personal-path hits, anti_pattern_cap_75 on every judge and 16+
duplicated blockers. Fixture user paths are assembled at runtime so this file never contains a
literal personal path.
"""

import os
import shutil
import sys
import tempfile
import unittest

SCRIPTS_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, SCRIPTS_DIR)

import foxswarm_core as arena_core  # noqa: E402
import foxswarm_probes_ext as pe  # noqa: E402

FAKE_USER = "jdoeperson"
WIN_HOME = "C:" + "\\" + "Users" + "\\" + FAKE_USER


def _write(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="\n") as fh:
        fh.write(text)


def _host_config_json():
    esc_home = WIN_HOME.replace("\\", "\\\\")
    keys = ("python", "node", "workspace", "skills", "plugins", "mcp", "cache", "logs")
    rows = ",\n".join(f'  "{k}_path": "{esc_home}\\\\.gemini\\\\{k}"' for k in keys)
    return "{\n" + rows + "\n}\n"


def _verdict(score):
    return {
        "judge": f"Judge {score}",
        "score": score,
        "concrete_proof_verified": True,
        "world_benchmark_passed": True,
        "anti_patterns_triggered": [],
        "blocking_issues": [],
        "minor_polish_issues": [],
    }


def _preflight(work_dir, files, **kwargs):
    return arena_core.run_local_preflight_probes(
        work_dir,
        files_touched=files,
        active_studios=["code_strategy"],
        raw_task="scoped personal path regression",
        **kwargs,
    )


def _caps(verdicts, static_checks, disk_dashes=None):
    return arena_core.enforce_dual_caps(
        verdicts,
        strict_proof=True,
        strict_benchmark=True,
        deliverable_text="",
        disk_dash_hits=disk_dashes,
        static_errors=static_checks,
    )


class TestHostLocalConfigPath(unittest.TestCase):
    def test_host_settings_stores_are_host_local(self):
        for p in (
            WIN_HOME + "\\.gemini\\config\\config.json",
            WIN_HOME + "\\.gemini\\config\\mcp_config.json",
            WIN_HOME + "\\.gemini\\settings.json",
            WIN_HOME + "\\.gemini\\mcp-servers\\mcp-lazy-gateway\\data\\registry.json",
            WIN_HOME + "\\AppData\\Roaming\\Code\\User\\settings.json",
            "/" + "home/" + FAKE_USER + "/.config/app/settings.toml",
            "/" + "Users/" + FAKE_USER + "/Library/Preferences/com.app.plist",
            "file:///C:/" + "Users/" + FAKE_USER + "/.gemini/config/config.json",
        ):
            self.assertTrue(arena_core.is_host_local_config_path(p), p)

    def test_publishable_and_workspace_files_are_not_host_local(self):
        for p in (
            WIN_HOME + "\\.gemini\\config\\plugins\\foxswarm\\.codex-plugin\\plugin.json",
            WIN_HOME + "\\.gemini\\config\\plugins\\foxswarm\\skills\\foxswarm\\scripts\\foxswarm_core.py",
            WIN_HOME + "\\.gemini\\config\\skills\\demo\\SKILL.md",
            WIN_HOME + "\\.gemini\\config\\README.md",
            WIN_HOME + "\\.gemini\\mcp-servers\\mcp-lazy-gateway\\src\\index.ts",
            WIN_HOME + "\\AppData\\Local\\Temp\\proj\\package.json",
            WIN_HOME + "\\AppData\\Local\\Programs\\proj\\package.json",
            WIN_HOME + "\\AppData\\Roaming\\tool\\script.py",
            "repo/README.md",
            "config.json",
            "",
            None,
        ):
            self.assertFalse(arena_core.is_host_local_config_path(p), p)


class TestScopedPersonalPathProbe(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="fx_pii_scope_")

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_regression_run_20261222_142428_unchanged_host_config_never_caps(self):
        home = os.path.join(self.tmp, "home")
        cfg = os.path.join(home, ".gemini", "config", "config.json")
        work_dir = os.path.join(home, "AppData", "Local", "Programs", "antigravity")
        _write(cfg, _host_config_json())
        os.makedirs(work_dir, exist_ok=True)
        with open(cfg, encoding="utf-8") as fh:
            raw_hits = pe.scan_personal_path_leaks(fh.read(), cfg)
        self.assertEqual(len(raw_hits), 8, "fixture must reproduce the 8 raw per-line hits of the incident")

        pf = _preflight(work_dir, [cfg])
        sc = pf["static_checks"]
        self.assertEqual(sc["personal_path_hits"], [])
        self.assertIn(cfg, sc["personal_path_exempt_files"])

        judge_copy = f"Personal user path leak detected on disk: {raw_hits[0]}"
        verdicts = [_verdict(97), _verdict(95)]
        verdicts[0]["anti_patterns_triggered"] = [judge_copy]
        capped = _caps(verdicts, sc, pf["disk_long_dashes"])
        self.assertEqual([v["score"] for v in capped], [97, 95])
        for v in capped:
            self.assertEqual(v["caps_applied"], [])
            self.assertEqual(v["blocking_issues"], [])
            self.assertEqual(v["anti_patterns_triggered"], [])
            self.assertIsNone(v["score_before_cap"])
            self.assertEqual(v["cap_reasons"], [])

    def test_modified_publishable_file_with_real_user_path_is_still_capped(self):
        work_dir = os.path.join(self.tmp, "repo")
        readme = os.path.join(work_dir, "skills", "demo", "README.md")
        bak = os.path.join(self.tmp, "bak", "README.md")
        _write(readme, "# Demo\nRun the script.\n")
        _write(bak, "# Demo\nRun the script.\n")
        leak = f"Install from {WIN_HOME}\\tools\\demo\n"
        _write(readme, "# Demo\n" + leak + "Run the script.\n" + leak + "Then " + leak)

        pf = _preflight(work_dir, ["skills/demo/README.md"], backup_entries=[{"src": readme, "backup": bak}])
        sc = pf["static_checks"]
        self.assertEqual(len(sc["personal_path_hits"]), 3)
        self.assertEqual(sc["personal_path_exempt_files"], [])
        self.assertTrue(all(FAKE_USER not in h for h in sc["personal_path_hits"]), "hits must stay redacted")

        capped = _caps([_verdict(97), _verdict(95)], sc, pf["disk_long_dashes"])
        self.assertEqual([v["score"] for v in capped], [75, 75])
        self.assertEqual([v["score_before_cap"] for v in capped], [97, 95])
        for v in capped:
            self.assertIn("anti_pattern_cap_75", v["caps_applied"])
            self.assertEqual(v["cap_reasons"], ["Personal path leak in 1 changed file (75 cap)"])
            pii_blockers = [b for b in v["blocking_issues"] if "personal user path leak" in b.lower()]
            self.assertEqual(len(pii_blockers), 1, "3 leaking lines must collapse into one blocker per file")
            self.assertIn("skills/demo/README.md: 3 lines (2, 4, 5)", pii_blockers[0])
            self.assertFalse(arena_core.detect_long_dashes(" ".join(v["blocking_issues"] + v["cap_reasons"]))["found"])

    def test_unchanged_workspace_file_with_backup_is_exempt_but_new_file_is_flagged(self):
        work_dir = os.path.join(self.tmp, "repo")
        notes = os.path.join(work_dir, "docs", "notes.md")
        fresh = os.path.join(work_dir, "docs", "fresh.md")
        bak = os.path.join(self.tmp, "bak", "notes.md")
        body = f"Legacy path {WIN_HOME}\\legacy\\file\n"
        _write(notes, body)
        _write(bak, body)
        _write(fresh, body)
        pf = _preflight(work_dir, ["docs/notes.md", "docs/fresh.md"], backup_entries=[{"src": notes, "backup": bak}])
        sc = pf["static_checks"]
        self.assertEqual(sc["personal_path_exempt_files"], ["docs/notes.md"])
        self.assertEqual(len(sc["personal_path_hits"]), 1)
        self.assertTrue(sc["personal_path_hits"][0].startswith("docs/fresh.md:1:"))

    @unittest.skipUnless(shutil.which("git"), "git not installed")
    def test_git_hash_comparison_exempts_unchanged_and_flags_modified(self):
        repo = os.path.join(self.tmp, "gitrepo")
        doc = os.path.join(repo, "guide.md")
        _write(doc, f"See {WIN_HOME}\\docs\\guide\n")
        init = arena_core.run_subprocess_bounded(["git", "init", "-q"], cwd=repo, timeout=20)
        self.assertEqual(init.returncode, 0, init.stderr)
        temp_index = os.path.join(self.tmp, "fx_index")
        base_tree, _ = arena_core.snapshot_git_tree(repo, temp_index, timeout=20, include_files=False)
        self.assertTrue(base_tree)
        git_kwargs = {"git_root": repo, "temp_git_index": temp_index, "base_tree_sha": base_tree}

        pf_same = _preflight(repo, ["guide.md"], **git_kwargs)
        self.assertEqual(pf_same["static_checks"]["personal_path_hits"], [])
        self.assertEqual(pf_same["static_checks"]["personal_path_exempt_files"], ["guide.md"])

        _write(doc, f"See {WIN_HOME}\\docs\\guide\nAlso {WIN_HOME}\\docs\\more\n")
        pf_mod = _preflight(repo, ["guide.md"], **git_kwargs)
        self.assertEqual(len(pf_mod["static_checks"]["personal_path_hits"]), 2)


class TestSummariesAndMerge(unittest.TestCase):
    def test_identical_hits_collapse_to_one_entry_per_file(self):
        hits = [f"src/app.md:{n}: personal path leak (win_user_path: C:\\Users\\<redacted>\\x)" for n in (9, 2, 2, 5)]
        hits.append("Personal user path leak detected on disk: src/app.md:2: personal path leak (win_user_path: C:\\Users\\<redacted>\\x)")
        hits.append("other.md: personal path leak (C:\\Users\\<redacted>)")
        out = arena_core.summarize_personal_path_hits(hits)
        self.assertEqual(len(out), 2)
        self.assertTrue(out[0].startswith("src/app.md: 3 lines (2, 5, 9), e.g. win_user_path"))
        self.assertEqual(out[1], "other.md: 1 occurrence, e.g. C:\\Users\\<redacted>")
        self.assertEqual(arena_core.summarize_personal_path_hits(hits, exempt_files=["src\\app.md"]), [out[1]])

    def test_cap_reasons_list_binding_cap_first_and_dedupe(self):
        v = arena_core.enforce_dual_caps(
            [{**_verdict(96), "concrete_proof_verified": False, "anti_patterns_triggered": ["Generic gradient", "Emoji icons"]}],
            strict_proof=True,
            strict_benchmark=True,
        )[0]
        self.assertEqual(v["score"], 75)
        self.assertEqual(v["score_before_cap"], 96)
        self.assertEqual(v["caps_applied"], ["proof_cap_80", "anti_pattern_cap_75"])
        self.assertEqual(
            v["cap_reasons"],
            ["Judge flagged 2 anti-patterns (75 cap)", "No verified execution or visual proof (80 cap)"],
        )

    def test_merge_honors_removal_of_files_verified_unchanged(self):
        tmp = tempfile.mkdtemp(prefix="fx_merge_")
        try:
            a = os.path.join(tmp, "a.md")
            b = os.path.join(tmp, "b.md")
            a_bak = os.path.join(tmp, "_bak", "a.md")
            b_bak = os.path.join(tmp, "_bak", "b.md")
            for p in (a, a_bak, b_bak):
                _write(p, "same\n")
            _write(b, "edited during run\n")
            backups = [{"src": a, "backup": a_bak}, {"src": b, "backup": b_bak}]
            merged = arena_core.merge_champion_files_touched(
                ["a.md", "b.md", "c.md"], ["c.md"], tmp, backup_entries=backups
            )
            self.assertEqual(merged, ["b.md", "c.md"])
            self.assertEqual(
                arena_core.merge_champion_files_touched(["a.md", "b.md"], ["c.md"], tmp),
                ["a.md", "b.md", "c.md"],
                "without any baseline the merge stays a fail-closed union",
            )
        finally:
            shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
