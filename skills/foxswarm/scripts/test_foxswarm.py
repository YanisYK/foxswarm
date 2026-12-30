"""Automated verification suite for FoxSwarm v1.0 ("Adaptive Multi-Agent Swarm + Jury")."""

import ast
import asyncio
import calendar
import copy
import datetime
import hashlib
import importlib.util
import inspect
import io
import json
import stat
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import tokenize
import unittest

try:
    import yaml  # Optional for stdlib-only CI runners
except ImportError:
    yaml = None

SCRIPTS_DIR = os.path.dirname(os.path.abspath(__file__))
ARENA_ROOT = os.path.dirname(SCRIPTS_DIR)
PLUGIN_ROOT = os.path.dirname(os.path.dirname(ARENA_ROOT))
sys.path.insert(0, SCRIPTS_DIR)

import foxswarm_core as arena_core  # noqa: E402


class TestMaxQualityArenaV55(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.profiles = arena_core.load_studio_profiles()
        (
            cls.skills_index,
            cls.enabled_mcps,
            cls.ws_signals,
            cls.ws_facts,
            cls.enabled_mcp_names,
        ) = arena_core.load_local_ecosystem_context(ARENA_ROOT)

    def test_01_studio_profiles_schema_and_clean_refs(self):
        self.assertEqual(self.profiles["schema_version"], "5.5")
        errors = arena_core.validate_studio_profiles(self.profiles)
        self.assertEqual(errors, [])
        self.assertFalse(hasattr(arena_core, "PLUGIN_MCP_MAP"))

        disabled_mcps = set()
        if arena_core.GATEWAY_REGISTRY_PATH and os.path.isfile(arena_core.GATEWAY_REGISTRY_PATH):
            with open(arena_core.GATEWAY_REGISTRY_PATH, encoding="utf-8") as f:
                reg = json.load(f)
            disabled_mcps = {k for k, v in reg.get("servers", {}).items() if not v.get("enabled", True)}

        slug_re = re.compile(r"^[a-z0-9][a-z0-9._-]{1,64}$")
        for sid, prof in self.profiles["studios"].items():
            for sk in prof["mandatory_local_skills"]:
                self.assertRegex(sk, slug_re, f"Invalid mandatory skill slug {sk} in {sid}")
            for track, sks in prof["situational_local_skills"].items():
                for sk in sks:
                    self.assertRegex(sk, slug_re, f"Invalid situational skill slug {sk} in {sid}.{track}")
            for m in prof["mandatory_mcp_servers"]:
                self.assertNotIn(m["server"], disabled_mcps, f"Disabled MCP {m['server']} in {sid}")
            blob = json.dumps(prof, ensure_ascii=False)
            self.assertNotIn("StudioMobileDock", blob)
            self.assertNotIn("Ultimate_AI_Workspace", blob)

    def test_mobile_native_profile_detection_and_web_isolation(self):
        with tempfile.TemporaryDirectory() as mobile, tempfile.TemporaryDirectory() as web, tempfile.TemporaryDirectory() as empty:
            with open(os.path.join(mobile, "app.json"), "w", encoding="utf-8") as f:
                f.write("{}")
            with open(os.path.join(mobile, "package.json"), "w", encoding="utf-8") as f:
                json.dump({"dependencies": {"expo": "*", "react-native": "*", "react": "*"}}, f)
            with open(os.path.join(web, "package.json"), "w", encoding="utf-8") as f:
                json.dump({"dependencies": {"react": "*", "next": "*"}}, f)

            def detect(task, work_dir):
                return arena_core.detect_and_blend_studios(
                    task, work_dir, self.profiles,
                    enabled_mcp_names=set(), installed_skill_names=set(),
                )

            for task in ("Build an Expo app", "Build a React Native app"):
                with self.subTest(task=task):
                    blend = detect(task, mobile)
                    self.assertEqual(blend["active_studios"][0], "mobile_native")
                    gates = {gate["id"] for gate in blend["hard_quality_gates"]}
                    self.assertIn("mobile_native_touch_targets", gates)
                    self.assertIn("mobile_native_build", gates)
            for task in ("SwiftUI", "Kotlin", "Jetpack Compose", "Capacitor", "React Native"):
                with self.subTest(task=task):
                    self.assertEqual(detect(task, empty)["active_studios"][0], "mobile_native")
            web_blend = detect("Build a responsive Next.js dashboard in React", web)
            self.assertEqual(web_blend["active_studios"][0], "apps_web_ui")
            self.assertNotIn("mobile_native", web_blend["active_studios"])

    def test_mobile_native_workspace_and_intent_boundaries(self):
        def write(root, name, contents=""):
            path = os.path.join(root, name)
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "w", encoding="utf-8") as f:
                f.write(contents)

        def detect(task, root, explicit=None):
            return arena_core.detect_and_blend_studios(
                task, root, self.profiles, explicit_studios=explicit,
                enabled_mcp_names=set(), installed_skill_names=set(),
            )

        with tempfile.TemporaryDirectory() as empty, tempfile.TemporaryDirectory() as expo:
            write(expo, "app.json", "{}")
            write(expo, "package.json", '{"dependencies":{"expo":"*","react-native":"*","react":"*"}}')
            write(expo, "components/Login.tsx")
            for root in (empty, expo):
                with self.subTest(case="native", root=root):
                    blend = detect("Build a React Native login screen", root)
                    self.assertEqual(blend["active_studios"][0], "mobile_native")
                    self.assertNotIn("apps_web_ui", blend["active_studios"])
                    self.assertNotIn("ui_multi_viewport_visual", {g["id"] for g in blend["hard_quality_gates"]})
                with self.subTest(case="mixed", root=root):
                    blended = detect("Build a React web page and a React Native app", root)
                    self.assertIn("apps_web_ui", blended["active_studios"])
                    self.assertIn("mobile_native", blended["active_studios"])
            for task in ("Refactor backend", "Implement database API", "Create a website", "Refactor backend API for login flow"):
                with self.subTest(case="non-native", task=task):
                    self.assertNotIn("mobile_native", detect(task, expo)["active_studios"])
            self.assertEqual(detect("Refactor backend", expo, ["mobile_native"])["active_studios"], ["mobile_native"])
            self.assertIn("mobile_native", detect("Refactor the login flow", expo)["active_studios"])
            generic_web = detect("Design a website with accessible touch targets", empty)
            self.assertIn("apps_web_ui", generic_web["active_studios"])
            self.assertNotIn("mobile_native", generic_web["active_studios"])

        for name in ("build.gradle", "build.gradle.kts"):
            with tempfile.TemporaryDirectory() as jvm, self.subTest(case="gradle", filename=name):
                write(jvm, name, 'plugins { id("java") }')
                write(jvm, "src/Server.kt", "class Server")
                self.assertNotIn("mobile_native", detect("Update dependencies", jvm)["active_studios"])

        with tempfile.TemporaryDirectory() as android, self.subTest(case="android-plugin"):
            write(android, "build.gradle.kts", 'plugins { id("com.android.application") }')
            self.assertIn("mobile_native", detect("Refactor the login flow", android)["active_studios"])
        with tempfile.TemporaryDirectory() as android, self.subTest(case="android-manifest"):
            write(android, "app/build.gradle", "plugins { alias(libs.plugins.android.application) }")
            write(android, "app/src/main/AndroidManifest.xml", "<manifest/>")
            self.assertIn("mobile_native", detect("Refactor the login flow", android)["active_studios"])

        for source, project in (("ContentView.swift", "App.xcodeproj"),
                                ("App/App/ContentView.swift", "App/App.xcodeproj")):
            with tempfile.TemporaryDirectory() as ios, tempfile.TemporaryDirectory() as mac:
                with self.subTest(case="xcode", layout=source):
                    for root, sdk in ((ios, "iphoneos"), (mac, "macosx")):
                        write(root, project + "/project.pbxproj", f"SDKROOT = {sdk};")
                        write(root, "App.xcworkspace/contents.xcworkspacedata", "<Workspace/>")
                        write(root, source, "import SwiftUI")
                    self.assertIn("mobile_native", detect("Refactor the login flow", ios)["active_studios"])
                    self.assertNotIn("mobile_native", detect("Refactor the login flow", mac)["active_studios"])
                    self.assertNotIn("mobile_native", detect("Refactor backend", ios)["active_studios"])

        with tempfile.TemporaryDirectory() as primary:
            write(primary, "app.json", "{}")
            write(primary, "eas.json", "{}")
            self.assertNotIn("mobile_native", detect("Refactor backend", primary)["active_studios"])

    def test_02_plugin_mcps_discovered_and_blended(self):
        # Dynamic MCP discovery with ZERO hardcoded PLUGIN_MCP_MAP across config, plugins, and optional gateway
        self.assertFalse(hasattr(arena_core, "PLUGIN_MCP_MAP"))
        tmp = tempfile.mkdtemp(prefix="arena_mcp_disc_")
        try:
            cfg_root = os.path.join(tmp, "config")
            plugins_dir = os.path.join(cfg_root, "plugins")
            os.makedirs(plugins_dir, exist_ok=True)

            # 1. Direct mcp_config.json
            with open(os.path.join(cfg_root, "mcp_config.json"), "w", encoding="utf-8") as f:
                json.dump(
                    {
                        "mcpServers": {
                            "direct-ctx": {"command": "node"},
                            "disabled-srv": {"command": "node", "disabled": True},
                        }
                    },
                    f,
                )

            # 2. Plugins: mcp_config.json, plugin.json dict/list/relative-path, disabled plugin, traversal attempt
            for pname, pjson, mcfg in (
                ("cad", {"name": "cad"}, {"mcpServers": {"cad": {"command": "cad-bin"}}}),
                ("canva", {"name": "canva", "mcpServers": {"canva": {"url": "https://example.local"}}}, None),
                ("sonarqube", {"name": "sonarqube", "mcpServers": ["sonarqube"]}, None),
                ("disabled-p", {"name": "disabled-p", "disabled": True, "mcpServers": {"ghost": {"command": "x"}}}, None),
                ("escape-p", {"name": "escape-p", "mcpServers": "../../mcp_config.json"}, None),
            ):
                pdir = os.path.join(plugins_dir, pname)
                os.makedirs(pdir, exist_ok=True)
                with open(os.path.join(pdir, "plugin.json"), "w", encoding="utf-8") as f:
                    json.dump(pjson, f)
                if mcfg:
                    with open(os.path.join(pdir, "mcp_config.json"), "w", encoding="utf-8") as f:
                        json.dump(mcfg, f)

            # Relative path inside plugin (like figma/.antigravity-plugin/mcp_config.json)
            fig_dir = os.path.join(plugins_dir, "figma", ".antigravity-plugin")
            os.makedirs(fig_dir, exist_ok=True)
            with open(os.path.join(plugins_dir, "figma", "plugin.json"), "w", encoding="utf-8") as f:
                json.dump({"name": "figma", "mcpServers": "./.antigravity-plugin/mcp_config.json"}, f)
            with open(os.path.join(fig_dir, "mcp_config.json"), "w", encoding="utf-8") as f:
                json.dump({"mcpServers": {"figma": {"command": "figma-mcp"}}}, f)

            # 3. Optional gateway registry
            gw_path = os.path.join(tmp, "registry.json")
            with open(gw_path, "w", encoding="utf-8") as f:
                json.dump(
                    {
                        "servers": {
                            "context7": {"enabled": True, "keepWarm": True},
                            "off-srv": {"enabled": False},
                        }
                    },
                    f,
                )

            disc = arena_core.discover_installed_mcps(
                config_root=cfg_root,
                gateway_registry_path=gw_path,
                plugins_dir=plugins_dir,
            )
            names = disc["names"]
            for expected in ("direct-ctx", "cad_cad", "canva_canva", "sonarqube", "figma", "context7"):
                self.assertIn(expected, names)
            self.assertNotIn("disabled-srv", names)
            self.assertNotIn("ghost", names)
            self.assertNotIn("off-srv", names)

            # Missing gateway registry must skip silently without error
            disc_nogw = arena_core.discover_installed_mcps(
                config_root=cfg_root,
                gateway_registry_path=os.path.join(tmp, "nonexistent_registry.json"),
                plugins_dir=plugins_dir,
            )
            self.assertIn("cad_cad", disc_nogw["names"])
            self.assertNotIn("context7", disc_nogw["names"])

            # Blending honors discovered MCPs and omits uninstalled ones
            b_cad = arena_core.detect_and_blend_studios(
                "Conception piece CAO 3D build123d STEP et analyse FEA",
                tmp,
                self.profiles,
                enabled_mcp_names=names,
                installed_skill_names=set(),
            )
            self.assertIn("cad_cad", [m["server"] for m in b_cad["mandatory_mcp_servers"]])

            b_canva = arena_core.detect_and_blend_studios(
                "Cree un carrousel Canva et charte graphique marque",
                tmp,
                self.profiles,
                enabled_mcp_names=names,
                installed_skill_names=set(),
            )
            self.assertIn("canva_canva", [m["server"] for m in b_canva["mandatory_mcp_servers"]])

            b_sonar = arena_core.detect_and_blend_studios(
                "Audit qualite securite SonarQube sur mon backend Python",
                tmp,
                self.profiles,
                enabled_mcp_names=names,
                installed_skill_names=set(),
            )
            self.assertIn("sonarqube", [m["server"] for m in b_sonar["mandatory_mcp_servers"]])

            b_empty = arena_core.detect_and_blend_studios(
                "Audit qualite securite SonarQube sur mon backend Python",
                tmp,
                self.profiles,
                enabled_mcp_names=set(),
                installed_skill_names=set(),
            )
            self.assertEqual(b_empty["mandatory_mcp_servers"], [])
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_03_bug1_situational_skills_not_dropped(self):
        cases = [
            (
                "Cree une scene 3D Three.js React Three Fiber avec shaders, lighting et HDRI",
                ["threejs-lighting", "threejs-materials", "threejs-postprocessing", "threejs-react-three-fiber"],
            ),
            (
                "Cree une application mobile Expo iOS Liquid Glass avec Reanimated et EAS Dev Client",
                ["expo-router", "expo-dev-client", "animate-expo", "expo-native-ui"],
            ),
            (
                "Cree une video promo 60fps Remotion avec Liquid Glass pour mon app SaaS",
                ["remotion-best-practices", "remotion-markup", "video-shotcraft", "studio-liquid-glass-shaders"],
            ),
        ]
        all_expected = sorted({sk for _, sks in cases for sk in sks})
        synthetic_index = "\n".join(f"- **{sk}** [global] : Installed skill for {sk}" for sk in all_expected)
        synthetic_facts = {
            "exists": True,
            "entries": set(),
            "rel_paths": set(),
            "folders": set(),
            "extensions": set(),
            "package_json_deps": set(),
            "pyproject_text": "",
            "installed_skill_names": set(all_expected),
        }
        for task, expected_skills in cases:
            blend = arena_core.detect_and_blend_studios(
                task,
                ARENA_ROOT,
                self.profiles,
                enabled_mcp_names=set(),
                workspace_facts=synthetic_facts,
            )
            filtered = arena_core.filter_skills_index_for_studios(
                synthetic_index, blend, task_text=task, max_entries=44
            )
            for sk in expected_skills:
                self.assertIn(f"**{sk}**", filtered, f"Expected situational skill {sk} missing for task: {task}")

    def test_04_preflight_probes_and_hard_caps(self):
        tmp = tempfile.mkdtemp(prefix="arena_probe_test_")
        try:
            # 1. File with forbidden em-dash + valid json + broken json + broken py + secret + real png
            dash_file = os.path.join(tmp, "copy.md")
            with open(dash_file, "w", encoding="utf-8") as f:
                f.write("Bonjour \u2014 test tiret long.\n")
            bad_json = os.path.join(tmp, "broken.json")
            with open(bad_json, "w", encoding="utf-8") as f:
                f.write("{invalid json")
            bad_py = os.path.join(tmp, "bad.py")
            with open(bad_py, "w", encoding="utf-8") as f:
                f.write("def broken(:\n    pass\n")
            sec_file = os.path.join(tmp, "leak.ts")
            synth_probe = "_".join(("figd", "SYNTH", "SAMPLE", "0123456789abcdef"))
            with open(sec_file, "w", encoding="utf-8") as f:
                f.write(f"const sample = '{synth_probe}';\n")
            png_file = os.path.join(tmp, "screen.png")
            with open(png_file, "wb") as f:
                f.write(b"\x89PNG\r\n\x1a\n" + b"\x00" * 32)

            # Missing visual artifacts triggers visual_proof_cap_80
            p_missing = arena_core.run_local_preflight_probes(
                tmp,
                files_touched=["copy.md", "broken.json", "bad.py", "leak.ts"],
                rendered_artifacts=["missing_shot.png"],
                active_studios=["apps_web_ui"],
                apply_to_workspace=True,
            )
            self.assertTrue(p_missing["disk_long_dashes"]["found"])
            self.assertEqual(p_missing["disk_long_dashes"]["total_count"], 1)
            self.assertEqual(len(p_missing["static_checks"]["json_errors"]), 1)
            self.assertEqual(len(p_missing["static_checks"]["py_syntax_errors"]), 1)
            self.assertEqual(len(p_missing["static_checks"]["secret_hits"]), 1)
            self.assertTrue(p_missing["visual_artifacts"]["required"])
            self.assertEqual(p_missing["visual_artifacts"]["verified"], [])
            self.assertEqual(p_missing["visual_artifacts"]["missing"], ["missing_shot.png"])

            capped = arena_core.enforce_dual_caps(
                [
                    {
                        "judge": "Juge",
                        "score": 97,
                        "concrete_proof_verified": True,
                        "world_benchmark_passed": True,
                        "anti_patterns_triggered": [],
                        "blocking_issues": [],
                    }
                ],
                strict_proof=True,
                strict_benchmark=True,
                deliverable_text="Clean summary",
                disk_dash_hits=p_missing["disk_long_dashes"],
                require_visual_proof=True,
                verified_visual_artifacts=p_missing["visual_artifacts"]["verified"],
                static_errors=p_missing["static_checks"],
            )
            self.assertEqual(capped[0]["score"], 75)
            self.assertIn("visual_proof_cap_80", capped[0]["caps_applied"])
            self.assertIn("anti_pattern_cap_75", capped[0]["caps_applied"])
            self.assertIn("static_syntax_cap_75", capped[0]["caps_applied"])

            # Clean file + verified PNG passes at 96/100
            clean_py = os.path.join(tmp, "ok.py")
            with open(clean_py, "w", encoding="utf-8") as f:
                f.write("def add(a: int, b: int) -> int:\n    return a + b\n")
            p_ok = arena_core.run_local_preflight_probes(
                tmp,
                files_touched=["ok.py"],
                rendered_artifacts=["screen.png"],
                active_studios=["apps_web_ui"],
                apply_to_workspace=True,
            )
            self.assertFalse(p_ok["disk_long_dashes"]["found"])
            self.assertEqual(len(p_ok["visual_artifacts"]["verified"]), 1)
            uncapped = arena_core.enforce_dual_caps(
                [
                    {
                        "judge": "Juge",
                        "score": 96,
                        "concrete_proof_verified": True,
                        "world_benchmark_passed": True,
                        "anti_patterns_triggered": [],
                        "blocking_issues": [],
                    }
                ],
                strict_proof=True,
                strict_benchmark=True,
                deliverable_text="Clean summary",
                disk_dash_hits=p_ok["disk_long_dashes"],
                require_visual_proof=True,
                verified_visual_artifacts=p_ok["visual_artifacts"]["verified"],
                static_errors=p_ok["static_checks"],
            )
            self.assertEqual(uncapped[0]["score"], 96)
            self.assertEqual(uncapped[0]["caps_applied"], [])
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_05_context_compactor_and_trajectory_summary(self):
        huge = [{"angle_name": f"A{i}", "summary": "s", "solution": "x" * 120000} for i in range(5)]
        compact = arena_core.compact_candidates_for_synthesis(huge, max_chars_per_candidate=14000, max_total_chars=65000)
        total_len = sum(len(c["solution"]) for c in compact)
        self.assertLess(total_len, 70000)
        self.assertTrue(all("_compacted_from_chars" in c for c in compact))

        steps = [
            {"type": "USER_INPUT", "text": "Je veux une app \u2014 style Linear"},
            {"type": "GENERIC", "status": "ERROR", "tool": "run_command", "output": "TypeError: x is undefined"},
        ]
        summary = arena_core.summarize_trajectory_steps(steps, max_chars=2400)
        self.assertIn("[USER]", summary)
        self.assertIn("[TOOL_ERR:run_command]", summary)
        self.assertNotIn("\u2014", summary)

    def test_06_git_snapshot_and_rollback(self):
        repo = tempfile.mkdtemp(prefix="arena_git_repo_")
        tmp_idx_dir = tempfile.mkdtemp(prefix="arena_idx_")
        try:
            subprocess.run(["git", "init"], cwd=repo, check=True, capture_output=True)
            subprocess.run(["git", "config", "user.email", "test@local"], cwd=repo, check=True, capture_output=True)
            subprocess.run(["git", "config", "user.name", "Test"], cwd=repo, check=True, capture_output=True)
            f1 = os.path.join(repo, "app.txt")
            with open(f1, "w", encoding="utf-8") as f:
                f.write("baseline\n")
            subprocess.run(["git", "add", "."], cwd=repo, check=True, capture_output=True)
            subprocess.run(["git", "commit", "-m", "init"], cwd=repo, check=True, capture_output=True)

            idx = os.path.join(tmp_idx_dir, "index")
            tree_sha, files = arena_core.snapshot_git_tree(repo, idx)
            self.assertIsNotNone(tree_sha)

            # Mutate tracked file + add nested untracked file
            with open(f1, "w", encoding="utf-8") as f:
                f.write("broken_experiment\n")
            nested = os.path.join(repo, "sub", "junk.txt")
            os.makedirs(os.path.dirname(nested), exist_ok=True)
            with open(nested, "w", encoding="utf-8") as f:
                f.write("junk\n")

            stat = arena_core.get_git_diff_stat(repo, idx, tree_sha)
            self.assertIn("app.txt", stat)

            ok = arena_core.restore_git_tree(repo, idx, tree_sha, files)
            self.assertTrue(ok)
            with open(f1, encoding="utf-8") as f:
                self.assertEqual(f.read(), "baseline\n")
            self.assertFalse(os.path.exists(nested))
            self.assertFalse(os.path.exists(os.path.dirname(nested)))
        finally:
            shutil.rmtree(repo, ignore_errors=True)
            shutil.rmtree(tmp_idx_dir, ignore_errors=True)

    def test_07_workflow_wiring_and_no_dead_symbols(self):
        mqa_path = os.path.join(SCRIPTS_DIR, "foxswarm_workflow.py")
        with open(mqa_path, encoding="utf-8") as f:
            src = f.read()
        # Wrap top-level await in async def to validate Python AST cleanly
        wrapped = "async def _wf():\n" + "\n".join("    " + ln for ln in src.splitlines())
        ast.parse(wrapped, filename=mqa_path)

        for required_sym in (
            "benchmark_rubric_brief",
            "studio_rules_brief",
            "verification_checks",
            "enabled_mcps",
            "trajectory",
            "run_local_preflight_probes",
            "write_all_track_files",
            "format_track_index_for_prompt",
            "write_champion_deliverable_file",
            "truncate_clean_boundary",
            "keyframes_first=is_video_studio",
            "pre_run_git_tree",
            "tech_judge_handle",
            "stage_3_completed_rounds",
            "rendered_artifacts",
            "Vision-First Mandate",
            "verify_visual_ab_variants",
            "ab_visual_decision",
            "write_run_brief_file",
            "build_run_brief_document",
            "filter_contracts_for_scope",
            "append_live_event",
            "update_latest_run_pointer",
            "foxswarm-1.0-adaptive",
        ):
            self.assertIn(required_sym, src, f"Missing expected v5.7 wiring: {required_sym}")
        self.assertNotIn("check_marketplace", src)
        self.assertNotIn("improver_burst", src)

    def test_11_live_events_and_marathon_removed(self):
        # Legacy 'marathon' must map cleanly to 'studio'
        blend = {"is_hybrid": False}
        p_mar = arena_core.resolve_speed_profile("refonte totale overnight marathon", blend, "auto")
        self.assertEqual(p_mar["profile"], "studio")
        p_mar_explicit = arena_core.resolve_speed_profile("tache", blend, "marathon")
        self.assertEqual(p_mar_explicit["profile"], "studio")

        tmp_runs = tempfile.mkdtemp(prefix="arena_live_test_")
        try:
            ev_path = arena_core.append_live_event(
                "run_test_01",
                "agent_started",
                {"role": "Directeur \u2014 Test", "detail_fr": "Affute le brief"},
                runs_dir=tmp_runs,
            )
            self.assertTrue(os.path.isfile(ev_path))
            with open(ev_path, encoding="utf-8") as f:
                line = json.loads(f.readline())
            self.assertEqual(line["type"], "agent_started")
            self.assertNotIn("\u2014", line["data"]["role"])

            ptr_path = arena_core.update_latest_run_pointer(
                "run_test_01", "running", raw_task="Test \u2014 live", runs_dir=tmp_runs
            )
            self.assertTrue(os.path.isfile(ptr_path))
            with open(ptr_path, encoding="utf-8") as f:
                ptr = json.load(f)
            self.assertEqual(ptr["run_id"], "run_test_01")
            self.assertNotIn("\u2014", ptr["raw_task"])
        finally:
            shutil.rmtree(tmp_runs, ignore_errors=True)

    def test_10_visual_ab_verification_helper(self):
        tmp = tempfile.mkdtemp(prefix="arena_ab_test_")
        try:
            a_png = os.path.join(tmp, "variant_a.png")
            b_png = os.path.join(tmp, "variant_b.png")
            with open(a_png, "wb") as f:
                f.write(b"\x89PNG\r\n\x1a\n" + b"\x01" * 24)
            with open(b_png, "wb") as f:
                f.write(b"\x89PNG\r\n\x1a\n" + b"\x02" * 24)

            res_ok = arena_core.verify_visual_ab_variants(
                [
                    {"label": "A", "concept": "Minimaliste", "artifact_path": a_png},
                    {"label": "B", "concept": "Editorial", "artifact_path": b_png},
                ],
                tmp,
            )
            self.assertTrue(res_ok["ready_for_ab"])
            self.assertEqual(len(res_ok["verified"]), 2)
            self.assertEqual(res_ok["missing"], [])

            res_one = arena_core.verify_visual_ab_variants(
                [
                    {"label": "A", "concept": "Minimaliste", "artifact_path": a_png},
                    {"label": "B", "concept": "Manquant", "artifact_path": "ghost.png"},
                ],
                tmp,
            )
            self.assertFalse(res_one["ready_for_ab"])
            self.assertEqual(len(res_one["verified"]), 1)
            self.assertEqual(res_one["missing"], ["ghost.png"])
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_08_unified_plugin_manifest_and_metadata_hygiene(self):
        manifest_path = os.path.join(PLUGIN_ROOT, "plugin.json")
        self.assertTrue(os.path.isfile(manifest_path), f"Missing plugin.json at {manifest_path}")
        with open(manifest_path, encoding="utf-8") as f:
            pj = json.load(f)
        self.assertEqual(pj.get("name"), "foxswarm")
        self.assertEqual(pj.get("displayName"), "FoxSwarm")
        with open(os.path.join(PLUGIN_ROOT, "mcp_config.json"), encoding="utf-8") as f:
            mc = json.load(f)
        self.assertEqual(sorted(mc.get("mcpServers", {}).keys()), ["foxswarm"], "MCP server must expose only the foxswarm key")
        self.assertNotIn("disabled", pj, "Production plugin.json must not ship disabled: true")
        desc = str(pj.get("description") or "")
        self.assertTrue(40 <= len(desc) <= 260, f"Unexpected plugin.json description length: {len(desc)}")
        self.assertNotIn("Apple and Swarm-inspired", desc)
        self.assertNotIn("visual proofs", desc.lower())
        prompts = pj.get("suggestedPrompts") or []
        self.assertEqual(len(prompts), 3)
        for p in prompts:
            self.assertNotIn("visual proofs", p.lower())
            self.assertFalse(arena_core.detect_long_dashes(p)["found"])
        self.assertTrue(os.path.isfile(os.path.join(PLUGIN_ROOT, "README.md")))
        self.assertTrue(os.path.isfile(os.path.join(PLUGIN_ROOT, "LICENSE")))
        self.assertTrue(os.path.isfile(os.path.join(ARENA_ROOT, "LICENSE")))
        self.assertTrue(os.path.isfile(os.path.join(ARENA_ROOT, "SECURITY.md")))

    def test_09_skill_md_compliance_and_zero_long_dashes(self):
        skill_md_path = os.path.join(ARENA_ROOT, "SKILL.md")
        with open(skill_md_path, encoding="utf-8") as f:
            raw = f.read()
        self.assertTrue(raw.startswith("---"))
        parts = raw.split("---", 2)
        meta = yaml.safe_load(parts[1])
        self.assertEqual(meta["name"], "foxswarm")
        self.assertTrue(1 <= len(meta["description"]) <= 512)
        self.assertLess(len(raw.splitlines()), 95)
        self.assertNotIn("RAM-safe", raw)

        # Every relative markdown link must resolve on disk
        for link_target in re.findall(r"\[[^\]]+\]\(([^)]+)\)", parts[2]):
            if link_target.startswith(("http://", "https://", "file://", "sidecar://", "customization://")):
                continue
            target_path = os.path.join(ARENA_ROOT, link_target.replace("/", os.sep))
            self.assertTrue(os.path.exists(target_path), f"Broken markdown link in SKILL.md: {link_target}")

        # Zero forbidden em-dash / en-dash across core plugin/skill docs
        for full_path in (
            skill_md_path,
            os.path.join(ARENA_ROOT, "LICENSE"),
            os.path.join(ARENA_ROOT, "SECURITY.md"),
            os.path.join(ARENA_ROOT, "studios", "studio_profiles.json"),
            os.path.join(PLUGIN_ROOT, "plugin.json"),
            os.path.join(PLUGIN_ROOT, "README.md"),
        ):
            with open(full_path, encoding="utf-8") as f:
                txt = f.read()
            self.assertFalse(
                arena_core.detect_long_dashes(txt)["found"],
                f"Forbidden long dash found in {full_path}",
            )

    def test_12_v58_smart_caps_wall_budget_and_greenfield_ab(self):
        # Minor polish deducts -1 pt each (max -3) without triggering an unfair hard 75/80 cap
        res = arena_core.enforce_dual_caps(
            [
                {
                    "judge": "Juge Mondial",
                    "score": 96,
                    "concrete_proof_verified": True,
                    "world_benchmark_passed": True,
                    "anti_patterns_triggered": [],
                    "minor_polish_issues": ["Titre tronque en 320px", "Alignement 1px"],
                    "blocking_issues": [],
                    "verdict_fr": "Tres solide, deux retouches mineures.",
                }
            ],
            strict_proof=True,
            strict_benchmark=True,
            deliverable_text="Clean",
        )
        self.assertEqual(res[0]["score"], 94)
        self.assertEqual(res[0]["score_before_cap"], 96)
        self.assertEqual(res[0]["caps_applied"], [])
        self.assertIn("Tres solide", res[0]["verdict_fr"])

        # Visual A/B auto is disabled on existing app refactors and enabled on greenfield visual creation
        self.assertFalse(arena_core.is_greenfield_visual_task("Refonte backend SQLite et fix bug ViralAppRadar"))
        self.assertTrue(arena_core.is_greenfield_visual_task("Cree une nouvelle landing page Apple pour mon produit"))

        # Express Round 3 triggers ONLY when Round 2 is close (>= 90, <= 2 blockers) with budget left
        self.assertTrue(
            arena_core.should_run_express_round_3(
                {"min_score": 91, "blocking_total": 1},
                target_score=93,
                profile_name="studio",
                wall_elapsed_s=600,
                max_wall_minutes=25,
            )
        )
        self.assertFalse(
            arena_core.should_run_express_round_3(
                {"min_score": 70, "blocking_total": 8},
                target_score=93,
                profile_name="studio",
                wall_elapsed_s=600,
                max_wall_minutes=25,
            )
        )
        self.assertFalse(
            arena_core.should_run_express_round_3(
                {"min_score": 91, "blocking_total": 1},
                target_score=93,
                profile_name="studio",
                wall_elapsed_s=1450,
                max_wall_minutes=25,
            )
        )

    def test_13_v59_animation_fluidity_probe_and_cap_75(self):
        from PIL import Image

        tmp = tempfile.mkdtemp(prefix="arena_anim_probe_")
        try:
            # 1. Choppy 4-frame WebP (~3.8 fps) MUST be flagged and capped to 75/100
            choppy_path = os.path.join(tmp, "choppy.webp")
            f4 = [Image.new("RGBA", (32, 32), (255, i * 60, 0, 255)) for i in range(4)]
            f4[0].save(choppy_path, format="WEBP", save_all=True, append_images=f4[1:], duration=260, loop=0)

            p_bad = arena_core.run_local_preflight_probes(
                tmp,
                files_touched=["choppy.webp"],
                active_studios=["ai_visuals_brand"],
                apply_to_workspace=True,
                raw_task="Je veux une vraie animation fluide de mascotte vivante en 2D",
            )
            aq_bad = p_bad["animation_quality"]
            self.assertTrue(aq_bad["required_fluid"])
            self.assertEqual(len(aq_bad["low_fps_hits"]), 1)

            capped = arena_core.enforce_dual_caps(
                [
                    {
                        "judge": "Juge Mondial",
                        "score": 95,
                        "concrete_proof_verified": True,
                        "world_benchmark_passed": True,
                        "anti_patterns_triggered": [],
                        "blocking_issues": [],
                    }
                ],
                strict_proof=True,
                strict_benchmark=True,
                animation_quality=aq_bad,
            )
            self.assertEqual(capped[0]["score"], 75)
            self.assertIn("animation_fluidity_cap_75", capped[0]["caps_applied"])

            # 2. Fluid 24-frame WebP (24 fps) MUST pass cleanly without cap
            fluid_path = os.path.join(tmp, "fluid.webp")
            f24 = [Image.new("RGBA", (32, 32), (0, (i * 10) % 255, 200, 255)) for i in range(24)]
            f24[0].save(fluid_path, format="WEBP", save_all=True, append_images=f24[1:], duration=42, loop=0)

            p_ok = arena_core.run_local_preflight_probes(
                tmp,
                files_touched=["fluid.webp"],
                active_studios=["ai_visuals_brand"],
                apply_to_workspace=True,
                raw_task="Je veux une vraie animation fluide de mascotte vivante en 2D",
            )
            self.assertEqual(p_ok["animation_quality"]["low_fps_hits"], [])
            uncapped = arena_core.enforce_dual_caps(
                [
                    {
                        "judge": "Juge Mondial",
                        "score": 96,
                        "concrete_proof_verified": True,
                        "world_benchmark_passed": True,
                        "anti_patterns_triggered": [],
                        "blocking_issues": [],
                    }
                ],
                strict_proof=True,
                strict_benchmark=True,
                animation_quality=p_ok["animation_quality"],
            )
            self.assertEqual(uncapped[0]["score"], 96)
            self.assertEqual(uncapped[0]["caps_applied"], [])
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_14_foxswarm_v1_adaptive_unbounded_subscores_and_nongit_backup(self):
        # 1. Zero rigid tiers & unbounded explicit agent scaling (20 and 50 agents)
        blend = {"is_hybrid": False, "active_studios": ["apps_web_ui"]}
        p20 = arena_core.plan_adaptive_swarm("Build full game with 20 agents", blend)
        self.assertEqual(p20["profile"], "adaptive")
        self.assertEqual(p20["competitors"], 20)
        self.assertGreaterEqual(p20["max_rounds"], 2)

        p50 = arena_core.plan_adaptive_swarm("Massive multi-module refactor", blend, explicit_agents=50)
        self.assertEqual(p50["competitors"], 50)

        # Unconstrained parallel wave size (zero RAM cap at 12: 20 and 50 launch all at once)
        self.assertEqual(arena_core.compute_optimal_wave_size(20, False, 3.0), 20)
        self.assertEqual(arena_core.compute_optimal_wave_size(50, True, 2.5, studio_ram_profile="heavy"), 50)

        # Balanced intermediate synthesis groups of 8-10 when > 10 agents
        self.assertEqual([len(g) for g in arena_core.partition_synthesis_groups(list(range(8)))], [8])
        self.assertEqual([len(g) for g in arena_core.partition_synthesis_groups(list(range(20)))], [10, 10])
        self.assertEqual([len(g) for g in arena_core.partition_synthesis_groups(list(range(25)))], [9, 8, 8])
        self.assertEqual([len(g) for g in arena_core.partition_synthesis_groups(list(range(50)))], [10, 10, 10, 10, 10])

        # 2. Fast profile now allows Round 2 automatic fix if Round 1 fails
        p_fast = arena_core.resolve_speed_profile("fix button", blend, "fast")
        self.assertEqual(p_fast["max_rounds"], 2)

        # 3. Real 3 Jury sub-scores preserved and normalized alongside English verdict_summary
        res = arena_core.enforce_dual_caps(
            [
                {
                    "judge": "R1 · Full Jury Judge",
                    "score": 95,
                    "score_engineering": 97,
                    "score_design": 94,
                    "score_polish": 93,
                    "concrete_proof_verified": True,
                    "world_benchmark_passed": True,
                    "anti_patterns_triggered": [],
                    "blocking_issues": [],
                    "strengths": ["Crisp layout", "All tests green"],
                    "verdict_summary": "Ready to ship with studio-grade polish.",
                }
            ],
            strict_proof=True,
            strict_benchmark=True,
        )
        self.assertEqual(res[0]["score_engineering"], 97)
        self.assertEqual(res[0]["score_design"], 94)
        self.assertEqual(res[0]["score_polish"], 93)
        self.assertEqual(res[0]["verdict_summary"], "Ready to ship with studio-grade polish.")

        # 4. Non-Git file backup & rollback restores exact original content
        tmp = tempfile.mkdtemp(prefix="foxswarm_bak_")
        try:
            target = os.path.join(tmp, "widget.txt")
            bak_dir = os.path.join(tmp, "bak")
            with open(target, "w", encoding="utf-8") as f:
                f.write("GOOD_V1")
            saved = arena_core.snapshot_workspace_files(tmp, ["widget.txt"], bak_dir)
            self.assertEqual(len(saved), 1)
            with open(target, "w", encoding="utf-8") as f:
                f.write("BROKEN_V2")
            self.assertTrue(arena_core.restore_workspace_files(saved))
            with open(target, "r", encoding="utf-8") as f:
                self.assertEqual(f.read(), "GOOD_V1")
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

        # 5. Zero hardcoded personal path strings in foxswarm_core.py & foxswarm_workflow.py
        generic_home_re = re.compile(
            r"(?:[A-Za-z]:\\{1,2}(?:Users|Documents and Settings)\\{1,2}(?!dev\b|Public\b|Default\b|DefaultUser0\b)[A-Za-z0-9._-]+"
            r"|/(?:Users|home)/(?!dev\b|Shared\b)[A-Za-z0-9._-]+"
            r"|/mnt/[a-z]/Users/(?!dev\b|Public\b)[A-Za-z0-9._-]+)"
        )
        for fn in ("foxswarm_core.py", "foxswarm_workflow.py"):
            with open(os.path.join(SCRIPTS_DIR, fn), encoding="utf-8") as f:
                src = f.read()
            self.assertIsNone(generic_home_re.search(src), f"Hardcoded user path left in {fn}")

    def test_15_p0_jury_fairness_english_caps_and_adaptive_r3(self):
        # 1. Minor polish calibration: -1 pt each, max -3
        base_verdict = {
            "judge": "R1 · World Benchmark Judge",
            "score": 96,
            "concrete_proof_verified": True,
            "world_benchmark_passed": True,
            "anti_patterns_triggered": [],
            "blocking_issues": [],
            "verdict": "APPROVE: crisp production build.",
        }
        v0 = arena_core.enforce_dual_caps([{**base_verdict, "minor_polish_issues": []}])[0]
        self.assertEqual(v0["score"], 96)
        self.assertIsNone(v0["score_before_cap"])
        self.assertEqual(v0["cap_reasons"], [])

        v2 = arena_core.enforce_dual_caps([{**base_verdict, "minor_polish_issues": ["Tiny tweak 1", "Tiny tweak 2"]}])[0]
        self.assertEqual(v2["score"], 94)
        self.assertEqual(v2["score_before_cap"], 96)
        self.assertEqual(v2["caps_applied"], [])

        v5 = arena_core.enforce_dual_caps(
            [{**base_verdict, "minor_polish_issues": [f"Tweak {i}" for i in range(5)]}]
        )[0]
        self.assertEqual(v5["score"], 93)
        self.assertEqual(v5["score_before_cap"], 96)
        self.assertEqual(v5["caps_applied"], [])

        # 2. All deterministic cap/probe messages are plain English with zero French leaks or long dashes
        capped = arena_core.enforce_dual_caps(
            [
                {
                    "judge": "R1 · Full Jury Judge",
                    "score": 95,
                    "concrete_proof_verified": False,
                    "world_benchmark_passed": False,
                    "anti_patterns_triggered": [],
                    "blocking_issues": [],
                }
            ],
            strict_proof=True,
            strict_benchmark=True,
            deliverable_text="Bad dash \u2014 in text",
            disk_dash_hits={"found": True, "total_count": 2, "files": [{"path": "ui/app.js"}]},
            require_visual_proof=True,
            verified_visual_artifacts=[],
            static_errors={
                "secret_hits": ["leak.ts (figma_token)"],
                "json_errors": ["broken.json: Expecting value"],
                "py_syntax_errors": [],
            },
            animation_quality={"low_fps_hits": ["choppy.webp (4 frames, 3.8 fps < minimum 20 frames / 15 fps)"]},
        )[0]
        all_msgs = " | ".join(capped["blocking_issues"] + capped["anti_patterns_triggered"])
        low_msgs = all_msgs.lower()
        for fr_tok in (
            "plafond",
            "tiret long",
            "disqualifiant",
            "saccadee",
            "erreur de syntaxe",
            "cle ou secret",
            " ips",
        ):
            self.assertNotIn(fr_tok, low_msgs, f"French string leaked into cap output: {fr_tok}")
        for en_tok in (
            "auto-cap 80/100 applied",
            "forbidden long dash detected automatically in deliverable",
            "forbidden long dash detected on disk",
            "potential secret or api key detected on disk",
            "syntax error detected by local probe",
            "disqualifying anti-pattern",
            "choppy animation detected by local probe",
        ):
            self.assertIn(en_tok, low_msgs, f"Missing expected English cap phrase: {en_tok}")
        self.assertFalse(arena_core.detect_long_dashes(all_msgs)["found"])

        # Backward-safe bilingual dedupe: deliverable dash not duplicated, disk dash stays distinct
        deduped = arena_core.enforce_dual_caps(
            [
                {
                    "judge": "Judge",
                    "score": 95,
                    "concrete_proof_verified": True,
                    "world_benchmark_passed": True,
                    "anti_patterns_triggered": ["Em-dash in deliverable"],
                    "blocking_issues": [],
                }
            ],
            deliverable_text="Text \u2014 dash",
            disk_dash_hits={"found": True, "total_count": 1, "files": [{"path": "a.js"}]},
        )[0]
        self.assertEqual(len(deduped["anti_patterns_triggered"]), 2)
        self.assertTrue(any("on disk" in x.lower() for x in deduped["anti_patterns_triggered"]))

        # 3. Express Round 3 works for both 'adaptive' and 'studio', rejects 'fast' and already-clean runs
        self.assertTrue(
            arena_core.should_run_express_round_3(
                {"min_score": 91, "blocking_total": 1},
                target_score=93,
                profile_name="adaptive",
                wall_elapsed_s=420,
                max_wall_minutes=25,
            )
        )
        self.assertTrue(
            arena_core.should_run_express_round_3(
                {"min_score": 94, "blocking_total": 1},
                target_score=93,
                profile_name="adaptive",
                wall_elapsed_s=420,
                max_wall_minutes=25,
            )
        )
        self.assertFalse(
            arena_core.should_run_express_round_3(
                {"min_score": 94, "blocking_total": 0},
                target_score=93,
                profile_name="adaptive",
                wall_elapsed_s=420,
                max_wall_minutes=25,
            )
        )
        self.assertFalse(
            arena_core.should_run_express_round_3(
                {"min_score": 91, "blocking_total": 1},
                target_score=93,
                profile_name="fast",
                wall_elapsed_s=100,
                max_wall_minutes=25,
            )
        )

    def test_16_p0_prompts_type_routing_and_live_followups(self):
        # 1. Slim studio_rules_brief preserves all gates & shrinks boilerplate with zero personal paths
        blend = arena_core.detect_and_blend_studios(
            "Build Next.js web app UI with Python backend and automated tests",
            ARENA_ROOT,
            self.profiles,
            enabled_mcp_names=self.enabled_mcp_names,
        )
        brief = arena_core.format_studio_rules_brief(blend)
        self.assertEqual(len(brief["hard_quality_gates"]), len(blend["hard_quality_gates"]))
        self.assertTrue(brief["silent_verification_only"])
        brief_json = json.dumps(brief, ensure_ascii=False)
        self.assertLess(len(brief_json), 7200)
        self.assertFalse(arena_core.detect_long_dashes(brief_json)["found"])
        personal_user = "".join(["f", "y", "a", "n", "i"])
        self.assertNotIn(personal_user, brief_json.lower())
        rules_txt = arena_core.render_studio_rules_text(brief)
        self.assertLess(len(rules_txt), len(brief_json))
        for g in blend["hard_quality_gates"]:
            self.assertIn(g["id"], rules_txt)

        # 2. Safe worker type_name allowlist & capability overrides
        self.assertEqual(arena_core.resolve_worker_type_name("stage_2_semi"), "research")
        for full_stage in (
            "stage_1_director",
            "stage_1_grounding",
            "stage_2_compete",
            "stage_2_synth",
            "stage_2_visual_ab",
            "stage_3_r1_judge",
            "stage_3_r1_improve",
        ):
            self.assertEqual(arena_core.resolve_worker_type_name(full_stage), "self")
        self.assertEqual(
            arena_core.resolve_worker_type_name("stage_2_semi", requested_type="research", requires_write=True),
            "self",
        )
        self.assertEqual(
            arena_core.resolve_worker_type_name("stage_2_semi", requested_type="research", requires_network_or_mcp=True),
            "self",
        )
        self.assertEqual(arena_core.resolve_worker_type_name("stage_2_semi", requested_type="browser"), "self")
        self.assertTrue(arena_core.is_unsupported_agent_type_error(TypeError("unexpected keyword argument 'type_name'")))
        self.assertTrue(arena_core.is_unsupported_agent_type_error(ValueError("unknown agent type: research")))
        self.assertFalse(arena_core.is_unsupported_agent_type_error(RuntimeError("schema failed")))

        # 3. extract_new_followups pure helper & portable parent transcript reader
        class _StepObj:
            def __init__(self, stype, text):
                self.type = stype
                self.text = text

        seen = {"build dashboard"}
        mixed_steps = [
            {"type": "USER_INPUT", "text": "/foxswarm Build dashboard"},
            {"type": "USER_INPUT", "text": "/max-quality-arena Build dashboard"},
            {"type": "USER_INPUT", "text": "Build dashboard"},
            {"type": "PLANNER_RESPONSE", "text": "Working on it"},
            {"type": "USER_INPUT", "content": "<USER_REQUEST>Keep small runs identical \u2014 zero clutter</USER_REQUEST><ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>"},
            _StepObj("USER_INPUT", "Keep small runs identical - zero clutter"),
            _StepObj("USER_INPUT", "Verify 420px dark contrast too"),
        ]
        found = arena_core.extract_new_followups(mixed_steps, seen)
        self.assertEqual(len(found), 2)
        self.assertEqual(found[0], "Keep small runs identical - zero clutter")
        self.assertEqual(found[1], "Verify 420px dark contrast too")
        self.assertEqual(seen, {"build dashboard"})  # pure: does not mutate input set

        # Bounded tail read from isolated temp brain transcript + traversal rejection
        tmp_brain = tempfile.mkdtemp(prefix="foxswarm_brain_")
        try:
            cid = "11112222-3333-4444-5555-666677778888"
            log_dir = os.path.join(tmp_brain, cid, ".system_generated", "logs")
            os.makedirs(log_dir, exist_ok=True)
            with open(os.path.join(log_dir, "transcript.jsonl"), "w", encoding="utf-8") as f:
                f.write(json.dumps({"type": "USER_INPUT", "content": "<USER_REQUEST>/foxswarm initial</USER_REQUEST>"}) + "\n")
                f.write(json.dumps({"type": "USER_INPUT", "content": "<USER_REQUEST>Add live keyboard focus</USER_REQUEST>"}) + "\n")
            disk_steps = arena_core.read_parent_transcript_user_steps(cid, brain_dir=tmp_brain)
            self.assertEqual(len(disk_steps), 2)
            self.assertEqual(arena_core.extract_new_followups(disk_steps, set()), ["Add live keyboard focus"])
            self.assertEqual(arena_core.read_parent_transcript_user_steps("../escape", brain_dir=tmp_brain), [])
        finally:
            shutil.rmtree(tmp_brain, ignore_errors=True)

    def test_17_p0_engine_ast_and_hygiene(self):
        core_path = os.path.join(SCRIPTS_DIR, "foxswarm_core.py")
        mqa_path = os.path.join(SCRIPTS_DIR, "foxswarm_workflow.py")
        with open(core_path, encoding="utf-8") as f:
            core_src = f.read()
        with open(mqa_path, encoding="utf-8") as f:
            mqa_src = f.read()

        ast.parse(core_src, filename=core_path)
        wrapped = "async def _wf():\n" + "\n".join("    " + ln for ln in mqa_src.splitlines())
        tree = ast.parse(wrapped, filename=mqa_path)

        # Verify P0 prompt contracts & fairness wiring
        for tok in (
            "owned_scope",
            "do_not_touch",
            "deliverable_contract",
            "Isolation:",
            "DON'T",
            "INSTEAD",
            "BECAUSE",
            "-1 pt each, max -3",
            "invisible internal code comments",
            "extract_new_followups",
            "followup_injected",
            "poll_live_followups",
            "resolve_worker_type_name",
        ):
            self.assertIn(tok, mqa_src, f"Missing expected P0 token in foxswarm_workflow.py: {tok}")
        self.assertNotIn("-3 pts each", mqa_src)

        # Static AST invariant: ONLY stage_2_semi passes type_name resolving to 'research'
        for node in ast.walk(tree):
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "safe_run_agent":
                stage_arg = node.args[0].value if node.args and isinstance(node.args[0], ast.Constant) else ""
                for kw in node.keywords:
                    if kw.arg == "type_name":
                        self.assertEqual(stage_arg, "stage_2_semi", f"Only stage_2_semi may set type_name, found on {stage_arg}")

        # Static AST invariant: Stage 0 disk transcript baseline runs outside the use_trajectory guard
        wf_body = tree.body[0].body
        disk_baseline_top_level = False
        for stmt in wf_body:
            if isinstance(stmt, ast.Assign):
                for tgt in stmt.targets:
                    if isinstance(tgt, ast.Name) and tgt.id == "disk_init_steps":
                        disk_baseline_top_level = True
        self.assertTrue(
            disk_baseline_top_level,
            "Stage 0 disk_init_steps baseline must run outside the use_trajectory guard",
        )

        # Zero preflight secret_hits across engine & test sources
        self_probes = arena_core.run_local_preflight_probes(
            SCRIPTS_DIR,
            files_touched=[core_path, mqa_path, os.path.join(SCRIPTS_DIR, "test_foxswarm.py")],
            rendered_artifacts=[],
            active_studios=["code_strategy"],
            apply_to_workspace=False,
        )
        self.assertEqual(
            self_probes["static_checks"]["secret_hits"],
            [],
            f"Unexpected secret_hits in engine/test files: {self_probes['static_checks']['secret_hits']}",
        )

        # Zero literal long dashes or hardcoded personal markers across engine files
        personal_user = bytes((102, 121, 97, 110, 105)).decode("ascii")
        for label, src in (("foxswarm_core.py", core_src), ("foxswarm_workflow.py", mqa_src)):
            self.assertFalse(arena_core.detect_long_dashes(src)["found"], f"Literal long dash in {label}")
            self.assertNotIn(personal_user, src.lower(), f"Hardcoded personal path marker in {label}")

        # Zero direct dynamic execution builtins in the test suite itself
        with open(os.path.join(SCRIPTS_DIR, "test_foxswarm.py"), encoding="utf-8") as f:
            test_tree = ast.parse(f.read(), filename="test_foxswarm.py")
        forbidden_calls = [
            (node.func.id, node.lineno)
            for node in ast.walk(test_tree)
            if isinstance(node, ast.Call)
            and isinstance(node.func, ast.Name)
            and node.func.id in ("eval", "exec")
        ]
        self.assertEqual(forbidden_calls, [], f"Forbidden dynamic execution calls in test_foxswarm.py: {forbidden_calls}")

    def test_18_transient_transport_retry_and_wave_stagger(self):
        # Transient network/transport failures trigger automatic retry
        self.assertTrue(
            arena_core.is_transient_transport_error(
                RuntimeError('generating and executing: transport error (NotFound, HTTP 404): Requested entity was not found.')
            )
        )
        self.assertTrue(arena_core.is_transient_transport_error(RuntimeError("HTTP 429 Too Many Requests")))
        self.assertTrue(arena_core.is_transient_transport_error(TimeoutError("Request timed out")))
        self.assertFalse(arena_core.is_transient_transport_error(ValueError("JSON schema validation failed")))
        self.assertFalse(arena_core.is_transient_transport_error(None))

        # Waves <= 8 use 0.0s stagger; waves > 8 stagger smoothly up to 6.0s
        self.assertEqual((arena_core.compute_wave_stagger_delay(0), arena_core.compute_wave_stagger_delay(1), arena_core.compute_wave_stagger_delay(7, total_in_wave=8)), (0.0, 0.0, 0.0))
        self.assertEqual((arena_core.compute_wave_stagger_delay(0, total_in_wave=20), arena_core.compute_wave_stagger_delay(-2, total_in_wave=20)), (0.0, 0.0))
        self.assertTrue(0.0 < arena_core.compute_wave_stagger_delay(1, total_in_wave=20) < arena_core.compute_wave_stagger_delay(8, total_in_wave=20) <= arena_core.compute_wave_stagger_delay(50, total_in_wave=60) <= 6.0)

        with open(os.path.join(SCRIPTS_DIR, "foxswarm_workflow.py"), encoding="utf-8") as f:
            mqa_src = f.read()
        self.assertIn("is_transient_transport_error", mqa_src)
        self.assertIn("compute_wave_stagger_delay", mqa_src)
        self.assertIn("transient_retries=2", mqa_src)

    def test_19_p1_parallel_builders_and_share_fallback(self):
        blend_code = {"active_studios": ["code_strategy"]}
        blend_creative = {"active_studios": ["ai_visuals_brand"]}

        # Read-only always stays compete even for large squad
        r_ro = arena_core.resolve_execution_mode("Build 12 modules", blend_code, False, 12, git_enabled=True)
        self.assertEqual(r_ro["mode"], "compete")
        self.assertEqual(r_ro["effective_workspace"], "inherit")

        # Small squad without multi-module cue stays compete
        r_small = arena_core.resolve_execution_mode("Fix login button style", blend_code, True, 5, git_enabled=True)
        self.assertEqual(r_small["mode"], "compete")
        self.assertEqual(r_small["effective_workspace"], "inherit")

        # >= 8 specialists with apply_to_workspace=True triggers parallel_builders (+ share on Git, inherit on non-Git)
        r_git = arena_core.resolve_execution_mode("Refactor engine", blend_code, True, 8, git_enabled=True)
        self.assertEqual(r_git["mode"], "parallel_builders")
        self.assertEqual(r_git["effective_workspace"], "share")

        r_nongit = arena_core.resolve_execution_mode("Refactor engine", blend_code, True, 8, git_enabled=False)
        self.assertEqual(r_nongit["mode"], "parallel_builders")
        self.assertEqual(r_nongit["effective_workspace"], "inherit")

        # Director mode triggers parallel_builders for < 8 when apply_to_workspace=True
        r_dir = arena_core.resolve_execution_mode(
            "Build auth and billing", blend_code, True, 4, git_enabled=True, director_mode="parallel_builders"
        )
        self.assertEqual(r_dir["mode"], "parallel_builders")
        self.assertEqual(r_dir["effective_workspace"], "share")

        # Multi-module signal vs creative veto & explicit overrides
        r_mm = arena_core.resolve_execution_mode(
            "Implement 4 disjoint modules across backend and frontend", blend_code, True, 4, git_enabled=True
        )
        self.assertEqual(r_mm["mode"], "parallel_builders")
        r_cr = arena_core.resolve_execution_mode(
            "Create 4 logo concepts across separate pillars", blend_creative, True, 4, git_enabled=True
        )
        self.assertEqual(r_cr["mode"], "compete")
        r_exp_c = arena_core.resolve_execution_mode(
            "Build 12 modules", blend_code, True, 12, git_enabled=True, requested_mode="compete"
        )
        self.assertEqual(r_exp_c["mode"], "compete")
        r_exp_p = arena_core.resolve_execution_mode(
            "Small fix", blend_code, False, 3, git_enabled=True, requested_mode="parallel_builders"
        )
        self.assertEqual(r_exp_p["mode"], "parallel_builders")
        self.assertEqual(r_exp_p["effective_workspace"], "share")

        # Workspace share error detector
        self.assertTrue(arena_core.is_workspace_share_error(RuntimeError("failed to create shared workspace: not a git repository")))
        self.assertTrue(arena_core.is_workspace_share_error(TypeError("unexpected keyword argument 'workspace'")))
        self.assertFalse(arena_core.is_workspace_share_error(ValueError("JSON schema validation failed")))

        # Wiring check in foxswarm_workflow.py
        with open(os.path.join(SCRIPTS_DIR, "foxswarm_workflow.py"), encoding="utf-8") as f:
            mqa_src = f.read()
        for tok in (
            "resolve_execution_mode",
            "execution_mode",
            "shared_contracts",
            "is_workspace_share_error",
            "Group Integrator",
            "Lead Integrator",
        ):
            self.assertIn(tok, mqa_src, f"Missing Pillar 1 wiring token: {tok}")

    def test_20_p1_universal_discovery_and_installed_only_filter(self):
        tmp = tempfile.mkdtemp(prefix="arena_p1_skills_")
        try:
            g_dir = os.path.join(tmp, "global_skills")
            p_dir = os.path.join(tmp, "plugins")
            w_dir = os.path.join(tmp, "workspace")

            def _write_skill(base, folder, body):
                sdir = os.path.join(base, folder)
                os.makedirs(sdir, exist_ok=True)
                with open(os.path.join(sdir, "SKILL.md"), "w", encoding="utf-8") as f:
                    f.write(body)

            _write_skill(g_dir, "p1-prec-skill", "---\nname: p1-prec-skill\ndescription: Global version\n---\n")
            _write_skill(g_dir, "p1-folded", "---\nname: p1-folded\ndescription: >\n  Line A\n  Line B\n---\n")
            _write_skill(
                os.path.join(p_dir, "p_demo", "skills"),
                "p1-prec-skill",
                "---\nname: p1-prec-skill\ndescription: Plugin version\n---\n",
            )
            _write_skill(
                os.path.join(p_dir, "p_demo", "skills"),
                "p1-quoted",
                '---\nname: p1-quoted\ndescription: "Quoted: val"\n---\n',
            )
            # Disabled plugin skills must be skipped
            os.makedirs(os.path.join(p_dir, "p_off"), exist_ok=True)
            with open(os.path.join(p_dir, "p_off", "plugin.json"), "w", encoding="utf-8") as f:
                json.dump({"name": "p_off", "disabled": True}, f)
            _write_skill(
                os.path.join(p_dir, "p_off", "skills"),
                "p1-disabled",
                "---\nname: p1-disabled\ndescription: Should skip\n---\n",
            )

            # Without project-local: Plugin beats Global
            os.makedirs(w_dir, exist_ok=True)
            disc_gp = arena_core.discover_installed_skills(
                work_dir=w_dir, plugins_dir=p_dir, global_skills_dir=g_dir
            )
            self.assertEqual(disc_gp["p1-prec-skill"]["description"], "Plugin version")
            self.assertEqual(disc_gp["p1-prec-skill"]["scope"], "plugin")
            self.assertEqual(disc_gp["p1-folded"]["description"], "Line A Line B")
            self.assertEqual(disc_gp["p1-quoted"]["description"], "Quoted: val")
            self.assertNotIn("p1-disabled", disc_gp)

            # With project-local (.agent/skills & .gemini/skills): Project beats Plugin & Global
            _write_skill(
                os.path.join(w_dir, ".agent", "skills"),
                "p1-prec-skill",
                "---\nname: p1-prec-skill\ndescription: Project version\n---\n",
            )
            _write_skill(
                os.path.join(w_dir, ".gemini", "skills"),
                "p1-gem-local",
                "---\nname: p1-gem-local\ndescription: Local Gemini skill\n---\n",
            )
            disc_all = arena_core.discover_installed_skills(
                work_dir=w_dir, plugins_dir=p_dir, global_skills_dir=g_dir
            )
            self.assertEqual(disc_all["p1-prec-skill"]["description"], "Project version")
            self.assertEqual(disc_all["p1-prec-skill"]["scope"], "project")
            self.assertIn("p1-gem-local", disc_all)

            # load_local_ecosystem_context works with missing skills_index.md & missing registry.json
            idx_txt, mcps_disp, _sigs, facts, mcp_names = arena_core.load_local_ecosystem_context(
                w_dir,
                skills_index_path=os.path.join(tmp, "missing_index.md"),
                registry_path=os.path.join(tmp, "missing_registry.json"),
                config_root=os.path.join(tmp, "missing_cfg"),
                plugins_dir=p_dir,
                global_skills_dir=g_dir,
            )
            self.assertIn("p1-prec-skill", idx_txt)
            self.assertIn("p1-prec-skill", facts["installed_skill_names"])
            self.assertIsInstance(mcps_disp, list)
            self.assertIsInstance(mcp_names, set)

            # Strict installed-only filtering in detect_and_blend_studios + Godot situational exclusion
            blend_code = arena_core.detect_and_blend_studios(
                "Build Python backend API with tests",
                w_dir,
                self.profiles,
                enabled_mcp_names={"context7"},
                installed_skill_names={"test-driven-development"},
            )
            self.assertEqual(blend_code["mandatory_local_skills"], ["test-driven-development"])
            self.assertEqual(blend_code["installed_mandatory_skills"], ["test-driven-development"])
            self.assertEqual([m["server"] for m in blend_code["mandatory_mcp_servers"]], ["context7"])

            blend_html_game = arena_core.detect_and_blend_studios(
                "Build a 2D HTML5 Canvas platformer game with juicy game feel",
                w_dir,
                self.profiles,
                enabled_mcp_names={"godot-mcp", "playwright"},
                installed_skill_names={"game-feel", "godot-master", "godot-gdscript"},
            )
            self.assertIn("game-feel", blend_html_game["mandatory_local_skills"])
            self.assertFalse(any("godot" in s for s in blend_html_game["mandatory_local_skills"]))
            all_sit = [s for lst in blend_html_game["situational_local_skills"].values() for s in lst]
            self.assertFalse(any("godot" in s for s in all_sit))
            self.assertNotIn("godot-mcp", [m["server"] for m in blend_html_game["mandatory_mcp_servers"]])
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_21_p1_neon_large_repo_and_gated_grounding(self):
        tmp = tempfile.mkdtemp(prefix="arena_p1_repo_")
        try:
            for folder in ("src", "api", "tests"):
                os.makedirs(os.path.join(tmp, folder), exist_ok=True)
            os.makedirs(os.path.join(tmp, "node_modules", "ignored_pkg"), exist_ok=True)
            with open(os.path.join(tmp, "pyproject.toml"), "w", encoding="utf-8") as f:
                f.write("[project]\nname='demo'\n")
            with open(os.path.join(tmp, "package.json"), "w", encoding="utf-8") as f:
                f.write('{"name":"demo"}')
            with open(os.path.join(tmp, "node_modules", "ignored_pkg", "skip.js"), "w", encoding="utf-8") as f:
                f.write("export default 1;\n")
            for i in range(15):
                with open(os.path.join(tmp, "src", f"mod_{i}.py"), "w", encoding="utf-8") as f:
                    f.write("x = 1\n")
            for i in range(15):
                with open(os.path.join(tmp, "api", f"route_{i}.ts"), "w", encoding="utf-8") as f:
                    f.write("export const x = 1;\n")

            smap = arena_core.build_fast_repo_structure_map(tmp)
            self.assertIn("REPO STRUCTURE MAP", smap)
            self.assertIn("Python (15)", smap)
            self.assertIn("TypeScript (15)", smap)
            self.assertIn("src/", smap)
            self.assertIn("pyproject.toml", smap)
            self.assertNotIn("node_modules", smap)
            self.assertFalse(arena_core.detect_long_dashes(smap)["found"])

            # Zero accelerators -> Python structural map fallback
            acc_none = arena_core.detect_large_repo_and_accelerators(tmp, installed_skills=set(), installed_mcps=set())
            self.assertTrue(acc_none["is_large_repo"])
            self.assertEqual(acc_none["mode"], "python_map")
            self.assertEqual(acc_none["directive"], "")
            self.assertIn("REPO STRUCTURE MAP", acc_none["context_block"])

            # With Graphify + CodeGraph installed -> targeted accelerator directive
            acc_both = arena_core.detect_large_repo_and_accelerators(
                tmp, installed_skills={"graphify"}, installed_mcps={"codegraph"}
            )
            self.assertTrue(acc_both["is_large_repo"])
            self.assertEqual(acc_both["mode"], "accelerator")
            self.assertIn("CodeGraph", acc_both["directive"])
            self.assertIn("Graphify", acc_both["directive"])

            # Small repo (< 25 files) -> small_repo, empty context_block
            small = tempfile.mkdtemp(prefix="arena_p1_small_")
            try:
                with open(os.path.join(small, "app.py"), "w", encoding="utf-8") as f:
                    f.write("print(1)\n")
                acc_small = arena_core.detect_large_repo_and_accelerators(small, set(), set())
                self.assertFalse(acc_small["is_large_repo"])
                self.assertEqual(acc_small["mode"], "small_repo")
                self.assertEqual(acc_small["context_block"], "")
            finally:
                shutil.rmtree(small, ignore_errors=True)

            # Strictly gated grounding checklist
            sample_checklist = [
                "Inspect project files and define clear acceptance criteria.",
                "Fetch current API docs via context7 MCP.",
                "Query mobbin MCP for real shipped screens.",
                "Query 60fps MCP for spring curves.",
                "Explore components via 21st-ui.",
                "Check graphify knowledge graph.",
                "Run codegraph_explore on callers.",
                "Generate voiceover with elevenlabs.",
                "Inspect scene via blender MCP.",
                "Inspect project.godot via godot-mcp.",
                "Export deck via canva_canva.",
                "Validate STEP via cad_cad.",
                "Capture screenshots with playwright.",
                "Check -14 LUFS loudness with ffmpeg.",
            ]
            empty_res = arena_core.filter_grounding_checklist_for_ecosystem(
                sample_checklist, installed_skills=set(), installed_mcps=set(), available_binaries=set()
            )
            self.assertEqual(empty_res, ["Inspect project files and define clear acceptance criteria."])

            partial_res = arena_core.filter_grounding_checklist_for_ecosystem(
                sample_checklist,
                installed_skills={"graphify"},
                installed_mcps={"context7", "mobbin"},
                available_binaries=set(),
            )
            joined = "\n".join(partial_res).lower()
            self.assertIn("context7", joined)
            self.assertIn("mobbin", joined)
            self.assertIn("graphify", joined)
            for absent in ("60fps", "21st-ui", "codegraph", "elevenlabs", "blender", "godot", "canva", "cad_cad", "playwright", "ffmpeg"):
                self.assertNotIn(absent, joined)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_22_p1_silent_web_and_ffmpeg_probes(self):
        tmp = tempfile.mkdtemp(prefix="arena_p1_probes_")
        try:
            # 1. Web probe: non-HTML skips cleanly; absent playwright skips cleanly
            txt_p = os.path.join(tmp, "readme.txt")
            with open(txt_p, "w", encoding="utf-8") as f:
                f.write("hello\n")
            wp_none = arena_core.probe_web_deliverable_headless(tmp, files_touched=["readme.txt"])
            self.assertEqual(wp_none["status"], "skipped")
            self.assertEqual(wp_none["reason"], "no_web_deliverable")

            ok_html = os.path.join(tmp, "ok.html")
            with open(ok_html, "w", encoding="utf-8") as f:
                f.write(
                    "<!doctype html><html><head><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'>"
                    "<style>body{margin:0;padding:16px;font-family:sans-serif;}</style></head>"
                    "<body><h1>Clean Page</h1><p>Fits 420px and 1280px cleanly.</p></body></html>"
                )
            bad_html = os.path.join(tmp, "bad.html")
            with open(bad_html, "w", encoding="utf-8") as f:
                f.write(
                    "<!doctype html><html><head><meta charset='utf-8'></head>"
                    "<body><div style='width:2400px;height:40px'>Overflow</div>"
                    "<script>console.error('BOOM_CONSOLE'); throw new Error('BOOM_PAGE');</script></body></html>"
                )

            wp_absent = arena_core.probe_web_deliverable_headless(
                tmp, files_touched=["ok.html"], _playwright_available=False
            )
            self.assertEqual(wp_absent["status"], "skipped")
            self.assertEqual(wp_absent["reason"], "tool_not_installed")

            if importlib.util.find_spec("playwright") is not None:
                wp_ok = arena_core.probe_web_deliverable_headless(tmp, files_touched=["ok.html"])
                if wp_ok["status"] != "skipped":
                    self.assertEqual(wp_ok["status"], "ok", f"Clean HTML failed probe: {wp_ok}")
                    self.assertEqual(wp_ok["console_errors"], [])
                    self.assertEqual(wp_ok["page_errors"], [])
                    self.assertEqual(wp_ok["horizontal_overflow"], [])

                wp_bad = arena_core.probe_web_deliverable_headless(tmp, files_touched=["bad.html"])
                if wp_bad["status"] != "skipped":
                    self.assertEqual(wp_bad["status"], "issues_found")
                    self.assertTrue(wp_bad["console_errors"], f"Expected console error: {wp_bad}")
                    self.assertTrue(wp_bad["page_errors"], f"Expected page error: {wp_bad}")
                    self.assertTrue(wp_bad["horizontal_overflow"], f"Expected overflow: {wp_bad}")
                    self.assertTrue(wp_bad["severe_overflow_hits"], f"Expected severe overflow: {wp_bad}")

                    capped_web = arena_core.enforce_dual_caps(
                        [
                            {
                                "judge": "Judge",
                                "score": 96,
                                "concrete_proof_verified": True,
                                "world_benchmark_passed": True,
                                "anti_patterns_triggered": [],
                                "blocking_issues": [],
                            }
                        ],
                        web_probe=wp_bad,
                    )[0]
                    self.assertEqual(capped_web["score"], 75)
                    self.assertIn("web_runtime_cap_75", capped_web["caps_applied"])
                    self.assertIn("web_overflow_cap_80", capped_web["caps_applied"])

            # 2. FFmpeg/FFprobe media probe: non-media skips; missing tool skips; real synthetic MP4 verified silently
            mp_none = arena_core.probe_video_audio_ffmpeg(tmp, files_touched=["readme.txt"])
            self.assertEqual(mp_none["status"], "skipped")
            self.assertEqual(mp_none["reason"], "no_media_deliverable")

            fake_mp4 = os.path.join(tmp, "dummy.mp4")
            with open(fake_mp4, "wb") as f:
                f.write(b"\x00" * 16)
            mp_absent = arena_core.probe_video_audio_ffmpeg(
                tmp, files_touched=["dummy.mp4"], _ffprobe_path="", _ffmpeg_path=""
            )
            self.assertEqual(mp_absent["status"], "skipped")
            self.assertEqual(mp_absent["reason"], "tool_not_installed")

            ffmpeg_exe = shutil.which("ffmpeg")
            ffprobe_exe = shutil.which("ffprobe")
            if ffmpeg_exe and ffprobe_exe:
                ok_mp4 = os.path.join(tmp, "ok_14lufs.mp4")
                loud_mp4 = os.path.join(tmp, "quiet_32lufs.mp4")
                for out_mp4, amp in ((ok_mp4, "0.28"), (loud_mp4, "0.04")):
                    subprocess.run(
                        [
                            ffmpeg_exe,
                            "-y",
                            "-f", "lavfi", "-i", "color=c=black:s=320x180:r=30:d=1",
                            "-f", "lavfi", "-i", f"aevalsrc={amp}*sin(2*PI*1000*t):d=1:s=48000",
                            "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
                            "-shortest", out_mp4,
                        ],
                        check=True,
                        capture_output=True,
                        timeout=20,
                        creationflags=arena_core.NO_WINDOW_FLAGS,
                    )
                mp_ok = arena_core.probe_video_audio_ffmpeg(tmp, files_touched=["ok_14lufs.mp4"])
                self.assertEqual(mp_ok["status"], "ok", f"Expected clean -14 LUFS MP4: {mp_ok}")
                self.assertEqual(mp_ok["files"][0]["width"], 320)
                self.assertEqual(mp_ok["files"][0]["height"], 180)
                self.assertTrue(mp_ok["files"][0]["has_audio"])
                self.assertIsNotNone(mp_ok["files"][0]["integrated_lufs"])

                mp_bad = arena_core.probe_video_audio_ffmpeg(tmp, files_touched=["quiet_32lufs.mp4"])
                self.assertEqual(mp_bad["status"], "issues_found")
                self.assertTrue(mp_bad["loudness_warnings"])
                capped_media = arena_core.enforce_dual_caps(
                    [
                        {
                            "judge": "Judge",
                            "score": 96,
                            "concrete_proof_verified": True,
                            "world_benchmark_passed": True,
                            "anti_patterns_triggered": [],
                            "blocking_issues": [],
                        }
                    ],
                    media_probe=mp_bad,
                )[0]
                self.assertEqual(capped_media["score"], 80)
                self.assertIn("media_loudness_cap_80", capped_media["caps_applied"])

            # Verify run_local_preflight_probes exposes web_probe and media_probe keys
            pf = arena_core.run_local_preflight_probes(tmp, files_touched=["readme.txt"], active_studios=["code_strategy"])
            self.assertIn("web_probe", pf)
            self.assertIn("media_probe", pf)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_23_p1_cleanliness_hygiene_and_universal_profiles(self):
        banned_tokens = [
            "google_ai_ultra_before_paid_api",
            "lazy_mcp_gateway_only",
            "plugin_mcp_map",
        ]
        extra_private = os.environ.get("FOXSWARM_PRIVATE_BANNED_TOKENS", "")
        if extra_private.strip():
            banned_tokens.extend(
                tok.strip().lower()
                for tok in re.split(r"[,;\r\n]+", extra_private)
                if tok.strip()
            )
        concrete_user_path_re = re.compile(
            r"(?:[A-Za-z]:\\{1,2}(?:Users|Documents and Settings)\\{1,2}(?!dev\b|Public\b|Default\b|DefaultUser0\b)[A-Za-z0-9._-]+"
            r"|/(?:Users|home)/(?!dev\b|Shared\b)[A-Za-z0-9._-]+"
            r"|/mnt/[a-z]/Users/(?!dev\b|Public\b)[A-Za-z0-9._-]+)"
        )
        local_cache_drive_re = re.compile(r"(?i)[A-Za-z]:\\{1,2}caches\\{1,2}")
        personal_email_re = re.compile(
            r"\b[A-Za-z0-9._%+-]+@(?!example\.(?:com|org|net)\b|local\b|localhost\b|users\.noreply\.github\.com\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b"
        )
        targets = (
            os.path.join(ARENA_ROOT, "studios", "studio_profiles.json"),
            os.path.join(SCRIPTS_DIR, "foxswarm_core.py"),
            os.path.join(SCRIPTS_DIR, "foxswarm_workflow.py"),
        )
        for path in targets:
            with open(path, encoding="utf-8") as f:
                txt = f.read()
            low = txt.lower()
            for tok in banned_tokens:
                self.assertNotIn(tok, low, f"Forbidden token '{tok}' left in {os.path.basename(path)}")
            self.assertIsNone(
                concrete_user_path_re.search(txt),
                f"Concrete personal user path left in {os.path.basename(path)}",
            )
            self.assertIsNone(
                local_cache_drive_re.search(txt),
                f"Hardcoded local cache drive path left in {os.path.basename(path)}",
            )
            self.assertIsNone(
                personal_email_re.search(txt),
                f"Potential PII email left in {os.path.basename(path)}",
            )
            for pat_name, pat_re in arena_core.SECRET_LEAK_PATTERNS:
                self.assertIsNone(
                    pat_re.search(txt),
                    f"Secret leak pattern '{pat_name}' matched in {os.path.basename(path)}",
                )
            self.assertFalse(
                arena_core.detect_long_dashes(txt)["found"],
                f"Forbidden long dash left in {os.path.basename(path)}",
            )

        # Games studio must be engine-neutral (Godot skills live in situational, not mandatory)
        games_mand = self.profiles["studios"]["games"]["mandatory_local_skills"]
        self.assertFalse(any("godot" in s for s in games_mand), f"Godot still forced in games mandatory: {games_mand}")
        self.assertIn("godot_engine", self.profiles["studios"]["games"]["situational_local_skills"])

    def test_24_swarm_plain_text_briefs_and_trailing_arena_tag(self):
        # 1. Trailing ARENA_TAG keeps Line 1 as clean plain-text Role header (zero # / ## / ** noise)
        prompt = arena_core.attach_arena_tag("Role: Specialist · Graph Topology\n\nBuild clean layout.", "run_abc", "stage_2_compete_3")
        lines = prompt.splitlines()
        self.assertEqual(lines[0], "Role: Specialist · Graph Topology")
        self.assertEqual(lines[-1], "[ARENA_TAG run=run_abc agent=stage_2_compete_3]")

        # 2. Plain-text formatters eliminate raw JSON soup, raw ## / ** noise, and long dashes
        crit_md = arena_core.format_judge_critique_markdown(
            [
                {
                    "judge": "R1 · Engineering & Proof Judge",
                    "score": 88,
                    "sub_scores": {"engineering": 90, "design": 88, "polish": 86},
                    "caps_applied": [],
                    "blocking_issues": ["Fix failing test \u2014 urgent"],
                    "minor_polish_issues": ["Trim padding by 2px"],
                    "strengths_to_preserve": ["Fast startup"],
                    "anti_patterns": [],
                    "surgical_fix_instructions": "Edit file.py line 12.",
                }
            ]
        )
        self.assertIn("Priority Jury Fixes", crit_md)
        self.assertIn("Blocking issues (MUST FIX):", crit_md)
        self.assertNotIn("## ", crit_md)
        self.assertNotIn("**", crit_md)
        self.assertNotIn('{"judge":', crit_md)
        self.assertFalse(arena_core.detect_long_dashes(crit_md)["found"])

        pf_md = arena_core.format_preflight_markdown(
            {
                "files_checked_count": 4,
                "disk_long_dashes": {"found": False, "total_count": 0, "files": []},
                "visual_artifacts": {"required": True, "verified": ["qa.png"], "missing": []},
                "static_checks": {"json_errors": [], "py_syntax_errors": [], "secret_hits": [], "ruff_issues": []},
                "web_probe": {"status": "skipped"},
                "media_probe": {"status": "skipped"},
            }
        )
        self.assertIn("Local Preflight Probes", pf_md)
        self.assertIn("qa.png", pf_md)
        self.assertNotIn("## ", pf_md)
        self.assertNotIn("**", pf_md)
        self.assertNotIn("skipped", pf_md)
        self.assertNotIn('{"files_checked_count":', pf_md)

        champ_md = arena_core.format_champion_markdown(
            {
                "summary": "Clean champion",
                "merged_from": ["Track 1", "Track 2"],
                "files_touched": ["app.js"],
                "rendered_artifacts": ["shot.png"],
                "self_checks_run": ["npm test: 31/31 pass"],
                "deliverable": "Complete implementation.",
            }
        )
        self.assertIn("Current Champion Snapshot", champ_md)
        self.assertNotIn("## ", champ_md)
        self.assertNotIn("**", champ_md)
        self.assertNotIn('{"summary":', champ_md)

        # 3. Verify foxswarm_workflow.py has ZERO json.dumps calls inside sub-agent prompts (only final print)
        with open(os.path.join(SCRIPTS_DIR, "foxswarm_workflow.py"), encoding="utf-8") as f:
            mqa_src = f.read()
        dumps_hits = re.findall(r"json\.dumps\(", mqa_src)
        self.assertEqual(len(dumps_hits), 1, f"Expected only final result print json.dumps, found {len(dumps_hits)}")
        self.assertNotIn("RAM-safe", mqa_src)
        self.assertNotIn("5.7-studio-proof-live", mqa_src)

    def test_25_curated_offline_aaa_vocabulary_scoped_to_games_and_3d(self):
        # Non-game / non-3D studios emit 0 tokens of curated_vocabulary
        web_blend = arena_core.detect_and_blend_studios(
            "Build a responsive SaaS billing dashboard in React",
            work_dir=ARENA_ROOT,
            profiles_data=self.profiles,
            explicit_studios="apps_web_ui",
        )
        self.assertEqual(web_blend["curated_vocabulary"], [])
        self.assertEqual(arena_core.format_curated_vocabulary_markdown(web_blend), "")

        # Games and 3D studios include concise offline AAA craft vocabulary
        game_blend = arena_core.detect_and_blend_studios(
            "Build a responsive 2D roguelike combat arena with coyote time and hitstop",
            work_dir=ARENA_ROOT,
            profiles_data=self.profiles,
            explicit_studios="games",
        )
        self.assertTrue(len(game_blend["curated_vocabulary"]) >= 4)
        vocab_md = arena_core.format_curated_vocabulary_markdown(game_blend)
        self.assertIn("Domain Craft Vocabulary", vocab_md)
        self.assertNotIn("## ", vocab_md)
        self.assertIn("Coyote time", vocab_md)

        d3_blend = arena_core.detect_and_blend_studios(
            "Build a Three.js PBR product turntable with AgX tone mapping",
            work_dir=ARENA_ROOT,
            profiles_data=self.profiles,
            explicit_studios="3d_webgl",
        )
        self.assertTrue(len(d3_blend["curated_vocabulary"]) >= 4)
        self.assertIn("AgX", arena_core.format_curated_vocabulary_markdown(d3_blend))

    def _resolve_expected_sidecar_uri(self):
        with open(os.path.join(PLUGIN_ROOT, "plugin.json"), encoding="utf-8") as f:
            plugin_meta = json.load(f)
        sidecars_root = os.path.join(PLUGIN_ROOT, "sidecars")
        self.assertTrue(os.path.isdir(sidecars_root), f"Missing sidecars directory at {sidecars_root}")
        sidecar_dirs = sorted(
            d for d in os.listdir(sidecars_root) if os.path.isfile(os.path.join(sidecars_root, d, "sidecar.json"))
        )
        self.assertEqual(len(sidecar_dirs), 1, f"Expected 1 sidecar manifest, found {sidecar_dirs}")
        sidecar_folder = sidecar_dirs[0]
        with open(os.path.join(sidecars_root, sidecar_folder, "sidecar.json"), encoding="utf-8") as f:
            sc_meta = json.load(f)
        self.assertTrue(sc_meta.get("has_web_ui"), "Sidecar manifest must declare has_web_ui: true")
        aux_views = [
            v
            for v in (sc_meta.get("ui_config", {}).get("views") or [])
            if v.get("entrypoint") == "SIDECAR_UI_ENTRYPOINT_AUX_PANE"
        ]
        self.assertTrue(aux_views, "Sidecar manifest must declare SIDECAR_UI_ENTRYPOINT_AUX_PANE view")
        view_path = str(aux_views[0].get("path") or "/")
        if not view_path.startswith("/"):
            view_path = "/" + view_path
        plugin_ns = str(plugin_meta.get("name") or "foxswarm")
        return f"sidecar://{plugin_ns}/{sidecar_folder}{view_path}"

    def test_26_skill_md_t0_launch_pill_contract(self):
        skill_md_path = os.path.join(ARENA_ROOT, "SKILL.md")
        with open(skill_md_path, "rb") as f:
            raw_bytes = f.read()
        self.assertFalse(raw_bytes.startswith(b"\xef\xbb\xbf"), "SKILL.md must be UTF-8 without BOM")
        raw = raw_bytes.decode("utf-8")

        lines = raw.splitlines()
        self.assertLess(len(lines), 95, f"SKILL.md must stay strictly under 95 lines (found {len(lines)})")
        self.assertFalse(arena_core.detect_long_dashes(raw)["found"], "Forbidden em-dash or en-dash in SKILL.md")
        self.assertNotIn("\u2014", raw)
        self.assertNotIn("\u2013", raw)
        self.assertIsNone(
            re.search(r"[\u00e0\u00e2\u00e4\u00e7\u00e8\u00e9\u00ea\u00eb\u00ee\u00ef\u00f4\u00f6\u00f9\u00fb\u00fc\u00c0\u00c7\u00c8\u00c9\u00ca\u00d9]", raw),
            "SKILL.md must be 100% English (found accented French character)",
        )
        low = raw.lower()
        for fr_tok in ("ouvrir foxswarm", "lancement", "toujours", "jamais", "obligatoire"):
            self.assertNotIn(fr_tok, low, f"Non-English token '{fr_tok}' found in SKILL.md")

        personal_markers = (
            bytes((102, 121, 97, 110, 105)).decode("ascii"),
            bytes((121, 97, 110, 105, 115)).decode("ascii"),
        )
        for marker in personal_markers:
            self.assertNotIn(marker, low, "Hardcoded personal marker found in SKILL.md")
        concrete_user_path_re = re.compile(
            r"(?:[A-Za-z]:\\Users\\[A-Za-z0-9._-]+|/Users/[A-Za-z0-9._-]+|/home/[A-Za-z0-9._-]+)"
        )
        self.assertIsNone(concrete_user_path_re.search(raw), "Hardcoded personal user path found in SKILL.md")

        expected_uri = self._resolve_expected_sidecar_uri()
        expected_pill = f"[Open FoxSwarm]({expected_uri})"
        sidecar_uris = re.findall(r"sidecar://[^\s)\"`'>]+", raw)
        self.assertGreaterEqual(len(sidecar_uris), 2, "SKILL.md must surface sidecar:// pill at top and in Standard Launch")
        uri_re = re.compile(r"^sidecar://[a-z0-9._-]+/[a-z0-9._-]+/[^\s)\"`'>]*$")
        for uri in sidecar_uris:
            self.assertRegex(uri, uri_re, f"Malformed sidecar:// URI in SKILL.md: {uri}")
            self.assertEqual(uri, expected_uri, f"Mismatched sidecar:// URI in SKILL.md: got {uri}, expected {expected_uri}")

        same_turn_re = re.compile(r"\bsame\b.{0,40}\bturn\b", re.DOTALL)
        no_defer_re = re.compile(r"\bnever\b.{0,80}\b(defer|wait)\b", re.DOTALL)
        top_section = "\n".join(lines[:25])
        top_low = top_section.lower()
        self.assertIn(expected_pill, top_section, "Top callout must include [Open FoxSwarm](sidecar://...) pill")
        self.assertIn("run_workflow", top_low)
        self.assertIn("t=0s", top_low)
        self.assertRegex(top_low, same_turn_re)
        self.assertIn("must", top_low)
        self.assertRegex(top_low, no_defer_re)

        launch_idx = raw.find("## Standard Launch")
        self.assertGreater(launch_idx, 0, "Missing '## Standard Launch' section in SKILL.md")
        launch_section = raw[launch_idx:]
        launch_low = launch_section.lower()
        self.assertIn(expected_pill, launch_section, "Standard Launch must include [Open FoxSwarm](sidecar://...) pill")
        self.assertIn("t=0s", launch_low)
        self.assertRegex(launch_low, same_turn_re)
        self.assertRegex(launch_low, no_defer_re)
        self.assertIn("run_workflow(", launch_section)

    def test_27_mcp_app_bundle_budget_and_media_compliance(self):
        bundle_path = os.path.join(PLUGIN_ROOT, "ui", "foxswarm.html")
        self.assertTrue(os.path.isfile(bundle_path), f"Missing compiled MCP App bundle at {bundle_path}")

        with open(bundle_path, "rb") as f:
            raw_bytes = f.read()
        self.assertFalse(raw_bytes.startswith(b"\xef\xbb\xbf"), "ui/foxswarm.html must be UTF-8 without BOM")

        mib = 1024 * 1024
        byte_size = len(raw_bytes)
        self.assertGreater(byte_size, 10_000, "ui/foxswarm.html appears empty or truncated")
        self.assertLess(
            byte_size,
            10 * mib,
            f"ui/foxswarm.html exceeds Antigravity 10 MiB SEP-1865 limit: {byte_size:,} B ({byte_size / mib:.2f} MiB)",
        )
        self.assertLess(
            byte_size,
            4 * mib,
            f"ui/foxswarm.html exceeds strict 4 MiB build budget: {byte_size:,} B ({byte_size / mib:.2f} MiB)",
        )

        html_text = raw_bytes.decode("utf-8")
        webm_uris = re.findall(r"data:video/webm[^\s\"'<>]*", html_text, flags=re.IGNORECASE)
        self.assertEqual(len(webm_uris), 0, f"Expected 0 inlined data:video/webm URIs, found {len(webm_uris)}")
        self.assertRegex(
            html_text,
            r"window\.ARENA_MASCOT_VIDEOS\s*=\s*\{\s*\}\s*;",
            "ui/foxswarm.html must emit empty window.ARENA_MASCOT_VIDEOS={};",
        )

        m_start = re.search(r"window\.ARENA_MASCOTS\s*=\s*", html_text)
        self.assertIsNotNone(m_start, "Missing window.ARENA_MASCOTS map in ui/foxswarm.html")
        mascot_map, _ = json.JSONDecoder().raw_decode(html_text, m_start.end())
        awake_keys = (
            "directeur", "studios", "ancrage", "codeur", "designer", "visuel_ab",
            "fusionneur", "juge_tech", "juge_mondial", "juge_design", "avocat_diable", "repos",
        )
        expected_keys = set(awake_keys) | {f"{k}_sleep" for k in awake_keys if k != "repos"}
        self.assertEqual(set(mascot_map.keys()), expected_keys, f"Expected 23 WebP mascot keys, got {len(mascot_map)}")
        for key, uri in mascot_map.items():
            self.assertTrue(
                isinstance(uri, str) and uri.startswith("data:image/webp;base64,") and len(uri) > 64,
                f"Invalid embedded WebP sprite for key '{key}'",
            )

        mascots_dir = os.path.join(PLUGIN_ROOT, "assets", "mascots")
        for key in (k for k in awake_keys if k != "repos"):
            self.assertTrue(
                os.path.isfile(os.path.join(mascots_dir, f"px_{key}.webm")),
                f"Missing Sidecar HTTP video asset px_{key}.webm",
            )

        self.assertFalse(arena_core.detect_long_dashes(html_text)["found"], "Forbidden long dash in ui/foxswarm.html")
        concrete_user_path_re = re.compile(
            r"(?:[A-Za-z]:\\Users\\[A-Za-z0-9._-]+|/Users/[A-Za-z0-9._-]+|/home/[A-Za-z0-9._-]+)"
        )
        self.assertIsNone(concrete_user_path_re.search(html_text), "Hardcoded personal user path in ui/foxswarm.html")

    def test_28_clean_plain_text_contractor_memos_and_brief_dossier(self):
        # 1. Zero raw ## headings or ** bold markers in foxswarm_workflow.py prompt templates
        with open(os.path.join(SCRIPTS_DIR, "foxswarm_workflow.py"), encoding="utf-8") as f:
            wf_src = f.read()
        self.assertNotIn("## ", wf_src, "Raw Markdown ## headings must not appear in foxswarm_workflow.py prompts")
        self.assertNotIn("### ", wf_src, "Raw Markdown ### headings must not appear in foxswarm_workflow.py prompts")
        self.assertIsNone(
            re.search(r"\*\*[A-Za-z0-9][^*\n]+\*\*", wf_src),
            "Raw Markdown **bold** wrappers must not appear in foxswarm_workflow.py prompts",
        )

        # 2. format_markdown_bullets preserves full 420+ char contracts without mid-word '...' chopping
        long_contract = (
            "In ui/graph.js wire #gHideInactive and #gShowAll cleanly so Live mode filters Steps and Network "
            "strictly to running agents while historical playback via Play, Start, Prev, Next, or the timeline "
            "scrubber automatically suspends hideInactive and seamlessly restores it when returning to Live "
            "without ever dropping step indices or leaving an orphan detail card below the stage."
        )
        self.assertGreater(len(long_contract), 340)
        bullets = arena_core.format_markdown_bullets([f"## {long_contract} **guaranteed**"])
        self.assertNotIn("##", bullets)
        self.assertNotIn("**", bullets)
        self.assertNotIn("...", bullets)
        self.assertIn("orphan detail card below the stage.", bullets)

        # Optional explicit max_item_chars cuts cleanly on word boundary
        bounded = arena_core.format_markdown_bullets([long_contract], max_item_chars=120)
        self.assertTrue(bounded.endswith("..."))
        self.assertLessEqual(len(bounded), 124)

        # 3. filter_contracts_for_scope preserves <= 6 and scopes cleanly when > 6
        many_contracts = [f"Contract {i}: touches ui/graph.js" if i in (1, 5) else f"Contract {i}: touches backend_core.mjs" for i in range(9)]
        scoped = arena_core.filter_contracts_for_scope(many_contracts, owned_scope="ui/graph.js, ui/styles.css", angle_name="Graph")
        self.assertEqual(len(scoped), 2)
        self.assertTrue(all("ui/graph.js" in c for c in scoped))
        self.assertEqual(len(arena_core.filter_contracts_for_scope(many_contracts[:5], owned_scope="ui/graph.js")), 5)

        # 4. write_run_brief_file & build_run_brief_document produce a spotless plain-text brief.md
        tmp_runs = tempfile.mkdtemp(prefix="foxswarm_brief_")
        try:
            doc = arena_core.build_run_brief_document(
                raw_task="Build clean UI",
                director_pack={
                    "sharpened_task": "## Ship crisp **Swarm** UI",
                    "must_haves": ["**Zero** overflow at 370px"],
                    "verification_checks": ["Run tests"],
                    "look_dev_and_anti_slop": "Monochrome **Apple** craft \u2014 zero slop",
                    "skills_playbook": "1. Verify everything.",
                },
                studio_rules_text="- Silent QA: headless only",
                shared_contracts=["DOM Contract: #gHideInactive"],
            )
            brief_path = arena_core.write_run_brief_file("run_brief_01", doc, runs_dir=tmp_runs)
            self.assertTrue(os.path.isfile(brief_path))
            with open(brief_path, encoding="utf-8") as f:
                saved = f.read()
            self.assertNotIn("## ", saved)
            self.assertNotIn("**", saved)
            self.assertFalse(arena_core.detect_long_dashes(saved)["found"])
            self.assertIn("FoxSwarm Project Dossier", saved)
            self.assertIn("DOM Contract: #gHideInactive", saved)
        finally:
            shutil.rmtree(tmp_runs, ignore_errors=True)

    def test_29_fast_start_helpers_and_goal_sanitization(self):
        self.assertEqual(arena_core.sanitize_goal_field("  ## **Upgrade** UI \u2014 Fast\nStart "), "Upgrade UI - Fast Start")
        self.assertEqual(arena_core.sanitize_goal_field(None), "")

        raw_tracks = [
            {"name": " **Core** \u2014 Py ", "strategy": "Fast-start \u2013 pure", "owned_scope": ["a.py", "b.py"], "do_not_touch": "ui/", "deliverable_contract": "Exit 0"},
            {"name": "No Strategy", "strategy": "  "},
            {"name": "", "strategy": "No Name"},
            "bad",
            {"name": "UI Track", "strategy": "SVG spinner"},
        ]
        norm = arena_core.normalize_preplanned_tracks(raw_tracks)
        self.assertEqual(len(norm), 2)
        self.assertEqual(set(norm[0].keys()), {"name", "strategy", "owned_scope", "do_not_touch", "deliverable_contract"})
        self.assertEqual(norm[0]["name"], "Core - Py")
        self.assertEqual(norm[0]["owned_scope"], "a.py, b.py")
        self.assertFalse(arena_core.detect_long_dashes(json.dumps(norm))["found"])

        twelve = [{"name": f"M{i}", "strategy": f"Build {i}"} for i in range(12)]
        self.assertEqual(len(arena_core.normalize_preplanned_tracks(json.dumps(twelve))), 12)
        self.assertEqual(arena_core.normalize_preplanned_tracks(None), [])

        blend = arena_core.detect_and_blend_studios("Python orchestration", ARENA_ROOT, self.profiles, explicit_studios="code_strategy")
        pack = arena_core.build_fast_start_director_pack(
            "Ship upgrades \u2014 now", "Fast-Start \u2014 Engine", "Zero wait \u2013 parallel", twelve,
            "## Ship **Fast-Start**", ["Zero long dashes \u2014 ok"], ["Run unittest"], "Monochrome \u2014 craft",
            ["Contract: goal_updated"], blend, "auto",
        )
        for k in ("goal_title", "goal_subtitle", "sharpened_task", "expert_terms_and_analogies", "look_dev_and_anti_slop", "skills_playbook", "selected_skills", "selected_mcp_servers", "must_haves", "verification_checks", "execution_mode", "shared_contracts", "angles"):
            self.assertIn(k, pack)
        self.assertEqual((pack["goal_title"], pack["goal_subtitle"], len(pack["angles"]), pack["execution_mode"]), ("Fast-Start - Engine", "Zero wait - parallel", 12, "parallel_builders"))
        self.assertFalse(arena_core.detect_long_dashes(json.dumps(pack))["found"])

        concept = arena_core.build_fast_start_director_pack("2 concepts", tracks=[{"name": "A", "strategy": "S1"}, {"name": "B", "strategy": "S2"}], studio_blend=blend)
        self.assertEqual((concept["execution_mode"], concept["goal_title"]), ("compete", ""))

        self.assertFalse(arena_core.resolve_grounding_enabled(True, None, "auto", fast_start_enabled=True))
        self.assertTrue(arena_core.resolve_grounding_enabled(False, True, "auto", fast_start_enabled=True))
        self.assertTrue(arena_core.resolve_grounding_enabled(False, None, False, fast_start_enabled=True))
        self.assertFalse(arena_core.resolve_grounding_enabled(True, True, True, fast_start_enabled=True))
        self.assertTrue(arena_core.resolve_grounding_enabled(True, None, "auto", fast_start_enabled=False))

        self.assertEqual(arena_core.resolve_goal_update_payload("", "", {"goal_title": "A \u2014 B", "goal_subtitle": "Sub"})[2], {"goal_title": "A - B", "goal_subtitle": "Sub"})
        self.assertIsNone(arena_core.resolve_goal_update_payload("Caller", "Sub", {"goal_title": "Dir", "goal_subtitle": "DirSub"})[2])
        self.assertEqual(arena_core.resolve_goal_update_payload("Caller", "", {"goal_title": "Dir", "goal_subtitle": "DirSub"})[2], {"goal_title": "Caller", "goal_subtitle": "DirSub"})

    _WRAPPED_WORKFLOW_CACHE = {}

    @staticmethod
    def _wrap_top_level_await_source(src: str) -> str:
        """Wrap top-level workflow statements into an async entry point preserving multiline literals."""
        lines = src.splitlines(keepends=True)
        no_indent_lines = set()
        fstring_start = getattr(tokenize, "FSTRING_START", None)
        fstring_end = getattr(tokenize, "FSTRING_END", None)
        fstring_start_lines = []
        for tok in tokenize.generate_tokens(io.StringIO(src).readline):
            start_line, end_line = tok.start[0], tok.end[0]
            if fstring_start_lines:
                base_line = fstring_start_lines[0]
                for ln_no in range(max(start_line, base_line + 1), end_line + 1):
                    no_indent_lines.add(ln_no)
            if fstring_start is not None and tok.type == fstring_start:
                fstring_start_lines.append(start_line)
            elif fstring_end is not None and tok.type == fstring_end:
                if fstring_start_lines:
                    fstring_start_lines.pop()
            elif tok.type == tokenize.STRING and end_line > start_line:
                for ln_no in range(start_line + 1, end_line + 1):
                    no_indent_lines.add(ln_no)
        body_lines = [
            raw_line if (idx in no_indent_lines or not raw_line.strip()) else ("    " + raw_line)
            for idx, raw_line in enumerate(lines, start=1)
        ]
        wrapped = "async def _run_foxswarm_workflow():\n" + "".join(body_lines)
        tree = ast.parse(wrapped)
        fn_node = tree.body[0]
        bound_names = set()

        def _collect_top_bindings(node):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                bound_names.add(node.name)
                return
            if isinstance(node, (ast.Lambda, ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
                return
            if isinstance(node, ast.Name) and isinstance(node.ctx, (ast.Store, ast.Del)):
                bound_names.add(node.id)
            elif isinstance(node, (ast.Import, ast.ImportFrom)):
                for alias in node.names:
                    if alias.name != "*":
                        bound_names.add(alias.asname or alias.name.split(".")[0])
            elif isinstance(node, ast.ExceptHandler) and node.name:
                bound_names.add(node.name)
            elif isinstance(node, ast.Global):
                bound_names.update(node.names)
            for child in ast.iter_child_nodes(node):
                _collect_top_bindings(child)

        for stmt in fn_node.body:
            _collect_top_bindings(stmt)
        if not bound_names:
            return wrapped
        global_decl = "    global " + ", ".join(sorted(bound_names)) + "\n"
        return "async def _run_foxswarm_workflow():\n" + global_decl + "".join(body_lines)

    @classmethod
    def _get_wrapped_workflow_source(cls, wf_path: str) -> str:
        mtime_ns = os.stat(wf_path).st_mtime_ns
        cached = cls._WRAPPED_WORKFLOW_CACHE.get(wf_path)
        if cached and cached[0] == mtime_ns:
            return cached[1]
        with open(wf_path, encoding="utf-8") as f:
            wrapped_src = cls._wrap_top_level_await_source(f.read())
        cls._WRAPPED_WORKFLOW_CACHE[wf_path] = (mtime_ns, wrapped_src)
        return wrapped_src

    @staticmethod
    def _load_temp_module(mod_name: str, source_text: str, initial_globals=None):
        with tempfile.TemporaryDirectory(prefix="foxswarm_mod_") as tmp_dir:
            mod_path = os.path.join(tmp_dir, f"{mod_name}.py")
            with open(mod_path, "w", encoding="utf-8") as f:
                f.write(source_text)
            spec = importlib.util.spec_from_file_location(mod_name, mod_path)
            if spec is None or spec.loader is None:
                raise ImportError(f"Unable to build module spec for {mod_path}")
            mod = importlib.util.module_from_spec(spec)
            if initial_globals:
                mod.__dict__.update(initial_globals)
            spec.loader.exec_module(mod)
            if initial_globals and "__file__" in initial_globals:
                mod.__file__ = initial_globals["__file__"]
            return mod

    def _run_workflow_harness(self, wf_args, stub_overrides=None):
        wf_path = os.path.join(SCRIPTS_DIR, "foxswarm_workflow.py")
        wrapped_src = self._get_wrapped_workflow_source(wf_path)
        ov = stub_overrides if isinstance(stub_overrides, dict) else {}
        calls, buf = [], io.StringIO()
        state_ctr = {"judge_round": 0}

        class _StubAgent:
            def __init__(self, prompt, schema, role):
                self.prompt, self.schema, self.role = prompt, schema, role
                self.turns = 0
                self.conversation_id = f"conv-{len(calls) + 1:04d}"
                if role == "Engineering & Proof Judge":
                    m = re.search(r"\[ARENA_TAG\s+run=([^\s\]]+)\s+agent=([^\]]+)\]", self.prompt or "")
                    rid, key = (m.group(1), m.group(2)) if m else ("", "stage_3_tech_judge")
                    calls.append({
                        "key": key,
                        "role": role,
                        "prompt": self.prompt,
                        "prompt_bytes": len((self.prompt or "").encode("utf-8")),
                        "brief_ready": os.path.isfile(os.path.join(wf_args["runs_dir"], rid, "brief.md")) if rid else False,
                        "props": sorted((self.schema or {}).get("properties", {}).keys()),
                        "schema": self.schema,
                    })

            def _reply(self):
                m = re.search(r"\[ARENA_TAG\s+run=([^\s\]]+)\s+agent=([^\]]+)\]", self.prompt or "")
                rid, key = (m.group(1), m.group(2)) if m else ("", "")
                brief_ready = os.path.isfile(os.path.join(wf_args["runs_dir"], rid, "brief.md")) if rid else False
                calls.append({
                    "key": key,
                    "role": self.role,
                    "prompt": self.prompt,
                    "prompt_bytes": len((self.prompt or "").encode("utf-8")),
                    "brief_ready": brief_ready,
                    "props": sorted((self.schema or {}).get("properties", {}).keys()),
                    "schema": self.schema,
                })
                if key.startswith("stage_1_director"):
                    return {
                        "goal_title": "Director Goal \u2014 Clean",
                        "goal_subtitle": "Scoped in Stage 1",
                        "sharpened_task": "Ship clean",
                        "expert_terms_and_analogies": ["T1"],
                        "look_dev_and_anti_slop": "Crisp",
                        "skills_playbook": "1. Verify.",
                        "selected_skills": [],
                        "selected_mcp_servers": [],
                        "must_haves": ["Pass"],
                        "verification_checks": ["Test"],
                        "execution_mode": ov.get("director_execution_mode", "compete"),
                        "shared_contracts": list(ov.get("director_shared_contracts") or []),
                        "angles": list(ov.get("director_angles") or [{"name": "A", "strategy": "S1"}, {"name": "B", "strategy": "S2"}]),
                    }
                if key.startswith("stage_1_grounding"):
                    return {"studio_id": "code_strategy", "grounding_verified": True, "verified_references": ["Ref 1"], "extracted_specs": ["Spec 1"], "banned_cliches": []}
                if key.startswith(("stage_2_compete", "stage_2_semi")):
                    sol = ov.get("solution", "Patch")
                    rep = {"angle_name": self.role, "summary": f"Completed {self.role} cleanly.", "key_decisions": ["D1 clean interface", "D2 zero truncation"], "solution": sol, "strengths": ["Clean"]}
                    if "files_touched" in ((self.schema or {}).get("properties") or {}):
                        rep.update({"files_touched": [], "rendered_artifacts": [], "ab_variants": [], "self_checks_run": ["ok"]})
                        on_rep = ov.get("on_reply")
                        if callable(on_rep):
                            on_rep(key, self.role, rep)
                        on_stage_rep = ov.get("on_stage_reply")
                        if callable(on_stage_rep):
                            on_stage_rep(key, self.role, rid, rep)
                    return rep
                if key.startswith(("stage_2_synth", "stage_3_pre_jury_fix")) or (key.startswith("stage_3_r") and "improve" in key):
                    deliv = ov.get("deliverable", "Final")
                    rep = {"summary": "Champion v1", "merged_from": ["A"], "deliverable": deliv, "files_touched": [], "rendered_artifacts": [], "ab_variants": [], "self_checks_run": ["ok"]}
                    on_rep = ov.get("on_reply")
                    if callable(on_rep):
                        on_rep(key, self.role, rep)
                    on_stage_rep = ov.get("on_stage_reply")
                    if callable(on_stage_rep):
                        on_stage_rep(key, self.role, rid, rep)
                    return rep
                scores_seq = ov.get("judge_scores")
                if scores_seq:
                    rm = re.search(r"stage_3_r(\d+)_judge", key)
                    r_idx = (int(rm.group(1)) - 1) if rm else state_ctr["judge_round"]
                    sc = scores_seq[min(r_idx, len(scores_seq) - 1)]
                else:
                    sc = 96
                is_pass = sc >= 90
                forced_blockers = list(ov.get("judge_blockers") or [])
                judge_rep = {
                    "judge": self.role,
                    "score": sc,
                    "score_engineering": sc,
                    "score_design": sc,
                    "score_polish": sc,
                    "concrete_proof_verified": True,
                    "world_benchmark_passed": is_pass,
                    "anti_patterns_triggered": [],
                    "minor_polish_issues": [] if is_pass else ["Refine spacing"],
                    "blocking_issues": forced_blockers if forced_blockers else ([] if is_pass else ["Resolve round 1 gap"]),
                    "strengths": ["Solid"],
                    "surgical_fix_instructions": "" if is_pass else "Apply targeted fix on line 10.",
                    "durable_lessons": [],
                    "verdict_summary": "Approved." if is_pass else "Needs one round of polish.",
                    "verdict": "APPROVE" if is_pass else "REVISE",
                }
                on_judge = ov.get("on_judge")
                if callable(on_judge):
                    on_judge(key, self.role, rid, judge_rep)
                return judge_rep

            def __await__(self):
                async def _go():
                    hang_always = set(ov.get("hang_always_roles") or ())
                    hang_once = set(ov.get("hang_once_roles") or ())
                    if self.role in hang_always:
                        await asyncio.sleep(30)
                    elif self.role in hang_once and "Recovery Mode:" not in (self.prompt or ""):
                        await asyncio.sleep(30)
                    on_await = ov.get("on_await")
                    if callable(on_await):
                        await on_await(self)
                    return self._reply()
                return _go().__await__()

            async def __call__(self, prompt, schema):
                self.prompt, self.schema = prompt, schema
                self.turns += 1
                if ov.get("hang_stateful_once") and not state_ctr.get("stateful_hung"):
                    state_ctr["stateful_hung"] = True
                    await asyncio.sleep(30)
                return self._reply()

        with tempfile.TemporaryDirectory(prefix="foxswarm_harness_mem_") as _auto_mem_dir:
            merged = {"foxswarm_core_path": os.path.join(SCRIPTS_DIR, "foxswarm_core.py"), **wf_args}
            if "memory_dir" not in wf_args:
                merged["memory_dir"] = _auto_mem_dir
            ns = {
                "__file__": wf_path,
                "args": merged,
                "agent": lambda prompt, schema=None, role="Agent", **_kw: _StubAgent(prompt, schema, role),
                "parallel": lambda items, fn: asyncio.gather(*(fn(x) for x in items)),
                "phase": lambda _l: None,
                "log": lambda _m: None,
                "trajectory": lambda **_kw: asyncio.sleep(0, result=[]),
                "print": lambda *a, **_kw: buf.write(" ".join(str(x) for x in a) + "\n"),
            }
            if callable(ov.get("tokens_used")):
                ns["tokens_used"] = ov["tokens_used"]
            wf_mod = self._load_temp_module("_foxswarm_workflow_harness", wrapped_src, initial_globals=ns)
            asyncio.run(wf_mod._run_foxswarm_workflow())
        res = json.loads(buf.getvalue().strip())
        rdir = os.path.join(wf_args["runs_dir"], res["run_id"])
        with open(os.path.join(rdir, "live_events.jsonl"), encoding="utf-8") as f:
            events = [json.loads(ln) for ln in f if ln.strip()]
        with open(os.path.join(rdir, "arena_state.json"), encoding="utf-8") as f:
            state = json.load(f)
        with open(os.path.join(wf_args["runs_dir"], "latest_run.json"), encoding="utf-8") as f:
            latest = json.load(f)
        with open(os.path.join(rdir, "brief.md"), encoding="utf-8") as f:
            brief_txt = f.read()
        poller = getattr(wf_mod, "transcript_poller", None)
        return {
            "result": res, "calls": calls, "events": events, "state": state, "latest": latest,
            "brief_txt": brief_txt, "run_dir": rdir,
            "poller_closed": bool(getattr(poller, "_closed", False)),
            "poller_task": getattr(poller, "_task", None),
            "poller_batch_scans": int(getattr(poller, "batch_scan_count", 0) or 0),
            "poller_max_batch": int(getattr(poller, "max_batch_size", 0) or 0),
            "poller_ticks": int(getattr(poller, "tick_count", 0) or 0),
        }

    def test_78_token_usage_reading_and_phase_totals(self):
        raw = {"input_tokens": 300, "output_tokens": 100, "cache_read_tokens": 5000, "total_tokens": 5400}
        usage = {"input_tokens": 300, "output_tokens": 100, "cache_read_tokens": 5000}
        self.assertEqual(arena_core.read_token_usage(lambda _a: raw, object()), usage)

        def _boom(_a):
            raise RuntimeError("no usage")

        for fn, target in ((None, object()), (lambda _a: raw, None), (_boom, object()), (lambda _a: None, object()), (lambda _a: {"input_tokens": 0}, object()), (lambda _a: {"input_tokens": "x"}, object())):
            self.assertEqual(arena_core.read_token_usage(fn, target), {})
        before = {"input_tokens": 200, "output_tokens": 40, "cache_read_tokens": 1000}
        self.assertEqual(
            arena_core.read_token_usage(lambda _a: raw, object(), baseline=before),
            {"input_tokens": 100, "output_tokens": 60, "cache_read_tokens": 4000},
        )

        expected_groups = {
            "stage_1_director": "Prep", "stage_1_grounding": "Prep", "stage_2_compete": "Builders",
            "stage_2_semi": "Groups", "stage_2_synth": "Integrator", "stage_2_visual_ab": "Integrator",
            "stage_3_pre_jury_fix": "Integrator", "stage_3_r1_judge": "Jury", "stage_3_r2_improve": "Improver", "": "Other",
        }
        self.assertEqual({k: arena_core.token_phase_group(k) for k in expected_groups}, expected_groups)
        self.assertEqual([arena_core.format_token_count(n) for n in (0, 950, 48_200, 999_600, 1_240_000)], ["0", "950", "48k", "1.0M", "1.2M"])

        def _call(tracker, phase, fresh=None, ok=True):
            tokens = {"input_tokens": fresh - 1000, "output_tokens": 1000, "cache_read_tokens": fresh * 10} if fresh else None
            tracker.record(phase, "R", "inherit", 1, ok, tokens=tokens)

        empty = arena_core.TelemetryTracker()
        _call(empty, "stage_2_compete")
        self.assertEqual(empty.token_usage(), {})
        self.assertEqual(empty.summary()["token_usage"], {})

        first = arena_core.TelemetryTracker()
        _call(first, "stage_2_compete", 60_000)
        _call(first, "stage_3_r1_judge", 30_000)
        _call(first, "stage_3_r1_judge", ok=False)
        got = first.token_usage()
        self.assertEqual((got["measured_calls"], got["unmeasured_calls"], got["fresh_tokens"], got["cache_read_tokens"]), (2, 1, 90_000, 900_000))
        self.assertEqual({k: v["share_pct"] for k, v in got["by_phase"].items()}, {"Builders": 67, "Jury": 33})
        self.assertEqual(got["line"], "Tokens: 90k fresh, 900k cached. Builders 67% (60k), Jury 33% (30k). Not measured: 1 failed or interrupted call.")
        self.assertFalse(arena_core.detect_long_dashes(got["line"])["found"])

        # A resumed run adds its own calls to the totals saved at the pause (JSON round trip like arena_state.json)
        resumed = arena_core.TelemetryTracker()
        resumed.seed_token_usage(json.loads(json.dumps(got)))
        self.assertEqual(resumed.token_usage()["fresh_tokens"], 90_000)
        _call(resumed, "stage_3_r2_improve", 10_000)
        total = resumed.token_usage()
        self.assertEqual((total["measured_calls"], total["unmeasured_calls"], total["fresh_tokens"]), (3, 1, 100_000))
        self.assertEqual({k: v["share_pct"] for k, v in total["by_phase"].items()}, {"Builders": 60, "Jury": 30, "Improver": 10})

    def test_79_token_usage_wired_through_workflow(self):
        tmp_runs = tempfile.mkdtemp(prefix="foxswarm_tokens_")
        try:
            args = {
                "task": "Upgrade foxswarm_core.py and foxswarm_workflow.py",
                **self._sharpened_fast_fields(),
                "tracks": [
                    {"name": "Core", "strategy": "Upgrade foxswarm_core.py with bounded helpers", "owned_scope": "foxswarm_core.py"},
                    {"name": "Flow", "strategy": "Upgrade foxswarm_workflow.py stage wiring", "owned_scope": "foxswarm_workflow.py"},
                ],
                "runs_dir": tmp_runs, "enable_grounding": False, "apply_to_workspace": False, "save_memory": False,
                "judges_count": 2, "max_rounds": 2,
            }
            def _tokens_used(handle):
                # The kept Engineering judge reports a running total across its turns
                turns = handle.turns if handle.role == "Engineering & Proof Judge" else 1
                return {"input_tokens": 1000 * turns, "output_tokens": 100 * turns, "cache_read_tokens": 7000 * turns}

            out = self._run_workflow_harness(dict(args), {"tokens_used": _tokens_used, "judge_scores": [80, 96]})
            usage = out["result"]["telemetry"]["token_usage"]
            finished = [e["data"] for e in out["events"] if e["type"] == "agent_finished"]
            self.assertTrue(finished and all(d["tokens"]["input_tokens"] == 1000 for d in finished), finished)
            self.assertEqual(usage["measured_calls"], len(finished))
            self.assertEqual(usage["fresh_tokens"], 1100 * len(finished))
            self.assertEqual(usage["by_phase"]["Builders"]["calls"], 2)
            self.assertIn("Jury", usage["by_phase"])
            self.assertIn("Improver", usage["by_phase"])
            self.assertEqual(out["result"]["token_usage_line"], usage["line"])
            self.assertEqual(out["state"]["telemetry"]["token_usage"], usage)

            # Harness builds without tokens_used keep the previous output shape
            plain = self._run_workflow_harness(dict(args))
            self.assertEqual(plain["result"]["telemetry"]["token_usage"], {})
            self.assertNotIn("token_usage_line", plain["result"])
            self.assertTrue(all("tokens" not in e["data"] for e in plain["events"] if e["type"] == "agent_finished"))
        finally:
            shutil.rmtree(tmp_runs, ignore_errors=True)

        with open(os.path.join(ARENA_ROOT, "SKILL.md"), encoding="utf-8") as f:
            skill_txt = f.read()
        self.assertIn("token_usage_line", skill_txt)
        self.assertIn("Deeper, Not Bigger", skill_txt)

    def test_30_fast_start_and_legacy_stage1_workflow_execution(self):
        tmp_runs = tempfile.mkdtemp(prefix="foxswarm_wf_e2e_")
        try:
            base = {"task": "Upgrade FoxSwarm", "studios": "code_strategy", "apply_to_workspace": False, "git_safety": False, "save_memory": False, "use_trajectory": False, "judges_count": 1, "runs_dir": tmp_runs}
            sf = self._sharpened_fast_fields()
            tracks_3 = [{"name": n, "strategy": s, "owned_scope": o, "deliverable_contract": c} for n, s, o, c in (("Core", "Helpers", "foxswarm_core.py", "Export helpers."), ("Workflow", "Bypass Stage 1", "foxswarm_workflow.py", "Bypass when sharpened."), ("Tests", "Verify paths", "test_foxswarm.py", "Cover paths."))]

            # A. Fast-Start 3 tracks + goal_title/subtitle + skip_grounding='auto'
            ra = self._run_workflow_harness({**base, **sf, "goal_title": "Ship Fast-Start \u2014 Engine", "goal_subtitle": "Instant goal \u2013 zero wait", "tracks": tracks_3, "shared_contracts": ["Contract: goal_updated"], "skip_grounding": "auto"})
            keys_a = [c["key"] for c in ra["calls"]]
            self.assertFalse(any(k.startswith("stage_1_") for k in keys_a))
            s2_calls_a = [c for c in ra["calls"] if c["key"].startswith("stage_2_compete")]
            self.assertEqual(len(s2_calls_a), 3)
            self.assertTrue(all(c["brief_ready"] for c in s2_calls_a), "brief.md must exist before Stage 2 workers launch")
            start_a = next(e["data"] for e in ra["events"] if e["type"] == "run_started")
            plan_a = next(e["data"] for e in ra["events"] if e["type"] == "plan_ready")
            self.assertEqual((start_a["goal_title"], start_a["goal_subtitle"], start_a["fast_start"], start_a["competitors_requested"]), ("Ship Fast-Start - Engine", "Instant goal - zero wait", True, 3))
            self.assertEqual((ra["latest"]["goal_title"], ra["latest"]["goal_subtitle"]), ("Ship Fast-Start - Engine", "Instant goal - zero wait"))
            self.assertNotIn("goal_updated", [e["type"] for e in ra["events"]])
            self.assertEqual(len(plan_a["angles"]), 3)
            self.assertEqual([e["data"]["stage_id"] for e in ra["events"] if e["type"] == "phase_started"][0], "stage_2_compete")
            self.assertIn("Contract: goal_updated", ra["brief_txt"])

            # B. Fast-Start 12 tracks + agents=2 never truncates & preserves Group Synthesis (>10 agents)
            rb = self._run_workflow_harness({**base, **sf, "agents": 2, "tracks": [{"name": f"T{i}", "strategy": f"Build {i}", "owned_scope": f"m{i}.py", "deliverable_contract": f"Ship m{i}."} for i in range(12)]})
            keys_b = [c["key"] for c in rb["calls"]]
            self.assertFalse(any(k.startswith("stage_1_") for k in keys_b))
            self.assertEqual(sum(1 for k in keys_b if k.startswith("stage_2_compete")), 12)
            self.assertTrue(any(k.startswith("stage_2_semi") for k in keys_b))
            self.assertEqual(rb["result"]["competitors_requested"], 12)

            # C. Fast-Start skip_grounding=False bypasses Director but runs Grounding
            rc = self._run_workflow_harness({**base, **sf, "tracks": tracks_3[:2], "skip_grounding": False})
            keys_c = [c["key"] for c in rc["calls"]]
            self.assertFalse(any(k.startswith("stage_1_director") for k in keys_c))
            self.assertTrue(any(k.startswith("stage_1_grounding") for k in keys_c))
            self.assertIn("Ref 1", rc["state"]["grounding_dossier"]["verified_references"])

            # D. Legacy Stage 1 (omitted tracks & goal args) invokes Director and emits goal_updated
            rd = self._run_workflow_harness({**base, "enable_grounding": False})
            dir_d = [c for c in rd["calls"] if c["key"].startswith("stage_1_director")]
            self.assertEqual(len(dir_d), 1)
            self.assertTrue({"goal_title", "goal_subtitle"}.issubset(set(dir_d[0]["props"])))
            start_d = next(e["data"] for e in rd["events"] if e["type"] == "run_started")
            self.assertNotIn("goal_title", start_d)
            goal_evs = [e["data"] for e in rd["events"] if e["type"] == "goal_updated"]
            self.assertEqual(goal_evs, [{"goal_title": "Director Goal - Clean", "goal_subtitle": "Scoped in Stage 1"}])
            self.assertEqual(rd["state"]["director_pack"]["goal_title"], "Director Goal - Clean")

            # E. 0 valid tracks falls back to Legacy Stage 1; 1 unsharpened track triggers sharpen fallback
            re_run = self._run_workflow_harness({**base, "enable_grounding": False, "tracks": [{"name": "Bad", "strategy": ""}, {"name": "", "strategy": "Missing"}]})
            self.assertTrue(any(c["key"].startswith("stage_1_director") for c in re_run["calls"]))
            self.assertFalse(re_run["result"]["fast_start"])
            re_one = self._run_workflow_harness({**base, "enable_grounding": False, "tracks": [{"name": "Solo", "strategy": "Valid"}, {"name": "Bad", "strategy": ""}]})
            self.assertTrue(any(c["key"].startswith("stage_1_director") for c in re_one["calls"]))
            self.assertTrue(re_one["result"]["fast_start"])
            self.assertTrue(re_one["result"]["fast_start_sharpen_fallback"])

            with open(os.path.join(ARENA_ROOT, "SKILL.md"), encoding="utf-8") as f:
                skill_txt = f.read()
            for tok in ("goal_title", "goal_subtitle", "tracks", "skip_grounding", "Contractor Memo", "brief.md"):
                self.assertIn(tok, skill_txt)
            self.assertNotIn("Swarm-Grade Markdown Briefs", skill_txt)
        finally:
            shutil.rmtree(tmp_runs, ignore_errors=True)

    def test_31_track_files_clean_truncation_and_keyframes_filter(self):
        # 1. truncate_clean_boundary: sentence >= 60%, word fallback < 60%, newline, decimals/filenames
        sent_text = "First complete sentence here. Second sentence adds extra details that exceed limit."
        self.assertEqual(arena_core.truncate_clean_boundary(sent_text, 42), "First complete sentence here.")
        word_text = "Short. This second clause keeps growing steadily with multiple ordinary words inside it."
        w_cut = arena_core.truncate_clean_boundary(word_text, 45)
        self.assertLessEqual(len(w_cut), 45)
        self.assertTrue(w_cut.endswith("..."))
        self.assertFalse(w_cut.endswith("wor..."))
        self.assertIn("multiple", word_text)
        nl_text = "Line one has enough characters here\nLine two pushes past the requested bound."
        self.assertEqual(arena_core.truncate_clean_boundary(nl_text, 48), "Line one has enough characters here...")
        tech_text = "Inspect file foxswarm_core.py version 2.4.1 e.g. helper modules before release tomorrow."
        t_cut = arena_core.truncate_clean_boundary(tech_text, 62)
        self.assertIn("foxswarm_core.py", t_cut)
        self.assertIn("2.4.1", t_cut)
        self.assertLessEqual(len(t_cut), 62)
        self.assertEqual(arena_core.truncate_clean_boundary(None, 20), "")
        self.assertEqual(arena_core.truncate_clean_boundary("abc", 0), "")

        # summarize_trajectory_steps keeps clean whole recent lines without slicing mid-word
        traj_steps = [
            {"type": "USER_INPUT", "text": "Alpha " + ("word " * 90)},
            {"type": "PLANNER_RESPONSE", "text": "Beta " + ("token " * 55)},
            {"type": "GENERIC", "status": "ERROR", "tool": "run_command", "output": "Gamma " + ("detail " * 50)},
        ]
        traj_sum = arena_core.summarize_trajectory_steps(traj_steps, max_chars=460)
        self.assertLessEqual(len(traj_sum), 460)
        self.assertTrue(traj_sum.startswith("["))

        # 2. Lossless UTF-8 no-BOM track persistence, single-# code comment preservation, traversal guard
        tmp_runs = tempfile.mkdtemp(prefix="foxswarm_tracks_")
        try:
            huge_body = (
                "## Module Overview \u2014 **Bold**\n---\n"
                "```python\n# keep single-hash comment\nx = 2 ** 8\n```\n"
                "--- a/app.py\n+++ b/app.py\n"
                + ("Line payload sentence for verification.\n" * 600)
                + "TAIL_MARKER_UNTRUNCATED_999"
            )
            cands = [
                {
                    "angle_name": "## Track **Alpha** \u2014 Core",
                    "summary": "## Built **clean** writer \u2014 zero loss.",
                    "key_decisions": ["**Atomic** UTF-8 no-BOM writes", "Preserves # comments"],
                    "strengths": ["Fast \u2014 portable"],
                    "solution": huge_body,
                }
            ]
            entries = arena_core.write_all_track_files("run_t31", cands, prefix="track", runs_dir=tmp_runs)
            self.assertEqual(len(entries), 1)
            t_path = entries[0]["file_path"]
            self.assertTrue(t_path.endswith(os.path.join("tracks", "track_1.md")))
            with open(t_path, "rb") as f:
                raw_b = f.read()
            self.assertFalse(raw_b.startswith(b"\xef\xbb\xbf"), "track_1.md must have no BOM")
            txt = raw_b.decode("utf-8")
            self.assertIn("TAIL_MARKER_UNTRUNCATED_999", txt)
            self.assertIn("# keep single-hash comment", txt)
            self.assertIn("--- a/app.py", txt)
            self.assertNotIn("## Module Overview", txt)
            self.assertFalse(arena_core.detect_long_dashes(txt)["found"])

            # Group pass naming: group_p1_g1.md
            g_entries = arena_core.write_all_track_files("run_t31", cands, prefix="group_p1_g", runs_dir=tmp_runs)
            self.assertTrue(g_entries[0]["file_path"].endswith(os.path.join("tracks", "group_p1_g1.md")))

            # Traversal slug stays safely inside tracks/
            safe_path = arena_core.write_track_output_file("run_t31", "../../escape_attempt", cands[0], runs_dir=tmp_runs)
            tracks_root = os.path.realpath(os.path.join(tmp_runs, "run_t31", "tracks"))
            self.assertEqual(os.path.commonpath([tracks_root, os.path.realpath(safe_path)]), tracks_root)

            # Prompt index: 3 to 5 lines, zero raw #/** /--- / compacted markers
            idx_txt = arena_core.format_track_index_for_prompt(entries, heading_prefix="Module Patch")
            idx_lines = [ln for ln in idx_txt.strip().splitlines() if ln.strip()]
            self.assertGreaterEqual(len(idx_lines), 3)
            self.assertLessEqual(len(idx_lines), 5)
            self.assertIn(f"Full output (read via read_file): {t_path}", idx_txt)
            self.assertNotIn("chars compacted", idx_txt)
            self.assertNotIn("##", idx_txt)
            self.assertNotIn("**", idx_txt)
            self.assertNotIn("---", idx_txt)
            self.assertFalse(arena_core.detect_long_dashes(idx_txt)["found"])

            # 3. Champion file overflow (> 1600 chars) + format_champion_markdown
            short_champ = {"summary": "Short", "deliverable": "Fits inline cleanly."}
            self.assertIsNone(arena_core.write_champion_deliverable_file("run_t31", short_champ, label="champion_r1", runs_dir=tmp_runs))
            long_deliv = ("Verified deliverable sentence for auditing.\n" * 60) + "CHAMP_TAIL_SENTINEL_777"
            long_champ = {"summary": "Full champion", "merged_from": ["T1"], "files_touched": ["a.py"], "deliverable": long_deliv}
            c_path = arena_core.write_champion_deliverable_file("run_t31", long_champ, label="champion_r1", runs_dir=tmp_runs)
            self.assertIsNotNone(c_path)
            self.assertTrue(c_path.endswith(os.path.join("tracks", "champion_r1.md")))
            with open(c_path, "rb") as f:
                c_raw = f.read()
            self.assertFalse(c_raw.startswith(b"\xef\xbb\xbf"))
            self.assertIn("CHAMP_TAIL_SENTINEL_777", c_raw.decode("utf-8"))
            c_md = arena_core.format_champion_markdown(long_champ, max_deliverable_chars=1600, deliverable_file_path=c_path)
            self.assertIn(f"Full deliverable (read via read_file): {c_path}", c_md)
            self.assertNotIn("chars compacted", c_md)
            self.assertLess(len(c_md.encode("utf-8")), 2400)
        finally:
            shutil.rmtree(tmp_runs, ignore_errors=True)

        # 4. Keyframes-first contradiction filter on video_motion studio rules
        vid_blend = arena_core.detect_and_blend_studios(
            "Create a 60fps product launch video", ARENA_ROOT, self.profiles, explicit_studios="video_motion"
        )
        full_rules = arena_core.format_studio_rules_brief(vid_blend, keyframes_first=False)
        kf_rules = arena_core.format_studio_rules_brief(vid_blend, keyframes_first=True)
        full_gates = "\n".join(full_rules["hard_quality_gates"])
        kf_gates = "\n".join(kf_rules["hard_quality_gates"])
        self.assertIn("vm_probe_spec", full_gates)
        self.assertIn("vm_audio_loudness_and_sync", full_gates)
        self.assertNotIn("vm_probe_spec", kf_gates)
        self.assertNotIn("vm_audio_loudness_and_sync", kf_gates)
        self.assertNotIn("ffmpeg/ffprobe on final mp4", kf_gates.lower())
        self.assertIn("vm_visual_contact_sheet_and_anti_freeze", kf_gates)
        kf_anti = "\n".join(kf_rules["anti_patterns_instant_reject"])
        self.assertNotIn("probe/loudness JSON metrics", kf_anti)
        self.assertIn("ffmpeg look + read_file", kf_anti)

    def test_32_lean_downstream_prompts_e2e_and_skill_auto_mode(self):
        tmp_runs = tempfile.mkdtemp(prefix="foxswarm_lean_e2e_")
        try:
            long_sol = ("Specialist technical detail with exact file path and tests.\n" * 160) + "UNIQUE_TRACK_TAIL_888"
            long_deliv = ("Complete verified implementation notes and diff summary.\n" * 60) + "UNIQUE_CHAMP_TAIL_999"
            sf = self._sharpened_fast_fields()
            tracks_12 = [{"name": f"Module {i}", "strategy": f"Implement module {i}", "owned_scope": f"mod_{i}.py", "deliverable_contract": f"Ship mod_{i}."} for i in range(1, 13)]

            # A. 12 tracks -> Group Synthesis + Lead Synth + Dual Judges + Surgical Improver (Round 1 -> Round 2)
            r_multi = self._run_workflow_harness(
                {
                    **sf,
                    "task": "Refactor FoxSwarm downstream orchestration across 12 modules",
                    "goal_title": "Slim Downstream Prompts",
                    "goal_subtitle": "Lossless disk tracks and 3-5 KB prompts",
                    "studios": "code_strategy",
                    "apply_to_workspace": False,
                    "git_safety": False,
                    "save_memory": False,
                    "use_trajectory": False,
                    "judges_count": 2,
                    "max_rounds": 2,
                    "runs_dir": tmp_runs,
                    "tracks": tracks_12,
                    "shared_contracts": [f"Contract {i}: enforce clean interface boundary #{i}." for i in range(1, 5)],
                },
                stub_overrides={"solution": long_sol, "deliverable": long_deliv, "judge_scores": [82, 96]},
            )
            tracks_dir = os.path.join(r_multi["run_dir"], "tracks")
            for idx in range(1, 13):
                tp = os.path.join(tracks_dir, f"track_{idx}.md")
                self.assertTrue(os.path.isfile(tp), f"Missing track file {tp}")
                with open(tp, encoding="utf-8") as f:
                    self.assertIn("UNIQUE_TRACK_TAIL_888", f.read())
            gp1 = os.path.join(tracks_dir, "group_p1_g1.md")
            self.assertTrue(os.path.isfile(gp1), f"Missing group file {gp1}")
            with open(gp1, encoding="utf-8") as f:
                self.assertIn("UNIQUE_TRACK_TAIL_888", f.read())
            cr1 = os.path.join(tracks_dir, "champion_r1.md")
            cbr1 = os.path.join(tracks_dir, "champion_best_r1.md")
            self.assertTrue(os.path.isfile(cr1))
            self.assertTrue(os.path.isfile(cbr1))
            with open(cr1, encoding="utf-8") as f:
                self.assertIn("UNIQUE_CHAMP_TAIL_999", f.read())

            downstream_prefixes = ("stage_2_semi", "stage_2_synth", "stage_3_tech_judge", "stage_3_r1_judge", "stage_3_r1_improve")
            ds_calls = [c for c in r_multi["calls"] if c["key"].startswith(downstream_prefixes)]
            self.assertTrue(any(c["key"].startswith("stage_2_semi") for c in ds_calls))
            self.assertTrue(any(c["key"].startswith("stage_2_synth") for c in ds_calls))
            self.assertTrue(any(c["key"] == "stage_3_tech_judge" for c in ds_calls))
            self.assertTrue(any(c["key"].startswith("stage_3_r1_judge") for c in ds_calls))
            self.assertTrue(any(c["key"].startswith("stage_3_r1_improve") for c in ds_calls))
            for c in ds_calls:
                self.assertLessEqual(c["prompt_bytes"], 8192, f"{c['key']} ({c['role']}) exceeded 8 KB: {c['prompt_bytes']} B")
                self.assertIn("brief.md", c["prompt"], f"{c['key']} missing brief.md pointer")
                self.assertNotIn("chars compacted", c["prompt"], f"{c['key']} had compacted truncation marker")
                self.assertNotIn("## ", c["prompt"])
                self.assertNotIn("### ", c["prompt"])
                self.assertIsNone(re.search(r"\*\*[A-Za-z0-9][^*\n]+\*\*", c["prompt"]))
                self.assertFalse(arena_core.detect_long_dashes(c["prompt"])["found"])

            semi_c = next(c for c in ds_calls if c["key"].startswith("stage_2_semi"))
            synth_c = next(c for c in ds_calls if c["key"].startswith("stage_2_synth"))
            bench_c = next(c for c in ds_calls if c["key"].startswith("stage_3_r1_judge") and "Benchmark" in c["role"])
            imp_c = next(c for c in ds_calls if c["key"].startswith("stage_3_r1_improve"))
            self.assertIn("Full output (read via read_file):", semi_c["prompt"])
            self.assertIn("group_p1_g1.md", synth_c["prompt"])
            self.assertIn("Full deliverable (read via read_file):", bench_c["prompt"])
            self.assertIn("champion_r1.md", bench_c["prompt"])
            self.assertIn("champion_best_r1.md", imp_c["prompt"])

            # B. Video motion studio: keyframes-first suppresses final-MP4 FFmpeg/loudness gates
            rv = self._run_workflow_harness(
                {
                    "task": "Create 60fps product launch video",
                    "studios": "video_motion",
                    "apply_to_workspace": False,
                    "git_safety": False,
                    "save_memory": False,
                    "use_trajectory": False,
                    "judges_count": 1,
                    "runs_dir": tmp_runs,
                    **sf,
                    "tracks": [{"name": "Hook", "strategy": "Hero opening", "owned_scope": "scenes/hook.tsx", "deliverable_contract": "Build hero."}, {"name": "Motion", "strategy": "Spring choreography", "owned_scope": "scenes/motion.tsx", "deliverable_contract": "Build motion."}],
                },
                stub_overrides={"deliverable": long_deliv},
            )
            vsynth = next(c for c in rv["calls"] if c["key"].startswith("stage_2_synth"))
            vjudge = next(c for c in rv["calls"] if c["key"].startswith("stage_3_r1_judge"))
            self.assertLessEqual(vsynth["prompt_bytes"], 8192)
            self.assertLessEqual(vjudge["prompt_bytes"], 8192)
            self.assertIn("VIDEO KEYFRAMES-FIRST RULE", vsynth["prompt"])
            for txt in (vsynth["prompt"], rv["brief_txt"]):
                self.assertNotIn("vm_probe_spec", txt)
                self.assertNotIn("vm_audio_loudness_and_sync", txt)
                self.assertNotIn("ffmpeg/ffprobe on final mp4", txt.lower())
            self.assertIn("vm_visual_contact_sheet_and_anti_freeze", rv["brief_txt"])

            # C. SKILL.md execution_mode='auto' + disk tracks handoff contract
            with open(os.path.join(ARENA_ROOT, "SKILL.md"), encoding="utf-8") as f:
                skill_txt = f.read()
            self.assertLess(len(skill_txt.splitlines()), 95)
            self.assertRegex(skill_txt, r'execution_mode.*auto')
            self.assertRegex(skill_txt.lower(), r'never force ["\']?compete["\']?')
            self.assertIn("tracks/track_X.md", skill_txt)
        finally:
            shutil.rmtree(tmp_runs, ignore_errors=True)

    def test_33_skill_md_swarm_session_continuity_and_goal_contract(self):
        skill_md_path = os.path.join(ARENA_ROOT, "SKILL.md")
        with open(skill_md_path, "rb") as f:
            raw_bytes = f.read()
        self.assertFalse(raw_bytes.startswith(b"\xef\xbb\xbf"), "SKILL.md must be UTF-8 without BOM")
        raw = raw_bytes.decode("utf-8")
        lines = raw.splitlines()
        self.assertLess(len(lines), 95, f"SKILL.md must stay strictly under 95 lines (found {len(lines)})")
        self.assertFalse(arena_core.detect_long_dashes(raw)["found"], "Forbidden em-dash or en-dash in SKILL.md")
        self.assertIsNone(
            re.search(r"[\u00e0\u00e2\u00e4\u00e7\u00e8\u00e9\u00ea\u00eb\u00ee\u00ef\u00f4\u00f6\u00f9\u00fb\u00fc\u00c0\u00c7\u00c8\u00c9\u00ca\u00d9]", raw),
            "SKILL.md must remain 100% English",
        )
        concrete_user_path_re = re.compile(
            r"(?:[A-Za-z]:\\Users\\[A-Za-z0-9._-]+|/Users/[A-Za-z0-9._-]+|/home/[A-Za-z0-9._-]+)"
        )
        self.assertIsNone(concrete_user_path_re.search(raw), "Hardcoded personal user path found in SKILL.md")

        parts = raw.split("---", 2)
        self.assertEqual(len(parts), 3, "SKILL.md must have valid YAML frontmatter")
        meta = yaml.safe_load(parts[1])
        self.assertEqual(meta["name"], "foxswarm")
        desc = str(meta.get("description") or "")
        self.assertTrue(1 <= len(desc) <= 512, f"Unexpected SKILL.md description length: {len(desc)}")
        desc_low = desc.lower()
        self.assertIn("/foxswarm", desc_low)
        self.assertRegex(desc_low, r"follow[- ]up")
        self.assertRegex(desc_low, r"never\b.{0,40}\bauto[- ]launch\b.{0,40}\bbrand[- ]new")

        # Sidecar URI must match canonical FoxSwarm namespace and folder
        expected_uri = self._resolve_expected_sidecar_uri()
        self.assertEqual(expected_uri, "sidecar://foxswarm/foxswarm/")
        expected_pill = f"[Open FoxSwarm]({expected_uri})"
        self.assertGreaterEqual(raw.count(expected_pill), 2)

        # Dedicated Session Continuity section placed ahead of Core Architecture & Standard Launch
        body = parts[2]
        body_low = body.lower()
        cont_idx = body.find("## Session Continuity")
        arch_idx = body.find("## Core Architecture")
        launch_idx = body.find("## Standard Launch")
        self.assertGreater(cont_idx, 0, "Missing '## Session Continuity' section in SKILL.md")
        self.assertLess(cont_idx, arch_idx, "Session Continuity section must precede Core Architecture")
        self.assertLess(arch_idx, launch_idx, "Core Architecture must precede Standard Launch")

        # 1. Opt-in guard on brand-new conversations (scoped inside Session Continuity section)
        cont_low = body[cont_idx:arch_idx].lower()
        self.assertRegex(
            cont_low,
            r"never\b.{0,40}\bauto[- ]launch\b.{0,60}\bbrand[- ]new conversation\b.{0,50}/foxswarm",
        )
        # 2. Automatic same-conversation follow-up continuity without repeating /foxswarm
        self.assertRegex(cont_low, r"once\b.{0,30}/foxswarm\b.{0,60}\bconversation\b")
        self.assertRegex(cont_low, r"follow[- ]up\b.{0,60}\bbuild\b.{0,30}\bui\b.{0,30}\bfeature\b.{0,30}\bbug[- ]fix")
        self.assertRegex(cont_low, r"same conversation\b.{0,60}\b(?:without repeating|omits?)\b.{0,20}/foxswarm")
        self.assertRegex(cont_low, r"skip\s+`?run_workflow`?\s+only\s+for\s+pure\s+verbal\s+q&a")
        # 3. Mandatory t=0s reformulated goal_title (4-8 words) + goal_subtitle (<= 14 words)
        self.assertRegex(cont_low, r"4[- ]8\s+word\b.{0,40}`?goal_title`?")
        self.assertRegex(cont_low, r"`?<=\s*14`?\s+word\b.{0,40}`?goal_subtitle`?")
        self.assertRegex(cont_low, r"at\s+`?t=0s`?")
        self.assertRegex(cont_low, r"never\b.{0,30}\becho\b.{0,30}\braw\b")
        # 4. Existing contracts preserved across Core Architecture & Standard Launch
        launch_low = body[launch_idx:].lower()
        self.assertIn("goal_title", launch_low)
        self.assertIn("goal_subtitle", launch_low)
        self.assertRegex(raw, r'execution_mode.*auto')
        self.assertRegex(body_low, r'never force ["\']?compete["\']?')
        self.assertIn("tracks/track_X.md", raw)
        self.assertIn("skip_grounding", raw)
        self.assertIn("brief.md", raw)


    def _sharpened_fast_fields(self):
        return {
            "sharpened_task": "Upgrade foxswarm_core.py and foxswarm_workflow.py: uncap wall time and rounds, inline Turn 1 checklists with optional brief.md, and enable atomic-backed disjoint non-Git disk writes.",
            "must_haves": ["MUST_HAVE_ALPHA_SENTINEL: inline Turn 1 checklist", "MUST_HAVE_BETA_SENTINEL: zero regressions"],
            "verification_checks": ["VERIFY_CMD_SENTINEL: python -B -m unittest exits 0", "VERIFY_DASH_SENTINEL: 0 long dashes"],
            "look_dev": "LOOK_DEV_MONOCHROME_SENTINEL: crisp Apple HIG craft",
            "shared_contracts": ["CONTRACT_API_SENTINEL: exact JSON schemas"],
        }

    def test_34_disjoint_scopes_backup_restore_and_sharpen_gate(self):
        tmp = tempfile.mkdtemp(prefix="foxswarm_disjoint_")
        try:
            os.makedirs(os.path.join(tmp, "ui"), exist_ok=True)
            files = ((os.path.join(tmp, "a.py"), "A = 1\n"), (os.path.join(tmp, "ui", "app.js"), "export const x = 1;\n"), (os.path.join(tmp, "ui", "styles.css"), "body{margin:0}\n"))
            for p, txt in files:
                with open(p, "w", encoding="utf-8") as f:
                    f.write(txt)
            ok = arena_core.are_track_scopes_disjoint([{"name": "Core", "owned_scope": "a.py"}, {"name": "UI", "owned_scope": "ui/app.js, ui/styles.css"}], cwd=tmp)
            self.assertTrue(ok["disjoint"] and isinstance(ok["reason"], str) and len(ok["resolved_paths"]) >= 3)
            for bad in (
                [{"name": "T1", "owned_scope": "a.py, ui/app.js"}, {"name": "T2", "owned_scope": "ui/app.js"}],
                [{"name": "P", "owned_scope": "ui/"}, {"name": "C", "owned_scope": "ui/app.js"}],
                [{"name": "C", "owned_scope": "ui/app.js"}, {"name": "P", "owned_scope": "ui"}],
                [], [{"name": "A", "owned_scope": "a.py"}, {"name": "B", "owned_scope": ""}],
            ):
                r = arena_core.are_track_scopes_disjoint(bad, cwd=tmp)
                self.assertFalse(r["disjoint"])
                self.assertTrue(r["reason"])
            recs = arena_core.snapshot_owned_scopes_backup(tmp, ["a.py", "ui", "missing_new.py"], os.path.join(tmp, "_bak"))
            self.assertGreaterEqual(len(recs), 3)
            for p, _ in files:
                with open(p, "w", encoding="utf-8") as f:
                    f.write("CORRUPTED")
            self.assertTrue(arena_core.restore_workspace_files(recs))
            for p, exp in files:
                with open(p, encoding="utf-8") as f:
                    self.assertEqual(f.read(), exp)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

        vague = arena_core.is_request_already_sharpened("Fix the UI and make it nicer")
        self.assertFalse(vague["sharpened"])
        self.assertTrue(vague["reason"])
        self.assertFalse(arena_core.is_request_already_sharpened("Speed up", sharpened_task="Speed up", tracks=[{"name": "UI", "strategy": "Fix UI"}, {"name": "API", "strategy": "Fix API"}])["sharpened"])
        sf = self._sharpened_fast_fields()
        good = arena_core.is_request_already_sharpened(
            "Audit FoxSwarm", sf["sharpened_task"], sf["must_haves"], sf["verification_checks"],
            tracks=[
                {"name": "Core", "strategy": "Core helpers", "owned_scope": "foxswarm_core.py", "do_not_touch": "foxswarm_workflow.py", "deliverable_contract": "Export helpers."},
                {"name": "Workflow", "strategy": "Hybrid prompts", "owned_scope": "foxswarm_workflow.py", "do_not_touch": "foxswarm_core.py", "deliverable_contract": "Snapshot backups."},
            ],
        )
        self.assertTrue(good["sharpened"] and isinstance(good["reason"], str))

    def test_35_uncapped_wall_ram_only_wave_and_small_stagger(self):
        blend = {"is_hybrid": False, "active_studios": ["code_strategy"]}
        for task, exp in (("fix button", None), ("Refactor engine", None), ("Build 25 agents", 25)):
            self.assertIsNone(arena_core.plan_adaptive_swarm(task, blend, explicit_agents=exp)["max_wall_minutes"])
        near = {"min_score": 91, "blocking_total": 1}
        self.assertTrue(arena_core.should_run_express_round_3(near, 93, "adaptive", wall_elapsed_s=7200, max_wall_minutes=None))
        self.assertTrue(arena_core.should_run_express_round_3(near, 93, "adaptive", wall_elapsed_s=7200, max_wall_minutes=0))
        self.assertEqual((arena_core.compute_optimal_wave_size(20, False, 2.0), arena_core.compute_optimal_wave_size(200, False, 6.0)), (20, 200))
        self.assertEqual((arena_core.compute_optimal_wave_size(12, False, 1.1), arena_core.compute_optimal_wave_size(19, True, 0.9, studio_ram_profile="heavy")), (12, 19))
        self.assertTrue(1 <= arena_core.compute_optimal_wave_size(50, False, 1.2) < 50)
        self.assertEqual(arena_core.compute_optimal_wave_size(50, False, 8.0, override=10), 10)
        self.assertTrue(all(arena_core.compute_wave_stagger_delay(i, total_in_wave=8) == 0.0 for i in range(8)))
        self.assertEqual((arena_core.compute_wave_stagger_delay(3), arena_core.compute_wave_stagger_delay(0, total_in_wave=16)), (0.0, 0.0))
        self.assertTrue(0.0 < arena_core.compute_wave_stagger_delay(1, total_in_wave=16) < arena_core.compute_wave_stagger_delay(8, total_in_wave=16) <= arena_core.compute_wave_stagger_delay(50, total_in_wave=60) <= 6.0)

    def test_36_hybrid_prompts_direct_disjoint_writes_and_auto_sharpen_e2e(self):
        with open(os.path.join(SCRIPTS_DIR, "foxswarm_workflow.py"), encoding="utf-8") as f:
            wf_src = f.read()
        for sym in ("are_track_scopes_disjoint", "snapshot_owned_scopes_backup", "is_request_already_sharpened"):
            self.assertIn(sym, wf_src)
        self.assertIsNone(re.search(r"max_rounds\s*=.*\bmin\s*\(\s*3\b", wf_src))
        self.assertIsNone(re.search(r"judges_count\s*=.*\bmin\s*\(\s*2\b", wf_src))

        tmp_runs, tmp_ws, orig_cwd = tempfile.mkdtemp(prefix="foxswarm_hyb_"), tempfile.mkdtemp(prefix="foxswarm_ws_"), os.getcwd()
        try:
            base = {"studios": "code_strategy", "apply_to_workspace": False, "git_safety": False, "save_memory": False, "use_trajectory": False, "judges_count": 1, "runs_dir": tmp_runs}
            sharp = {
                **base, **self._sharpened_fast_fields(), "task": "Upgrade prompts and rounds",
                "goal_title": "Hybrid Prompts & Uncapped Rounds", "goal_subtitle": "Inline Turn 1 checklists", "max_rounds": 4,
                "tracks": [
                    {"name": "Core", "strategy": "Core contracts", "owned_scope": "foxswarm_core.py", "do_not_touch": "foxswarm_workflow.py", "deliverable_contract": "Export helpers."},
                    {"name": "Workflow", "strategy": "Hybrid prompts", "owned_scope": "foxswarm_workflow.py", "do_not_touch": "foxswarm_core.py", "deliverable_contract": "Inline checklists."},
                ],
            }
            r_hyb = self._run_workflow_harness(sharp, stub_overrides={"judge_scores": [80, 82, 84, 96]})
            self.assertFalse(any(c["key"].startswith("stage_1_director") for c in r_hyb["calls"]))
            self.assertEqual((r_hyb["result"]["rounds_run"], r_hyb["result"]["best_min_score"]), (4, 96))
            synth_c = next(c for c in r_hyb["calls"] if c["key"].startswith("stage_2_synth"))
            judge_c = next(c for c in r_hyb["calls"] if c["key"].startswith("stage_3_r1_judge"))
            imp_c = next(c for c in r_hyb["calls"] if c["key"].startswith("stage_3_r1_improve"))
            for label, call in (("Lead", synth_c), ("Judge", judge_c), ("Improver", imp_c)):
                pr = call["prompt"]
                for s in ("MUST_HAVE_ALPHA_SENTINEL", "VERIFY_CMD_SENTINEL", "LOOK_DEV_MONOCHROME_SENTINEL"):
                    self.assertIn(s, pr, f"{label} missing {s}")
                bl = [ln.lower() for ln in pr.splitlines() if "brief.md" in ln.lower()]
                self.assertTrue(any("optional" in ln or "only if needed" in ln for ln in bl), f"{label} brief.md not optional")
            self.assertIn("CONTRACT_API_SENTINEL", synth_c["prompt"])

            r_vague = self._run_workflow_harness({**base, "task": "Fix UI", "enable_grounding": False, "tracks": [{"name": "UI", "strategy": "Fix UI"}, {"name": "API", "strategy": "Fix API"}]})
            self.assertTrue(any(c["key"].startswith("stage_1_director") for c in r_vague["calls"]))

            for fn, txt in (("mod_a.py", "A = 1\n"), ("mod_b.py", "B = 2\n")):
                with open(os.path.join(tmp_ws, fn), "w", encoding="utf-8") as f:
                    f.write(txt)
            os.chdir(tmp_ws)
            r_dir = self._run_workflow_harness({
                **sharp, "apply_to_workspace": True, "git_safety": True, "execution_mode": "parallel_builders", "max_rounds": 1,
                "tracks": [
                    {"name": "ModA", "strategy": "Edit mod_a.py", "owned_scope": "mod_a.py", "do_not_touch": "mod_b.py", "deliverable_contract": "Update mod_a.py."},
                    {"name": "ModB", "strategy": "Edit mod_b.py", "owned_scope": "mod_b.py", "do_not_touch": "mod_a.py", "deliverable_contract": "Update mod_b.py."},
                ],
            }, stub_overrides={"judge_scores": [96]})
            builders = [c for c in r_dir["calls"] if c["key"].startswith("stage_2_compete")]
            self.assertEqual(len(builders), 2)
            for b in builders:
                self.assertNotIn("do NOT edit shared workspace files concurrently", b["prompt"])
                self.assertRegex(b["prompt"].lower(), r"directly on disk|edit only your|disjoint")
            self.assertEqual(
                {os.path.basename(e.get("src", "")) for e in (r_dir["state"].get("pre_run_nongit_backup") or []) if os.path.basename(e.get("src", "")) in ("mod_a.py", "mod_b.py")},
                {"mod_a.py", "mod_b.py"},
            )
            self.assertFalse(
                os.path.isdir(os.path.join(r_dir["run_dir"], "backups")),
                "backups/ must be pruned after approved done run",
            )
        finally:
            os.chdir(orig_cwd)
            shutil.rmtree(tmp_runs, ignore_errors=True)
            shutil.rmtree(tmp_ws, ignore_errors=True)

    def test_37_skill_md_swarm_launch_plan_contract(self):
        with open(os.path.join(ARENA_ROOT, "SKILL.md"), "rb") as f:
            raw_bytes = f.read()
        self.assertFalse(raw_bytes.startswith(b"\xef\xbb\xbf"))
        raw = raw_bytes.decode("utf-8")
        lines = raw.splitlines()
        self.assertLess(len(lines), 95)
        self.assertFalse(arena_core.detect_long_dashes(raw)["found"])
        self.assertIsNone(re.search(r"(?:[A-Za-z]:\\Users\\[A-Za-z0-9._-]+|/Users/[A-Za-z0-9._-]+|/home/[A-Za-z0-9._-]+)", raw))
        pill = f"[Open FoxSwarm]({self._resolve_expected_sidecar_uri()})"
        self.assertGreaterEqual(raw.count(pill), 2)
        top25 = "\n".join(lines[:25])
        self.assertIn(pill, top25)
        for tok in ("uncollapsed", "swarm-style", "objective", "parallel roles", "jury", "t=0s"):
            self.assertIn(tok, top25.lower())
        launch_sec = raw[raw.find("## Standard Launch"):]
        for tok in ("**Objective:**", "- **", "Jury", pill):
            self.assertIn(tok, launch_sec)
        # Tool-call-first launch regression guard: run_workflow( must precede Objective:
        # and SKILL.md must explicitly forbid text-only launch plans without calling run_workflow.
        launch_norm = launch_sec.replace("\r\n", "\n")
        wf_call_idx = launch_norm.find("run_workflow(")
        wf_block_idx = launch_norm.find("run_workflow(\n")
        obj_idx = launch_norm.find("Objective:")
        self.assertGreaterEqual(wf_call_idx, 0, "Missing run_workflow( in ## Standard Launch")
        self.assertGreaterEqual(wf_block_idx, 0, "Missing run_workflow( code block in ## Standard Launch")
        self.assertGreater(obj_idx, 0, "Missing Objective: in ## Standard Launch")
        self.assertLess(
            wf_call_idx,
            obj_idx,
            "Standard Launch must put run_workflow( BEFORE Objective: (tool-call-first order)",
        )
        self.assertLess(
            wf_block_idx,
            obj_idx,
            "Standard Launch run_workflow( call snippet must precede the Objective: markdown plan",
        )
        self.assertRegex(
            top25.lower(),
            r"\bnever\b.{0,80}\b(?:text[- ]only|prose[- ]only)\b.{0,80}\bwithout\b.{0,40}\brun_workflow\b",
            "Top 25 lines of SKILL.md must forbid text-only launch plans without calling run_workflow",
        )
        self.assertRegex(
            launch_sec.lower(),
            r"\bnever\b.{0,80}\b(?:prose[- ]only|only\b.{0,30}\bplan text)\b.{0,60}\brun_workflow\b",
            "Standard Launch must forbid ending the turn with prose-only plan text and no run_workflow call",
        )
        arch_low = raw[raw.find("## Core Architecture"):raw.find("## Standard Launch")].lower()
        for tok in ("reframe + sharpen", "fast-start", "disjoint", "owned_scope", "scratch clones", "max_wall_minutes", "2.0 gb", "0.0s"):
            self.assertIn(tok, arch_low)
        self.assertIn("watchdog", arch_low)

    def test_38_anti_hang_watchdog_bounded_subprocesses_and_takeover(self):
        # 1. Stage- and studio-calibrated timeout ceilings + overrides
        t_judge = arena_core.resolve_agent_timeouts("stage_3_r1_judge", ["apps_web_ui"])
        t_comp = arena_core.resolve_agent_timeouts("stage_2_compete", ["apps_web_ui"])
        t_vid = arena_core.resolve_agent_timeouts("stage_2_compete", ["video_motion"])
        self.assertLess(t_judge["stall_timeout_s"], t_comp["stall_timeout_s"])
        self.assertGreater(t_vid["stall_timeout_s"], t_comp["stall_timeout_s"])
        t_ov = arena_core.resolve_agent_timeouts("stage_2_compete", stall_override=0.2, hard_override=0.1)
        self.assertEqual((t_ov["stall_timeout_s"], t_ov["hard_timeout_s"]), (0.2, 0.2))

        # 2. Transcript progress discovery & signature tracking
        tmp_brain = tempfile.mkdtemp(prefix="foxswarm_watch_brain_")
        try:
            cid = "a1112222-3333-4444-5555-666677778888"
            tr_dir = os.path.join(tmp_brain, cid, ".system_generated", "logs")
            os.makedirs(tr_dir, exist_ok=True)
            tr_path = os.path.join(tr_dir, "transcript.jsonl")
            with open(tr_path, "w", encoding="utf-8") as f:
                f.write('{"type":"USER_INPUT","content":"[ARENA_TAG run=run_watch_1 agent=stage_2_compete_5] hi"}\n')
            found = arena_core.find_agent_transcript_file("run_watch_1", "stage_2_compete_5", brain_dir=tmp_brain)
            self.assertEqual(os.path.realpath(found), os.path.realpath(tr_path))
            sig1 = arena_core.read_transcript_progress_signature(found)
            self.assertIsNotNone(sig1)
            with open(tr_path, "a", encoding="utf-8") as f:
                f.write('{"type":"PLANNER_RESPONSE","content":"step 2"}\n')
            sig2 = arena_core.read_transcript_progress_signature(found)
            self.assertNotEqual(sig1, sig2)
        finally:
            shutil.rmtree(tmp_brain, ignore_errors=True)

        # 3. run_subprocess_bounded kills a hung child cleanly within timeout
        t0 = time.monotonic()
        with self.assertRaises(subprocess.TimeoutExpired):
            arena_core.run_subprocess_bounded([sys.executable, "-c", "import time; time.sleep(30)"], timeout=0.35)
        self.assertLess(time.monotonic() - t0, 8.0)

        # 4. End-to-end workflow harness: frozen agent recovers once, permanently hung agent hands off to Lead Integrator without blocking peer
        tmp_runs = tempfile.mkdtemp(prefix="foxswarm_hang_runs_")
        try:
            base = {
                **self._sharpened_fast_fields(),
                "task": "Build resilient modules",
                "goal_title": "Resilient Watchdog Test",
                "goal_subtitle": "Verify stall recovery and non-blocking takeover",
                "studios": "code_strategy",
                "apply_to_workspace": False,
                "git_safety": False,
                "save_memory": False,
                "use_trajectory": False,
                "judges_count": 1,
                "max_rounds": 1,
                "runs_dir": tmp_runs,
                "agent_stall_timeout_s": 0.35,
                "agent_hard_timeout_s": 0.85,
                "agent_watchdog_poll_s": 0.05,
            }
            # 4a. Freeze-once worker recovers cleanly via Recovery Mode
            r_rec = self._run_workflow_harness(
                {
                    **base,
                    "tracks": [
                        {"name": "TrackOk", "strategy": "Healthy track", "owned_scope": "a.py", "do_not_touch": "b.py", "deliverable_contract": "Build a.py."},
                        {"name": "TrackFreezeOnce", "strategy": "Recovers on retry", "owned_scope": "b.py", "do_not_touch": "a.py", "deliverable_contract": "Build b.py."},
                    ],
                },
                stub_overrides={"hang_once_roles": ["W1 · TrackFreezeOnce"], "judge_scores": [96]},
            )
            self.assertEqual(r_rec["result"]["competitors_succeeded"], 2)
            self.assertTrue(any(e.get("type") == "agent_stalled" for e in r_rec["events"]))
            self.assertTrue(any("Recovery Mode:" in c["prompt"] for c in r_rec["calls"] if c["role"] == "W1 · TrackFreezeOnce"))
            fin_freeze = [
                e.get("data", {})
                for e in r_rec["events"]
                if e.get("type") == "agent_finished" and e.get("data", {}).get("role") == "W1 · TrackFreezeOnce"
            ]
            self.assertEqual(len(fin_freeze), 1)
            self.assertTrue(fin_freeze[0].get("ok"))
            self.assertIs(fin_freeze[0].get("recovered_from_stall"), True)
            self.assertEqual(fin_freeze[0].get("stall_recovery_attempts"), 1)
            fin_ok = [
                e.get("data", {})
                for e in r_rec["events"]
                if e.get("type") == "agent_finished" and e.get("data", {}).get("role") == "W1 · TrackOk"
            ]
            self.assertEqual(len(fin_ok), 1)
            self.assertTrue(fin_ok[0].get("ok"))
            self.assertNotIn("recovered_from_stall", fin_ok[0])

            # 4b. Permanently hung worker never blocks sibling and hands off scope to Lead Integrator
            r_take = self._run_workflow_harness(
                {
                    **base,
                    "tracks": [
                        {"name": "TrackOk", "strategy": "Healthy track", "owned_scope": "a.py", "do_not_touch": "c.py", "deliverable_contract": "Build a.py."},
                        {"name": "TrackAlwaysHung", "strategy": "Hangs forever", "owned_scope": "c.py", "do_not_touch": "a.py", "deliverable_contract": "Build missing c.py widget."},
                    ],
                },
                stub_overrides={"hang_always_roles": ["W1 · TrackAlwaysHung"], "judge_scores": [96]},
            )
            self.assertEqual(r_take["result"]["competitors_succeeded"], 1)
            self.assertEqual(r_take["result"]["competitors_isolated_failures"], 1)
            self.assertGreaterEqual(r_take["result"]["telemetry"]["stalled_agents_count"], 2)
            fin_hung = [
                e.get("data", {})
                for e in r_take["events"]
                if e.get("type") == "agent_finished" and e.get("data", {}).get("role") == "W1 · TrackAlwaysHung"
            ]
            self.assertEqual(len(fin_hung), 1)
            self.assertFalse(fin_hung[0].get("ok"))
            self.assertIs(fin_hung[0].get("stalled"), True)
            self.assertNotIn("recovered_from_stall", fin_hung[0])
            lead_c = next(c for c in r_take["calls"] if c["key"].startswith("stage_2_synth"))
            self.assertIn("Incomplete / Stalled Tracks (Take Over Directly)", lead_c["prompt"])
            self.assertIn("TrackAlwaysHung", lead_c["prompt"])
            self.assertIn("c.py", lead_c["prompt"])
        finally:
            shutil.rmtree(tmp_runs, ignore_errors=True)

    def test_39_zero_waste_speed_optimizations(self):
        # 1. resolve_execution_mode allows direct disjoint disk write on Git repos too, while preserving share on overlapping scopes
        profiles = arena_core.load_studio_profiles()
        blend_code = arena_core.detect_and_blend_studios("Build 12 modules", os.getcwd(), profiles, explicit_studios=["code_strategy"])
        r_git_disjoint = arena_core.resolve_execution_mode(
            "Build 12 modules", blend_code, True, 12, git_enabled=True, disjoint_scopes=True
        )
        self.assertEqual(r_git_disjoint["mode"], "parallel_builders")
        self.assertEqual(r_git_disjoint["effective_workspace"], "inherit")
        self.assertIn("direct_disjoint", r_git_disjoint["reason"])

        r_git_overlap = arena_core.resolve_execution_mode(
            "Build 12 modules", blend_code, True, 12, git_enabled=True, disjoint_scopes=False
        )
        self.assertEqual(r_git_overlap["effective_workspace"], "share")

        # 2. Smart Group Synthesis threshold: 10 in direct disjoint mode vs 6 otherwise (overrideable via env)
        self.assertEqual(arena_core.resolve_group_synthesis_threshold(direct_disjoint_write=True), 10)
        self.assertEqual(arena_core.resolve_group_synthesis_threshold(direct_disjoint_write=False), 6)
        _prev_gt = os.environ.get("FOXSWARM_GROUP_SYNTH_THRESHOLD")
        try:
            os.environ["FOXSWARM_GROUP_SYNTH_THRESHOLD"] = "18"
            self.assertEqual(arena_core.resolve_group_synthesis_threshold(direct_disjoint_write=True), 18)
        finally:
            if _prev_gt is None:
                os.environ.pop("FOXSWARM_GROUP_SYNTH_THRESHOLD", None)
            else:
                os.environ["FOXSWARM_GROUP_SYNTH_THRESHOLD"] = _prev_gt

        # 3. 0-token non-Git backup diff digest (difflib) + compiled bundle skip + markdown rendering
        tmp_ws = tempfile.mkdtemp(prefix="foxswarm_opt_ws_")
        tmp_runs = tempfile.mkdtemp(prefix="foxswarm_opt_runs_")
        orig_cwd = os.getcwd()
        try:
            src_py = os.path.join(tmp_ws, "mod_a.py")
            bundle_html = os.path.join(tmp_ws, "foxswarm.html")
            with open(src_py, "w", encoding="utf-8") as f:
                f.write("def greet():\n    return 'old'\n")
            with open(bundle_html, "w", encoding="utf-8") as f:
                f.write("<html>old</html>")
            bak_dir = os.path.join(tmp_runs, "r_diff", "backups", "pre")
            bak_entries = arena_core.snapshot_owned_scopes_backup(tmp_ws, ["mod_a.py", "foxswarm.html"], bak_dir)
            with open(src_py, "w", encoding="utf-8") as f:
                f.write("def greet():\n    return 'fast_new'\n")
            with open(bundle_html, "w", encoding="utf-8") as f:
                f.write("<html>updated_bundle</html>")

            pf_ng = arena_core.run_local_preflight_probes(
                tmp_ws,
                files_touched=["mod_a.py", "foxswarm.html"],
                active_studios=["code_strategy"],
                apply_to_workspace=True,
                backup_entries=bak_entries,
                run_id="r_diff",
                round_idx=1,
                runs_dir=tmp_runs,
            )
            cd = pf_ng["change_digest"]
            self.assertEqual(cd["source"], "backup")
            self.assertIn("mod_a.py", cd["summary"])
            self.assertIn("+1/-1 lines", cd["summary"])
            self.assertIn("foxswarm.html (compiled/large updated", cd["summary"])
            self.assertIn("fast_new", cd["inline_diff"])
            self.assertTrue(os.path.isfile(cd["diff_file_path"]))
            pf_md = arena_core.format_preflight_markdown(pf_ng)
            self.assertIn("Changed Lines Digest (0-token preflight)", pf_md)
            self.assertIn("preflight_diff_r1.diff", pf_md)
            self.assertFalse(arena_core.detect_long_dashes(pf_md)["found"])

            # 4. End-to-end on a real Git repo with 14 disjoint tracks:
            #    uses direct_disjoint_write=True (inherit, NOT share!), skips stage_2_semi (14 <= 18),
            #    injects zero-waste Skills Router / batching / diff-first rules, and keeps all prompts <= 8 KB!
            git_ws = tempfile.mkdtemp(prefix="foxswarm_opt_git_")
            try:
                tracks_14 = []
                for i in range(1, 15):
                    fn = f"mod_{i:02d}.py"
                    with open(os.path.join(git_ws, fn), "w", encoding="utf-8") as f:
                        f.write(f"VAL = {i}\n")
                    tracks_14.append({
                        "name": f"Mod{i:02d}",
                        "strategy": f"Update {fn}",
                        "owned_scope": fn,
                        "do_not_touch": "other modules",
                        "deliverable_contract": f"Edit {fn} cleanly.",
                    })
                arena_core.run_subprocess_bounded(["git", "init", "-q"], cwd=git_ws, timeout=10)
                arena_core.run_subprocess_bounded(["git", "config", "user.email", "ci@example.com"], cwd=git_ws, timeout=10)
                arena_core.run_subprocess_bounded(["git", "config", "user.name", "CI"], cwd=git_ws, timeout=10)
                arena_core.run_subprocess_bounded(["git", "add", "-A"], cwd=git_ws, timeout=10)
                arena_core.run_subprocess_bounded(["git", "commit", "-q", "-m", "init"], cwd=git_ws, timeout=10)

                os.chdir(git_ws)
                r_git14 = self._run_workflow_harness(
                    {
                        **self._sharpened_fast_fields(),
                        "task": "Update 14 disjoint modules cleanly",
                        "goal_title": "Zero-Waste Direct Disjoint on Git",
                        "goal_subtitle": "14 modules written directly without share clone overhead",
                        "studios": "code_strategy",
                        "apply_to_workspace": True,
                        "git_safety": True,
                        "execution_mode": "parallel_builders",
                        "save_memory": False,
                        "use_trajectory": False,
                        "judges_count": 1,
                        "max_rounds": 1,
                        "runs_dir": tmp_runs,
                        "tracks": tracks_14,
                    },
                    stub_overrides={"judge_scores": [96]},
                )
                self.assertTrue(r_git14["result"]["git_safety_active"])
                self.assertTrue(r_git14["result"]["direct_disjoint_write"])
                self.assertEqual(r_git14["result"]["effective_workspace"], "inherit")
                keys_14 = [c["key"] for c in r_git14["calls"]]
                self.assertEqual(sum(1 for k in keys_14 if k.startswith("stage_2_compete")), 14)
                self.assertTrue(any(k.startswith("stage_2_semi") for k in keys_14), "14 direct-disjoint builders should trigger stage_2_semi under v1.3.0 default threshold (10)")

                w_call = next(c for c in r_git14["calls"] if c["key"].startswith("stage_2_compete"))
                l_call = next(c for c in r_git14["calls"] if c["key"].startswith("stage_2_synth"))
                j_call = next(c for c in r_git14["calls"] if c["key"].startswith("stage_3_r1_judge"))
                for c in (w_call, l_call, j_call):
                    self.assertNotIn("skip skills_index.md, SKILL.md", c["prompt"])
                    self.assertIn("update_steps/update_focus", c["prompt"])
                    self.assertIn("Local runtimes (use directly, skip hunting):", c["prompt"])
                    self.assertLessEqual(c["prompt_bytes"], 8192)
                self.assertIn("changed line ranges", w_call["prompt"].lower())
                self.assertIn("NEVER read do_not_touch", w_call["prompt"])
                self.assertIn("1 fast syntax check", w_call["prompt"])
                self.assertIn("1-2 shell commands", l_call["prompt"])
                self.assertIn("Changed Lines Digest", j_call["prompt"])

                # 4b. Pre-detected local runtime paths + exact contract pinning in director_prompt & SKILL.md
                rt = arena_core.detect_local_runtime_paths()
                self.assertTrue(rt.get("python") and os.path.isfile(rt["python"]))
                if rt.get("node"):
                    self.assertNotIn("fnm_multishells", rt["node"].lower())
                self.assertIn("python=", arena_core.format_local_runtimes_line(rt))
                with open(os.path.join(SCRIPTS_DIR, "foxswarm_workflow.py"), encoding="utf-8") as f:
                    wf_txt = f.read()
                self.assertIn("pinning EXACT shared DOM IDs, CSS state classes", wf_txt)
                with open(os.path.join(ARENA_ROOT, "SKILL.md"), encoding="utf-8") as f:
                    sk_txt = f.read()
                for tok in ("Zero Heavy Pre-Launch Work", "Zero Post-Jury Re-Audit", "Pin exact DOM IDs, CSS state classes"):
                    self.assertIn(tok, sk_txt)

                # 5. backup_safety=False + git_safety=False skips both Git and disk backups cleanly
                r_nobak = self._run_workflow_harness(
                    {
                        **self._sharpened_fast_fields(),
                        "task": "Fast run without extra backup",
                        "goal_title": "Optional Backup Safety Off",
                        "goal_subtitle": "Verify git_safety=False and backup_safety=False",
                        "studios": "code_strategy",
                        "apply_to_workspace": True,
                        "git_safety": False,
                        "backup_safety": False,
                        "execution_mode": "parallel_builders",
                        "save_memory": False,
                        "use_trajectory": False,
                        "judges_count": 1,
                        "max_rounds": 1,
                        "runs_dir": tmp_runs,
                        "tracks": tracks_14[:2],
                    },
                    stub_overrides={"judge_scores": [96]},
                )
                self.assertFalse(r_nobak["result"]["git_safety_active"])
                self.assertTrue(r_nobak["result"]["direct_disjoint_write"])
                self.assertFalse(os.path.isdir(os.path.join(r_nobak["run_dir"], "backups")))
            finally:
                os.chdir(orig_cwd)
                shutil.rmtree(git_ws, ignore_errors=True)
        finally:
            os.chdir(orig_cwd)
            shutil.rmtree(tmp_ws, ignore_errors=True)
            shutil.rmtree(tmp_runs, ignore_errors=True)

    @staticmethod
    def _find_py311_fstring_expr_backslashes(src: str, wrap_async: bool = False):
        parse_src = (
            "async def _wf():\n" + "\n".join("    " + ln for ln in src.splitlines())
            if wrap_async
            else src
        )
        tree = ast.parse(parse_src)
        hits = []
        for node in ast.walk(tree):
            if isinstance(node, ast.FormattedValue):
                seg = ast.get_source_segment(parse_src, node.value)
                if seg is not None and "\\" in seg:
                    line_no = max(1, getattr(node, "lineno", 1) - (1 if wrap_async else 0))
                    hits.append((line_no, seg[:120]))
        return hits

    def test_40_p0_py311_fstring_ast_backslash_safety(self):
        # 1. Self-verify AST detector catches PEP 701 backslash-in-f-string expression while allowing clean patterns
        bad_snippet = "out = f\"{'\\n'.join(['a', 'b'])}\"\n"
        try:
            bad_hits = self._find_py311_fstring_expr_backslashes(bad_snippet)
            self.assertGreaterEqual(len(bad_hits), 1, "Detector must catch backslash inside f-string expression")
        except SyntaxError:
            pass  # Python 3.8-3.11 rejects PEP 701 syntax natively

        clean_raw = r'pat = rf"\d+{name}\s+"' + "\n"
        clean_sep = "nl = '\\n'\nout = f'{nl.join(items)}'\n"
        self.assertEqual(self._find_py311_fstring_expr_backslashes(clean_raw), [])
        self.assertEqual(self._find_py311_fstring_expr_backslashes(clean_sep), [])

        # 2. Production engine modules and test suite MUST have zero Python 3.8-3.11 f-string backslash violations
        for fname, wrap_async in (
            ("foxswarm_core.py", False),
            ("foxswarm_workflow.py", True),
            ("test_foxswarm.py", False),
        ):
            fpath = os.path.join(SCRIPTS_DIR, fname)
            with open(fpath, encoding="utf-8") as f:
                src = f.read()
            hits = self._find_py311_fstring_expr_backslashes(src, wrap_async=wrap_async)
            self.assertEqual(hits, [], f"Python 3.8-3.11 f-string backslash SyntaxError risk in {fname}: {hits}")

    def test_41_p0_watchdog_transcript_tag_discovery_over_10kb(self):
        tmp_brain = tempfile.mkdtemp(prefix="foxswarm_p0_watch10k_")
        try:
            run_id = "run_p0_large_prompt_01"
            filler = "Contract specification bullet with deterministic scope details.\n" * 300
            self.assertGreater(len(filler.encode("utf-8")), 16_000, "Fixture prompt must exceed 10 KB")

            cid_orig = "b1112222-3333-4444-5555-666677778801"
            cid_retry = "b1112222-3333-4444-5555-666677778802"
            paths = {}
            for cid, key in ((cid_orig, "stage_2_compete_7"), (cid_retry, "stage_2_compete_7_retry1")):
                tr_dir = os.path.join(tmp_brain, cid, ".system_generated", "logs")
                os.makedirs(tr_dir, exist_ok=True)
                tr_path = os.path.join(tr_dir, "transcript.jsonl")
                first_line = json.dumps(
                    {"type": "USER_INPUT", "content": f"Role: Builder\n\n{filler}\n[ARENA_TAG run={run_id} agent={key}]"}
                )
                with open(tr_path, "w", encoding="utf-8") as f:
                    f.write(first_line + "\n")
                paths[key] = tr_path

            found_orig = arena_core.find_agent_transcript_file(run_id, "stage_2_compete_7", brain_dir=tmp_brain)
            found_retry = arena_core.find_agent_transcript_file(run_id, "stage_2_compete_7_retry1", brain_dir=tmp_brain)
            self.assertIsNotNone(found_orig, "Watchdog must discover trailing [ARENA_TAG] past 10 KB")
            self.assertEqual(os.path.realpath(found_orig), os.path.realpath(paths["stage_2_compete_7"]))
            self.assertIsNotNone(found_retry, "Watchdog must discover retry tag past 10 KB")
            self.assertEqual(os.path.realpath(found_retry), os.path.realpath(paths["stage_2_compete_7_retry1"]))
            self.assertIsNone(arena_core.find_agent_transcript_file(run_id, "stage_2_compete_99", brain_dir=tmp_brain))

            sig1 = arena_core.read_transcript_progress_signature(found_orig)
            self.assertIsNotNone(sig1)
            with open(found_orig, "a", encoding="utf-8") as f:
                f.write(json.dumps({"type": "PLANNER_RESPONSE", "content": "Progress heartbeat"}) + "\n")
            sig2 = arena_core.read_transcript_progress_signature(found_orig)
            self.assertNotEqual(sig1, sig2)
        finally:
            shutil.rmtree(tmp_brain, ignore_errors=True)

    def test_42_p0_agent_count_domain_rejection_and_explicit_preservation(self):
        blend = {"is_hybrid": False, "active_studios": ["code_strategy"]}

        # Domain nouns must NEVER be misread as swarm agent counts
        for false_pos in (
            "Build a music player with 12 tracks",
            "Create an analytics dashboard for 50 workers",
            "Creer un lecteur audio avec 16 pistes et egaliseur",
            "Design a 24-track mixer UI with 8 worker threads",
            "Build a 12-column grid displaying 40 items",
        ):
            self.assertIsNone(
                arena_core.parse_explicit_agent_count(false_pos),
                f"Domain noun falsely parsed as explicit agent count: {false_pos}",
            )

        plan_tracks = arena_core.plan_adaptive_swarm("Build a music player with 12 tracks", blend)
        self.assertLess(plan_tracks["competitors"], 12, "12 audio tracks must not inflate competitors to 12")
        plan_workers = arena_core.plan_adaptive_swarm("Create an analytics dashboard for 50 workers", blend)
        self.assertLess(plan_workers["competitors"], 12, "50 HR workers must not inflate competitors to 50")

        # Explicit swarm agent requests stay preserved with ZERO artificial cap
        for prompt, expected in (
            ("Build full game with 20 agents", 20),
            ("Massive multi-module refactor with 50 agents", 50),
            ("use 12 sub-agents to audit every module", 12),
            ("Launch 16 parallel agents for this migration", 16),
            ("Run 100 agents across all microservices", 100),
        ):
            self.assertEqual(
                arena_core.parse_explicit_agent_count(prompt),
                expected,
                f"Explicit agent count lost for prompt: {prompt}",
            )

        self.assertEqual(
            arena_core.plan_adaptive_swarm("Massive multi-module refactor with 50 agents", blend)["competitors"],
            50,
        )
        self.assertEqual(
            arena_core.plan_adaptive_swarm("Build a music player with 12 tracks", blend, explicit_agents=18)["competitors"],
            18,
        )

    def test_43_p0_preflight_media_probe_errors_and_loudness_formatting(self):
        base_pf = {
            "files_checked_count": 3,
            "disk_long_dashes": {"found": False, "total_count": 0, "files": []},
            "visual_artifacts": {"required": False, "verified": [], "missing": []},
            "static_checks": {"json_errors": [], "py_syntax_errors": [], "secret_hits": [], "ruff_issues": []},
            "web_probe": {"status": "skipped"},
        }

        # 1. Both media_probe errors AND loudness_warnings must render (no dead 'issues' key dependency)
        pf_both = {
            **base_pf,
            "media_probe": {
                "status": "issues_found",
                "errors": ["broken_clip.mp4: ffprobe failed with invalid moov atom"],
                "loudness_warnings": ["promo_mix.mp4: integrated loudness -31.5 LUFS outside target"],
            },
        }
        md_both = arena_core.format_preflight_markdown(pf_both)
        self.assertIn("broken_clip.mp4", md_both)
        self.assertIn("promo_mix.mp4", md_both)
        self.assertIn("-31.5 LUFS", md_both)
        self.assertNotIn("## ", md_both)
        self.assertNotIn("**", md_both)
        self.assertFalse(arena_core.detect_long_dashes(md_both)["found"])

        # 2. Loudness-only and error-only media_probe payloads each render cleanly
        md_loud = arena_core.format_preflight_markdown(
            {
                **base_pf,
                "media_probe": {
                    "status": "issues_found",
                    "errors": [],
                    "loudness_warnings": ["spot_loud.mp4: -6.2 LUFS exceeds ceiling"],
                },
            }
        )
        self.assertIn("spot_loud.mp4", md_loud)
        self.assertIn("-6.2 LUFS", md_loud)

        md_err = arena_core.format_preflight_markdown(
            {
                **base_pf,
                "media_probe": {
                    "status": "issues_found",
                    "errors": ["missing_audio.mp4: zero audio streams detected"],
                    "loudness_warnings": [],
                },
            }
        )
        self.assertIn("missing_audio.mp4", md_err)

        # 3. Concrete web_probe errors render + require_visual_proof=False avoids visual_proof_cap_80
        md_web = arena_core.format_preflight_markdown(
            {
                **base_pf,
                "web_probe": {
                    "status": "issues_found",
                    "console_errors": ["TypeError: cannot read properties of null"],
                    "page_errors": ["ReferenceError: widgetInit is not defined"],
                    "horizontal_overflow": ["420px: scrollWidth 640 > clientWidth 420"],
                    "severe_overflow_hits": ["420px: +220px overflow"],
                },
                "media_probe": {"status": "skipped"},
            }
        )
        self.assertTrue(
            "TypeError: cannot read properties of null" in md_web or "widgetInit" in md_web,
            f"Concrete web_probe runtime errors missing from preflight markdown: {md_web}",
        )

        uncapped = arena_core.enforce_dual_caps(
            [
                {
                    "judge": "Judge",
                    "score": 96,
                    "concrete_proof_verified": True,
                    "world_benchmark_passed": True,
                    "anti_patterns_triggered": [],
                    "blocking_issues": [],
                }
            ],
            strict_proof=True,
            strict_benchmark=True,
            require_visual_proof=False,
            verified_visual_artifacts=[],
        )[0]
        self.assertEqual(uncapped["score"], 96)
        self.assertNotIn("visual_proof_cap_80", uncapped["caps_applied"])

    def test_44_p0_nongit_stray_file_deletion_on_rollback(self):
        tmp_ws = tempfile.mkdtemp(prefix="foxswarm_p0_nongit_ws_")
        tmp_runs = tempfile.mkdtemp(prefix="foxswarm_p0_nongit_runs_")
        orig_cwd = os.getcwd()
        try:
            keep_path = os.path.join(tmp_ws, "keep.py")
            untouched_path = os.path.join(tmp_ws, "untouched.py")
            stray_listed = os.path.join(tmp_ws, "stray_listed.py")
            stray_unlisted = os.path.join(tmp_ws, "stray_unlisted.py")
            stray_nested = os.path.join(tmp_ws, "stray_dir", "junk.py")
            with open(keep_path, "w", encoding="utf-8") as f:
                f.write("BASELINE = 1\n")
            with open(untouched_path, "w", encoding="utf-8") as f:
                f.write("UNTOUCHED = 1\n")

            def _on_reply(key, _role, rep):
                if key.startswith("stage_2_synth"):
                    with open(keep_path, "w", encoding="utf-8") as f:
                        f.write("R1_KEPT = 2\n")
                    rep["files_touched"] = ["keep.py"]
                elif key.startswith("stage_3_r1_improve"):
                    with open(keep_path, "w", encoding="utf-8") as f:
                        f.write("R2_BROKEN = 3\n")
                    with open(stray_listed, "w", encoding="utf-8") as f:
                        f.write("STRAY_LISTED = True\n")
                    with open(stray_unlisted, "w", encoding="utf-8") as f:
                        f.write("STRAY_UNLISTED = True\n")
                    os.makedirs(os.path.dirname(stray_nested), exist_ok=True)
                    with open(stray_nested, "w", encoding="utf-8") as f:
                        f.write("STRAY_NESTED = True\n")
                    rep["files_touched"] = ["keep.py", "stray_listed.py"]

            os.chdir(tmp_ws)
            res = self._run_workflow_harness(
                {
                    **self._sharpened_fast_fields(),
                    "task": "Verify non-Git DISCARD rollback cleans stray files",
                    "goal_title": "Non-Git Rollback Cleanup",
                    "goal_subtitle": "Delete stray files on discarded round",
                    "studios": "code_strategy",
                    "apply_to_workspace": True,
                    "git_safety": True,
                    "backup_safety": True,
                    "execution_mode": "parallel_builders",
                    "save_memory": False,
                    "use_trajectory": False,
                    "judges_count": 1,
                    "max_rounds": 2,
                    "runs_dir": tmp_runs,
                    "tracks": [
                        {"name": "KeepTrack", "strategy": "Edit keep.py", "owned_scope": "keep.py", "do_not_touch": "untouched.py", "deliverable_contract": "Update keep.py."},
                        {"name": "OtherTrack", "strategy": "Edit untouched.py", "owned_scope": "untouched.py", "do_not_touch": "keep.py", "deliverable_contract": "Check untouched.py."},
                    ],
                },
                stub_overrides={"judge_scores": [91, 72], "on_reply": _on_reply},
            )
            self.assertFalse(res["result"]["git_safety_active"])
            self.assertEqual(res["result"]["best_min_score"], 91)
            with open(keep_path, encoding="utf-8") as f:
                self.assertEqual(f.read(), "R1_KEPT = 2\n", "Discarded round must revert keep.py to kept Round 1 state")
            with open(untouched_path, encoding="utf-8") as f:
                self.assertEqual(f.read(), "UNTOUCHED = 1\n", "Pre-existing untouched file must be preserved")
            self.assertFalse(os.path.exists(stray_listed), "Listed stray file created in discarded round must be deleted")
            self.assertFalse(os.path.exists(stray_unlisted), "Unlisted stray file created in discarded round must be deleted")
            self.assertFalse(os.path.exists(stray_nested), "Nested stray file created in discarded round must be deleted")
        finally:
            os.chdir(orig_cwd)
            shutil.rmtree(tmp_ws, ignore_errors=True)
            shutil.rmtree(tmp_runs, ignore_errors=True)

    def test_45_p0_ws_score_only_apps_web_ui_non_pollution(self):
        tmp_ws = tempfile.mkdtemp(prefix="foxswarm_p0_wspollute_")
        try:
            with open(os.path.join(tmp_ws, "package.json"), "w", encoding="utf-8") as f:
                json.dump(
                    {"name": "mixed-repo", "dependencies": {"react": "^18.2.0", "next": "^14.2.0", "tailwindcss": "^3.4.0"}},
                    f,
                )
            with open(os.path.join(tmp_ws, "index.html"), "w", encoding="utf-8") as f:
                f.write("<!doctype html><html><body></body></html>\n")
            with open(os.path.join(tmp_ws, "styles.css"), "w", encoding="utf-8") as f:
                f.write("body { margin: 0; }\n")

            # Pure backend task inside React workspace: apps_web_ui has ws_score > 0 but task_score == 0
            b_backend = arena_core.detect_and_blend_studios(
                "Refactor Python SQLite repository unit tests, SQL query indexing, and CLI argument parser",
                tmp_ws,
                self.profiles,
                enabled_mcp_names=set(),
                installed_skill_names=set(),
            )
            self.assertIn("code_strategy", b_backend["active_studios"])
            self.assertNotIn(
                "apps_web_ui",
                b_backend["active_studios"],
                f"Workspace-only signals must not pollute backend task with apps_web_ui: {b_backend['active_studios']}",
            )

            # Pure CAD task inside React workspace must also stay unpolluted
            b_cad = arena_core.detect_and_blend_studios(
                "Model a parametric Build123d STEP aluminum bracket and run FEA structural stress analysis",
                tmp_ws,
                self.profiles,
                enabled_mcp_names=set(),
                installed_skill_names=set(),
            )
            self.assertIn("3d_webgl", b_cad["active_studios"])
            self.assertNotIn("apps_web_ui", b_cad["active_studios"])

            # Genuine hybrid UI + backend task STILL activates both studios cleanly
            b_hybrid = arena_core.detect_and_blend_studios(
                "Refactor Python SQLite API and redesign the responsive React web UI dashboard",
                tmp_ws,
                self.profiles,
                enabled_mcp_names=set(),
                installed_skill_names=set(),
            )
            self.assertIn("code_strategy", b_hybrid["active_studios"])
            self.assertIn("apps_web_ui", b_hybrid["active_studios"])
            self.assertTrue(b_hybrid["is_hybrid"])
        finally:
            shutil.rmtree(tmp_ws, ignore_errors=True)

    def test_46_p0_hybrid_studio_round_robin_mandatory_skills(self):
        tmp_ws = tempfile.mkdtemp(prefix="foxswarm_p0_roundrobin_")
        try:
            # 1. Synthetic 3-studio hybrid where primary alone has 14 skills: round-robin must preserve >= 4 per studio
            mod_profiles = copy.deepcopy(self.profiles)
            s1 = [f"alpha-mand-{i:02d}" for i in range(14)]
            s2 = [f"beta-mand-{i:02d}" for i in range(14)]
            s3 = [f"gamma-mand-{i:02d}" for i in range(14)]
            mod_profiles["studios"]["apps_web_ui"]["mandatory_local_skills"] = list(s1)
            mod_profiles["studios"]["code_strategy"]["mandatory_local_skills"] = list(s2)
            mod_profiles["studios"]["games"]["mandatory_local_skills"] = list(s3)
            all_installed = set(s1) | set(s2) | set(s3)

            blend = arena_core.detect_and_blend_studios(
                "Build responsive web UI with Python backend and 2D game loop",
                tmp_ws,
                mod_profiles,
                explicit_studios=["apps_web_ui", "code_strategy", "games"],
                enabled_mcp_names=set(),
                installed_skill_names=all_installed,
            )
            mand = blend["mandatory_local_skills"]
            self.assertEqual(len(mand), 14)
            self.assertGreaterEqual(sum(1 for sk in mand if sk in s1), 4, f"Studio 1 starved: {mand}")
            self.assertGreaterEqual(sum(1 for sk in mand if sk in s2), 4, f"Studio 2 starved: {mand}")
            self.assertGreaterEqual(sum(1 for sk in mand if sk in s3), 4, f"Studio 3 starved: {mand}")
            self.assertEqual(set(mand[:3]), {s1[0], s2[0], s3[0]}, f"Expected round-robin interleaving: {mand[:3]}")

            # 2. Real studio_profiles.json hybrid preserves top mandatory skills of every active studio
            real_sids = ("apps_web_ui", "code_strategy", "video_motion")
            real_installed = {
                sk for sid in real_sids for sk in self.profiles["studios"][sid]["mandatory_local_skills"]
            }
            real_blend = arena_core.detect_and_blend_studios(
                "Build web UI with Python API and 60fps launch video",
                tmp_ws,
                self.profiles,
                explicit_studios=list(real_sids),
                enabled_mcp_names=set(),
                installed_skill_names=real_installed,
            )
            real_mand = real_blend["mandatory_local_skills"]
            self.assertLessEqual(len(real_mand), 14)
            for sid in real_sids:
                top_two = self.profiles["studios"][sid]["mandatory_local_skills"][:2]
                for sk in top_two:
                    self.assertIn(sk, real_mand, f"Top mandatory skill {sk} from {sid} dropped in hybrid blend")

            # 3. discover_installed_skills excludes 'foxswarm' alongside 'max-quality-arena'
            g_dir = os.path.join(tmp_ws, "global_skills")
            for name in ("foxswarm", "max-quality-arena", "keep-valid-skill"):
                sdir = os.path.join(g_dir, name)
                os.makedirs(sdir, exist_ok=True)
                with open(os.path.join(sdir, "SKILL.md"), "w", encoding="utf-8") as f:
                    f.write(f"---\nname: {name}\ndescription: Skill {name}\n---\n")
            disc_sk = arena_core.discover_installed_skills(
                work_dir=tmp_ws, plugins_dir=os.path.join(tmp_ws, "no_plugins"), global_skills_dir=g_dir
            )
            self.assertIn("keep-valid-skill", disc_sk)
            self.assertNotIn("foxswarm", disc_sk)
            self.assertNotIn("max-quality-arena", disc_sk)
        finally:
            shutil.rmtree(tmp_ws, ignore_errors=True)

    def test_47_p0_mcp_gateway_cache_collision_prefixing(self):
        tmp = tempfile.mkdtemp(prefix="foxswarm_p0_gwcache_")
        try:
            cfg_root = os.path.join(tmp, "config")
            plugins_dir = os.path.join(cfg_root, "plugins")
            gw_dir = os.path.join(tmp, "mcp-lazy-gateway", "data")
            os.makedirs(plugins_dir, exist_ok=True)
            os.makedirs(gw_dir, exist_ok=True)

            with open(os.path.join(cfg_root, "mcp_config.json"), "w", encoding="utf-8") as f:
                json.dump({"mcpServers": {"mcp-gateway": {"command": "bun", "args": ["index.ts"]}}}, f)

            gw_reg = os.path.join(gw_dir, "registry.json")
            with open(gw_reg, "w", encoding="utf-8") as f:
                json.dump(
                    {
                        "servers": {
                            "blender": {"enabled": True},
                            "ffmpeg-skill": {"enabled": True},
                            "supabase": {"enabled": True},
                            "sqlite-gamedata": {"enabled": True},
                            "disabled-srv": {"enabled": False},
                        }
                    },
                    f,
                )

            gw_cache = os.path.join(gw_dir, "cache.json")
            with open(gw_cache, "w", encoding="utf-8") as f:
                json.dump(
                    {
                        "version": 1,
                        "servers": {
                            "blender": {
                                "serverName": "blender",
                                "tools": [
                                    {"name": "look", "description": "Inspect viewport"},
                                    {"name": "execute_blender_code", "description": "Run Python in Blender"},
                                ],
                            },
                            "ffmpeg-skill": {
                                "serverName": "ffmpeg-skill",
                                "tools": [
                                    {"name": "look", "description": "Extract video frames"},
                                    {"name": "probe", "description": "Probe media streams"},
                                ],
                            },
                            "supabase": {
                                "serverName": "supabase",
                                "tools": [
                                    {"name": "list_tables", "description": "List Postgres tables"},
                                    {"name": "execute_sql", "description": "Run SQL"},
                                ],
                            },
                            "sqlite-gamedata": {
                                "serverName": "sqlite-gamedata",
                                "tools": [
                                    {"name": "list_tables", "description": "List SQLite tables"},
                                    {"name": "read_query", "description": "Query SQLite"},
                                ],
                            },
                            "disabled-srv": {
                                "serverName": "disabled-srv",
                                "tools": [{"name": "secret_tool", "description": "Disabled"}],
                            },
                        },
                    },
                    f,
                )

            disc = arena_core.discover_installed_mcps(
                config_root=cfg_root,
                gateway_registry_path=gw_reg,
                plugins_dir=plugins_dir,
            )
            for srv in ("blender", "ffmpeg-skill", "supabase", "sqlite-gamedata"):
                self.assertIn(srv, disc["names"])
            self.assertNotIn("disabled-srv", disc["names"])

            # Verify transport_parent='mcp-gateway' and disambiguated colliding tool prefixes
            def _walk_dicts(obj):
                if isinstance(obj, dict):
                    yield obj
                    for v in obj.values():
                        yield from _walk_dicts(v)
                elif isinstance(obj, (list, tuple, set)):
                    for item in obj:
                        yield from _walk_dicts(item)

            has_gw_parent = any(d.get("transport_parent") == "mcp-gateway" for d in _walk_dicts(disc))
            self.assertTrue(has_gw_parent, f"Expected transport_parent='mcp-gateway' in discovered MCP metadata: {disc}")

            blob = json.dumps(disc, default=lambda o: sorted(o) if isinstance(o, set) else str(o))
            for prefixed in ("blender__look", "ffmpeg-skill__look", "supabase__list_tables", "sqlite-gamedata__list_tables"):
                self.assertIn(prefixed, blob, f"Missing disambiguated gateway tool prefix '{prefixed}' in discovery output")
            self.assertNotIn("blender__execute_blender_code", blob, "Unique tool must not be spuriously prefixed")
            self.assertNotIn("supabase__execute_sql", blob, "Unique tool must not be spuriously prefixed")

            # Missing cache.json degrades gracefully without error
            os.remove(gw_cache)
            disc_nocache = arena_core.discover_installed_mcps(
                config_root=cfg_root,
                gateway_registry_path=gw_reg,
                plugins_dir=plugins_dir,
            )
            self.assertIn("blender", disc_nocache["names"])
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_48_engine_audit_probes_watchdog_and_backup_hardening(self):
        # 1. ffprobe '0/0' avg_frame_rate falls back cleanly to r_frame_rate
        self.assertEqual(arena_core._parse_ffprobe_fps({"avg_frame_rate": "0/0", "r_frame_rate": "60/1"}), 60.0)
        self.assertEqual(arena_core._parse_ffprobe_fps({"avg_frame_rate": "24000/1001", "r_frame_rate": "24/1"}), 23.98)
        self.assertEqual(arena_core._parse_ffprobe_fps({"avg_frame_rate": "0/0", "r_frame_rate": "0/0"}), 0.0)

        # 2. GIF > 240 frames computes exact FPS and scaled duration (no 2x inflation)
        tmp = tempfile.mkdtemp(prefix="foxswarm_audit48_")
        tmp_brain = tempfile.mkdtemp(prefix="foxswarm_brain48_")
        tmp_runs = tempfile.mkdtemp(prefix="foxswarm_runs48_")
        try:
            try:
                from PIL import Image
            except Exception:
                Image = None
            if Image is not None:
                gif_p = os.path.join(tmp, "long_260.gif")
                frames = [
                    Image.new("RGB", (4, 4), ((i * 7) % 256, (i * 13) % 256, (i * 19) % 256))
                    for i in range(260)
                ]
                frames[0].save(
                    gif_p, format="GIF", save_all=True, append_images=frames[1:], duration=40, loop=0, optimize=False
                )
                aq = arena_core.probe_animated_media_assets(
                    files_touched=["long_260.gif"], work_dir=tmp, require_fluid=True
                )
                self.assertEqual(aq["checked_count"], 1)
                self.assertEqual(aq["probed"][0]["n_frames"], 260)
                self.assertAlmostEqual(aq["probed"][0]["fps"], 25.0, delta=2.0)
                self.assertGreater(aq["probed"][0]["duration_s"], 9.0)
                self.assertEqual(aq["low_fps_hits"], [])

            # 3. Canonical path dedupe, ruff --no-cache (0 .ruff_cache), and .mjs node --check syntax gate
            py_f = os.path.join(tmp, "dup.py")
            with open(py_f, "w", encoding="utf-8") as f:
                f.write("# Clean line \u2014 once\nx = 1\n")
            bad_mjs = os.path.join(tmp, "broken.mjs")
            with open(bad_mjs, "w", encoding="utf-8") as f:
                f.write("export function oops( {\n")
            pf = arena_core.run_local_preflight_probes(
                tmp,
                files_touched=["dup.py", "./dup.py", py_f, "broken.mjs"],
                active_studios=["code_strategy"],
                apply_to_workspace=True,
            )
            self.assertEqual(pf["files_checked_count"], 2, "Canonical duplicate paths must be scanned once")
            self.assertEqual(pf["disk_long_dashes"]["total_count"], 1, "Duplicate paths must not double-count dashes")
            self.assertFalse(os.path.exists(os.path.join(tmp, ".ruff_cache")), "ruff --no-cache must not create .ruff_cache")
            if arena_core._resolve_stable_node_exe():
                self.assertEqual(len(pf["static_checks"]["js_syntax_errors"]), 1)
                cap_js = arena_core.enforce_dual_caps(
                    [{"judge": "J", "score": 96, "concrete_proof_verified": True, "world_benchmark_passed": True}],
                    static_errors=pf["static_checks"],
                )[0]
                self.assertEqual(cap_js["score"], 75)
                self.assertIn("static_syntax_cap_75", cap_js["caps_applied"])

            # 4. enforce_dual_caps float/None score resilience + secret_leak_cap_75 when strict_benchmark=False
            cap_sec = arena_core.enforce_dual_caps(
                [
                    {"judge": "J1", "score": "95.4", "concrete_proof_verified": True, "world_benchmark_passed": True},
                    {"judge": "J2", "score": None, "concrete_proof_verified": True, "world_benchmark_passed": True},
                ],
                strict_proof=False,
                strict_benchmark=False,
                static_errors={"secret_hits": ["env.js (github_token)"]},
            )
            self.assertEqual(cap_sec[0]["score"], 75)
            self.assertIn("secret_leak_cap_75", cap_sec[0]["caps_applied"])
            self.assertIsNone(cap_sec[1]["score"])
            self.assertFalse(cap_sec[1]["graded"])
            rank_sec = arena_core.compute_round_ranking(cap_sec)
            self.assertEqual(rank_sec["min_score"], 75)
            self.assertEqual(rank_sec["ungraded_count"], 1)

            # 5. find_agent_transcript_file skips empty dirs & enforces min_mtime
            empty_cid = "e1112222-3333-4444-5555-666677778801"
            os.makedirs(os.path.join(tmp_brain, empty_cid), exist_ok=True)
            real_cid = "e1112222-3333-4444-5555-666677778802"
            real_dir = os.path.join(tmp_brain, real_cid, ".system_generated", "logs")
            os.makedirs(real_dir, exist_ok=True)
            real_tr = os.path.join(real_dir, "transcript.jsonl")
            with open(real_tr, "w", encoding="utf-8") as f:
                f.write('{"type":"USER_INPUT","content":"[ARENA_TAG run=run_m48 agent=stage_2_compete_1]"}\n')
            os.utime(os.path.join(tmp_brain, empty_cid), (time.time() + 100, time.time() + 100))
            hit = arena_core.find_agent_transcript_file("run_m48", "stage_2_compete_1", brain_dir=tmp_brain, max_dirs=1)
            self.assertEqual(os.path.realpath(hit), os.path.realpath(real_tr))
            self.assertIsNone(
                arena_core.find_agent_transcript_file(
                    "run_m48", "stage_2_compete_1", brain_dir=tmp_brain, min_mtime=time.time() + 500
                )
            )

            # 6. snapshot_owned_scopes_backup respects max_file_bytes & exclude_dirs
            big_f = os.path.join(tmp, "huge.bin")
            small_f = os.path.join(tmp, "small.txt")
            with open(big_f, "wb") as f:
                f.write(b"x" * 2048)
            with open(small_f, "w", encoding="utf-8") as f:
                f.write("ok\n")
            saved_cap = arena_core.snapshot_owned_scopes_backup(
                tmp, [tmp], os.path.join(tmp, "_bak48"), max_file_bytes=512
            )
            saved_names = {os.path.basename(e["src"]) for e in saved_cap}
            self.assertIn("small.txt", saved_names)
            self.assertNotIn("huge.bin", saved_names)

            # 7. E2E workflow: final approved=False when blockers remain, max_rounds=1 skips Express R3,
            #    and stateful Engineering Judge emits judge_partial + recovers cleanly on stall
            base_wf = {
                **self._sharpened_fast_fields(),
                "task": "Verify Jury approval gate and stateful stall recovery",
                "goal_title": "Audit Engine Hardening",
                "goal_subtitle": "Verify approval gate and stateful judge recovery",
                "studios": "code_strategy",
                "apply_to_workspace": False,
                "git_safety": False,
                "save_memory": False,
                "use_trajectory": False,
                "runs_dir": tmp_runs,
                "tracks": [
                    {"name": "ModA", "strategy": "Check A", "owned_scope": "a.py", "do_not_touch": "b.py", "deliverable_contract": "Ship a.py."},
                    {"name": "ModB", "strategy": "Check B", "owned_scope": "b.py", "do_not_touch": "a.py", "deliverable_contract": "Ship b.py."},
                ],
            }
            r_blk = self._run_workflow_harness(
                {**base_wf, "judges_count": 1, "max_rounds": 1},
                stub_overrides={"judge_scores": [95], "judge_blockers": ["Unresolved security defect"]},
            )
            self.assertEqual(r_blk["result"]["rounds_run"], 1, "Explicit max_rounds=1 must not trigger Express Round 3")
            self.assertFalse(r_blk["result"]["blind_audit"]["approved"], "Non-zero blockers must prevent approved=True")
            fin_ev = next(e["data"] for e in r_blk["events"] if e["type"] == "run_finished")
            self.assertFalse(fin_ev["approved"])

            r_st = self._run_workflow_harness(
                {
                    **base_wf,
                    "judges_count": 2,
                    "max_rounds": 1,
                    "agent_stall_timeout_s": 0.35,
                    "agent_hard_timeout_s": 0.85,
                    "agent_watchdog_poll_s": 0.05,
                },
                stub_overrides={"judge_scores": [96], "hang_stateful_once": True},
            )
            self.assertTrue(r_st["result"]["blind_audit"]["approved"])
            self.assertEqual(len(r_st["result"]["best_verdicts"]), 2, "Stalled stateful judge must recover via fresh stateless judge")
            j_partials = [
                e["data"]["judge_partial"]
                for e in r_st["events"]
                if e["type"] == "agent_finished" and isinstance(e.get("data", {}).get("judge_partial"), dict)
            ]
            self.assertEqual(len(j_partials), 2)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)
            shutil.rmtree(tmp_brain, ignore_errors=True)
            shutil.rmtree(tmp_runs, ignore_errors=True)

    def test_49_jury_notes_helpers_and_final_render_selection(self):
        # 1. select_final_render_artifacts: pure-code returns [], visual prioritizes video & hero over proof dumps, cap <= 3
        self.assertEqual(arena_core.select_final_render_artifacts([]), [])
        self.assertEqual(
            arena_core.select_final_render_artifacts(["app.py", "ui/app.js", "README.md", "icon.svg", "brief.pdf"]),
            [],
        )
        picked_vid = arena_core.select_final_render_artifacts([
            "out/proof_dump_01.png",
            "out/contact_sheet.png",
            "out/frame_001.png",
            "out/hero_cover.png",
            "out/launch_final.mp4",
            "out\\launch_final.mp4",
            "out/preview_lowres.mp4",
        ])
        self.assertEqual(len(picked_vid), 3)
        self.assertEqual(picked_vid[0], "out/launch_final.mp4")
        self.assertEqual(picked_vid[1], "out/hero_cover.png")

        picked_img = arena_core.select_final_render_artifacts([
            "tmp/proof_dump_01.png",
            "visual_ab/variant_a.png",
            "shots/hero_final.png",
            "shots/mobile_final.png",
            "debug/raw_02.png",
            "shots/screen_extra.webp",
        ])
        self.assertEqual(len(picked_img), 3)
        self.assertEqual(picked_img[:2], ["shots/hero_final.png", "shots/mobile_final.png"])

        picked_webm = arena_core.select_final_render_artifacts(["shots/screen.png", "exports/demo.webm"])
        self.assertEqual(picked_webm[0], "exports/demo.webm")

        # 2. load_jury_notes, mark_jury_notes_status, and format_jury_notes_block
        tmp_run = tempfile.mkdtemp(prefix="foxswarm_jn_core_")
        tmp_outside = tempfile.mkdtemp(prefix="foxswarm_jn_out_")
        try:
            self.assertEqual(arena_core.load_jury_notes(tmp_run), [])
            self.assertEqual(arena_core.mark_jury_notes_status(tmp_run, ["n1"], "seen_by_jury"), 0)
            self.assertEqual(arena_core.format_jury_notes_block([]), "")

            att_dir = os.path.join(tmp_run, "jury_attachments")
            os.makedirs(att_dir, exist_ok=True)
            att1_file = os.path.join(att_dir, "att1_frame_0014.png")
            with open(att1_file, "wb") as f:
                f.write(b"\x89PNG\r\n\x1a\n" + b"\x01" * 24)
            outside_secret = os.path.join(tmp_outside, "secret.txt")
            with open(outside_secret, "w", encoding="utf-8") as f:
                f.write("SECRET_OUTSIDE\n")

            notes_file = os.path.join(tmp_run, "jury_notes.jsonl")
            raw_lines = [
                "\ufeff" + json.dumps({
                    "id": "note_1",
                    "text": "## Make **CTA** brighter \u2014 more contrast",
                    "timecode": "00:14",
                    "attachments": [
                        {"id": "att1", "name": "frame 0014.png", "mime": "image/png", "artifact_id": "a1"},
                        {"id": "att_bad", "name": "escape.txt", "path": outside_secret},
                    ],
                    "status": "queued",
                    "created_at": "2026-12-18T12:00:00Z",
                    "custom_sidecar_field": "preserve_me",
                }),
                "{corrupt partial line",
                json.dumps({
                    "id": "note_2",
                    "text": "Already fixed item",
                    "timecode": "",
                    "attachments": [],
                    "status": "resolved",
                    "created_at": "2026-12-18T11:55:00Z",
                }),
            ]
            with open(notes_file, "w", encoding="utf-8") as f:
                f.write("\n".join(raw_lines) + "\n")

            loaded = arena_core.load_jury_notes(tmp_run)
            self.assertEqual([n["id"] for n in loaded], ["note_1", "note_2"])
            self.assertEqual(loaded[0]["status"], "queued")
            self.assertEqual(loaded[0]["timecode"], "00:14")
            self.assertFalse(arena_core.detect_long_dashes(loaded[0]["text"])["found"])
            self.assertEqual(os.path.realpath(loaded[0]["attachments"][0]["path"]), os.path.realpath(att1_file))
            self.assertTrue(loaded[0]["attachments"][0]["exists"])
            self.assertEqual(loaded[0]["attachments"][1]["path"], "", "Outside-dir traversal path must be blocked")
            self.assertFalse(loaded[0]["attachments"][1]["exists"])

            # format_jury_notes_block omits resolved notes by default, strips ##/** /dashes, includes read_file + attachment path
            block = arena_core.format_jury_notes_block(loaded)
            self.assertIn("Live Jury Notes from User", block)
            self.assertIn("note_1", block)
            self.assertIn("@ 00:14", block)
            self.assertIn("read_file", block)
            self.assertIn(os.path.realpath(att1_file), block)
            self.assertNotIn("note_2", block)
            self.assertNotIn(outside_secret, block)
            self.assertNotIn("## ", block)
            self.assertNotIn("**", block)
            self.assertFalse(arena_core.detect_long_dashes(block)["found"])
            self.assertEqual(arena_core.format_jury_notes_block([loaded[1]]), "")

            # mark_jury_notes_status: concurrency-safe append-only status_update records, preserves sidecar fields, no-op returns 0
            with self.assertRaises(ValueError):
                arena_core.mark_jury_notes_status(tmp_run, ["note_1"], "invalid_state")
            self.assertEqual(arena_core.mark_jury_notes_status(tmp_run, ["note_1"], "seen_by_jury"), 1)
            self.assertEqual(arena_core.mark_jury_notes_status(tmp_run, "note_1", "seen_by_jury"), 0)
            self.assertEqual(arena_core.mark_jury_notes_status(tmp_run, ["note_1"], "applying"), 1)
            self.assertEqual(arena_core.mark_jury_notes_status(tmp_run, ["note_1"], "resolved"), 1)

            with open(notes_file, "r", encoding="utf-8-sig") as f:
                valid_objs = []
                for ln in f:
                    s = ln.strip()
                    if not s:
                        continue
                    try:
                        valid_objs.append(json.loads(s))
                    except ValueError:
                        continue
            orig_n1 = next(r for r in valid_objs if r.get("id") == "note_1" and r.get("type") != "status_update")
            self.assertEqual(orig_n1["custom_sidecar_field"], "preserve_me")
            status_updates = [r for r in valid_objs if r.get("id") == "note_1" and r.get("type") == "status_update"]
            self.assertEqual([r["status"] for r in status_updates], ["seen_by_jury", "applying", "resolved"])
            loaded_after = arena_core.load_jury_notes(tmp_run)
            n1_loaded = next(r for r in loaded_after if r["id"] == "note_1")
            self.assertEqual(n1_loaded["status"], "resolved")
            self.assertEqual(n1_loaded["timecode"], "00:14")
        finally:
            shutil.rmtree(tmp_run, ignore_errors=True)
            shutil.rmtree(tmp_outside, ignore_errors=True)

    def test_50_workflow_final_render_ready_jury_notes_and_mid_fix_pickup(self):
        tmp_ws = tempfile.mkdtemp(prefix="foxswarm_jn_wf_ws_")
        tmp_runs = tempfile.mkdtemp(prefix="foxswarm_jn_wf_runs_")
        orig_cwd = os.getcwd()
        try:
            # A. Pure-code run must NEVER emit final_render_ready and must include pre-render jury_notes.jsonl check
            os.chdir(tmp_ws)
            r_code = self._run_workflow_harness(
                {
                    **self._sharpened_fast_fields(),
                    "task": "Refactor Python backend parser cleanly",
                    "goal_title": "Backend Parser Refactor",
                    "goal_subtitle": "Pure code run with zero visual deliverables",
                    "studios": "code_strategy",
                    "apply_to_workspace": False,
                    "git_safety": False,
                    "save_memory": False,
                    "use_trajectory": False,
                    "judges_count": 1,
                    "max_rounds": 1,
                    "runs_dir": tmp_runs,
                    "tracks": [
                        {"name": "Parser", "strategy": "Clean parser", "owned_scope": "parser.py", "deliverable_contract": "Ship parser."},
                        {"name": "Tests", "strategy": "Unit tests", "owned_scope": "test_parser.py", "deliverable_contract": "Ship tests."},
                    ],
                },
                stub_overrides={"judge_scores": [96]},
            )
            self.assertEqual([e for e in r_code["events"] if e["type"] == "final_render_ready"], [])
            self.assertEqual(r_code["result"]["final_render_artifacts"], [])
            lead_code = next(c for c in r_code["calls"] if c["key"].startswith("stage_2_synth"))
            self.assertIn("jury_notes.jsonl", lead_code["prompt"])
            self.assertIn("read_file", lead_code["prompt"])

            # B. Visual run (strict_world_benchmark=True): Champion emits final_render_ready (hero prioritized, <= 3),
            #    pre-R1 note marked seen_by_jury, mid-R1 queued note holds approval past max_rounds=1,
            #    Improver marks applying + refreshes render, R2 verifies (KEEP on 96 == 96 tie) & marks resolved.
            out_dir = os.path.join(tmp_ws, "out")
            os.makedirs(out_dir, exist_ok=True)
            hero_path = os.path.join(out_dir, "hero_final.png")
            mobile_path = os.path.join(out_dir, "mobile_final.png")
            proof1_path = os.path.join(out_dir, "proof_dump_01.png")
            proof2_path = os.path.join(out_dir, "proof_dump_02.png")
            frame1_path = os.path.join(out_dir, "frame_001.png")
            for p, payload in (
                (hero_path, b"\x89PNG\r\n\x1a\n" + b"\x01" * 48),
                (mobile_path, b"\x89PNG\r\n\x1a\n" + b"\x05" * 48),
                (proof1_path, b"\x89PNG\r\n\x1a\n" + b"\x02" * 48),
                (proof2_path, b"\x89PNG\r\n\x1a\n" + b"\x03" * 48),
                (frame1_path, b"\x89PNG\r\n\x1a\n" + b"\x04" * 48),
            ):
                with open(p, "wb") as f:
                    f.write(payload)

            observed = {"r1_pre_status": None, "r2_statuses": None, "mid_injected": False, "att1": "", "att2": ""}

            def _on_stage_reply(key, _role, rid, rep):
                rdir = os.path.join(tmp_runs, rid)
                att_dir = os.path.join(rdir, "jury_attachments")
                os.makedirs(att_dir, exist_ok=True)
                if key.startswith("stage_2_synth"):
                    rep["rendered_artifacts"] = [proof1_path, frame1_path, mobile_path, hero_path, proof2_path]
                    att1 = os.path.join(att_dir, "att1_frame_0014.png")
                    with open(att1, "wb") as f:
                        f.write(b"\x89PNG\r\n\x1a\n" + b"\x10" * 32)
                    observed["att1"] = os.path.realpath(att1)
                    with open(os.path.join(rdir, "jury_notes.jsonl"), "w", encoding="utf-8") as f:
                        f.write(json.dumps({
                            "id": "note_pre",
                            "text": "Tighten headline kerning on hero intro",
                            "timecode": "00:14",
                            "attachments": [{"id": "att1", "name": "frame_0014.png", "mime": "image/png", "artifact_id": "a1"}],
                            "status": "queued",
                            "created_at": "2026-12-18T12:01:00Z",
                        }) + "\n")
                elif key.startswith("stage_3_r1_improve"):
                    with open(hero_path, "wb") as f:
                        f.write(b"\x89PNG\r\n\x1a\n" + b"\xfe" * 96)
                    rep["rendered_artifacts"] = [hero_path, mobile_path]

            def _on_judge(key, _role, rid, _judge_rep):
                rdir = os.path.join(tmp_runs, rid)
                notes_now = {n["id"]: n["status"] for n in arena_core.load_jury_notes(rdir)}
                if key.startswith("stage_3_r1_judge"):
                    observed["r1_pre_status"] = notes_now.get("note_pre")
                    if not observed["mid_injected"]:
                        observed["mid_injected"] = True
                        att2 = os.path.join(rdir, "jury_attachments", "att2_ref.png")
                        with open(att2, "wb") as f:
                            f.write(b"\x89PNG\r\n\x1a\n" + b"\x20" * 32)
                        observed["att2"] = os.path.realpath(att2)
                        with open(os.path.join(rdir, "jury_notes.jsonl"), "a", encoding="utf-8") as f:
                            f.write(json.dumps({
                                "id": "note_mid",
                                "text": "Boost CTA contrast in dark footer",
                                "timecode": "00:28",
                                "attachments": [{"id": "att2", "name": "ref.png", "mime": "image/png", "artifact_id": "a2"}],
                                "status": "queued",
                                "created_at": "2026-12-18T12:02:00Z",
                            }) + "\n")
                elif key.startswith("stage_3_r2_judge"):
                    observed["r2_statuses"] = dict(notes_now)

            r_vis = self._run_workflow_harness(
                {
                    **self._sharpened_fast_fields(),
                    "task": "Produce hero UI screens and responsive footer preview",
                    "goal_title": "Hero UI & Responsive Preview",
                    "goal_subtitle": "Verify final_render_ready and mid-round jury note pickup",
                    "studios": "apps_web_ui",
                    "apply_to_workspace": False,
                    "git_safety": False,
                    "save_memory": False,
                    "use_trajectory": False,
                    "judges_count": 2,
                    "max_rounds": 1,
                    "runs_dir": tmp_runs,
                    "tracks": [
                        {"name": "Hero", "strategy": "Build hero view", "owned_scope": "ui/hero.tsx", "deliverable_contract": "Build hero."},
                        {"name": "Footer", "strategy": "Build CTA footer", "owned_scope": "ui/footer.tsx", "deliverable_contract": "Build footer."},
                    ],
                },
                stub_overrides={
                    "judge_scores": [96, 96],
                    "on_stage_reply": _on_stage_reply,
                    "on_judge": _on_judge,
                },
            )

            # 1. final_render_ready emitted twice with bumped revision & prioritized <= 3 deliverables
            fr_evs = [e["data"] for e in r_vis["events"] if e["type"] == "final_render_ready"]
            self.assertEqual(len(fr_evs), 2, f"Expected 2 final_render_ready events (Champion + Improver), got {fr_evs}")
            self.assertEqual(fr_evs[0]["kind"], "image")
            self.assertEqual(len(fr_evs[0]["artifacts"]), 3)
            self.assertEqual(os.path.realpath(fr_evs[0]["artifacts"][0]), os.path.realpath(hero_path))
            self.assertEqual(os.path.realpath(fr_evs[0]["artifacts"][1]), os.path.realpath(mobile_path))
            self.assertNotEqual(fr_evs[0]["revision"], fr_evs[1]["revision"])
            self.assertEqual(fr_evs[1]["stage_id"], "stage_3_r1_improve")

            # 2. Pre-R1 note transitioned queued -> seen_by_jury and injected into BOTH R1 judges with read_file + attachment path
            self.assertEqual(observed["r1_pre_status"], "seen_by_jury")
            r1_judges = [c for c in r_vis["calls"] if c["key"].startswith("stage_3_r1_judge")]
            self.assertEqual(len(r1_judges), 2)
            for jc in r1_judges:
                self.assertIn("Tighten headline kerning on hero intro", jc["prompt"])
                self.assertIn("@ 00:14", jc["prompt"])
                self.assertIn(observed["att1"], jc["prompt"])
                self.assertIn("read_file", jc["prompt"])
                self.assertNotIn("## ", jc["prompt"])
                self.assertFalse(arena_core.detect_long_dashes(jc["prompt"])["found"])

            # 3. Mid-R1 queued note prevented premature approval & ran targeted fix pass
            hold_evs = [e["data"] for e in r_vis["events"] if e["type"] == "jury_notes_hold_approval"]
            self.assertEqual(len(hold_evs), 1)
            self.assertEqual(hold_evs[0]["note_ids"], ["note_mid"])
            self.assertEqual(r_vis["result"]["rounds_run"], 2)

            # 4. Improver received BOTH notes + attachment paths + mandatory read_file + pre-render jury_notes.jsonl check
            imp_call = next(c for c in r_vis["calls"] if c["key"].startswith("stage_3_r1_improve"))
            self.assertIn("TARGETED_JURY_FIX", imp_call["prompt"])
            self.assertIn("Tighten headline kerning on hero intro", imp_call["prompt"])
            self.assertIn("Boost CTA contrast in dark footer", imp_call["prompt"])
            self.assertIn("@ 00:28", imp_call["prompt"])
            self.assertIn(observed["att1"], imp_call["prompt"])
            self.assertIn(observed["att2"], imp_call["prompt"])
            self.assertIn("jury_notes.jsonl", imp_call["prompt"])
            self.assertIn("read_file", imp_call["prompt"])
            self.assertNotIn("## ", imp_call["prompt"])
            self.assertFalse(arena_core.detect_long_dashes(imp_call["prompt"])["found"])

            # 5. Round 2 saw both notes as 'applying', KEPT the 96 == 96 tie, approved, and marked both notes 'resolved'
            self.assertEqual(observed["r2_statuses"], {"note_pre": "applying", "note_mid": "applying"})
            self.assertEqual(r_vis["result"]["experiment_log"][1]["decision"], "KEEP")
            self.assertTrue(r_vis["result"]["blind_audit"]["approved"])
            final_notes = {n["id"]: n["status"] for n in arena_core.load_jury_notes(r_vis["run_dir"])}
            self.assertEqual(final_notes, {"note_pre": "resolved", "note_mid": "resolved"})
            res_evs = [e["data"] for e in r_vis["events"] if e["type"] == "jury_notes_resolved"]
            self.assertEqual(len(res_evs), 1)
            self.assertEqual(set(res_evs[0]["note_ids"]), {"note_pre", "note_mid"})

            # C. Video deliverable emits final_render_ready with kind='video' and .mp4 prioritized over PNGs
            mp4_path = os.path.join(out_dir, "launch_final.mp4")
            with open(mp4_path, "wb") as f:
                f.write(b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 64)
            r_vid = self._run_workflow_harness(
                {
                    **self._sharpened_fast_fields(),
                    "task": "Produce 60fps product launch video",
                    "goal_title": "Launch Video Deliverable",
                    "goal_subtitle": "Emit video kind in final_render_ready",
                    "studios": "video_motion",
                    "apply_to_workspace": False,
                    "strict_world_benchmark": False,
                    "git_safety": False,
                    "save_memory": False,
                    "use_trajectory": False,
                    "judges_count": 1,
                    "max_rounds": 1,
                    "runs_dir": tmp_runs,
                    "tracks": [
                        {"name": "Hook", "strategy": "Hero intro", "owned_scope": "scenes/hook.tsx", "deliverable_contract": "Build hook."},
                        {"name": "Outro", "strategy": "CTA outro", "owned_scope": "scenes/outro.tsx", "deliverable_contract": "Build outro."},
                    ],
                },
                stub_overrides={
                    "judge_scores": [96],
                    "on_stage_reply": lambda k, _r, _rid, rep: rep.update({"rendered_artifacts": [proof1_path, hero_path, mp4_path]}) if k.startswith("stage_2_synth") else None,
                },
            )
            vid_fr = [e["data"] for e in r_vid["events"] if e["type"] == "final_render_ready"]
            self.assertEqual(len(vid_fr), 1)
            self.assertEqual(vid_fr[0]["kind"], "video")
            self.assertEqual(os.path.realpath(vid_fr[0]["primary_path"]), os.path.realpath(mp4_path))
            self.assertEqual(os.path.realpath(vid_fr[0]["artifacts"][0]), os.path.realpath(mp4_path))
        finally:
            os.chdir(orig_cwd)
            shutil.rmtree(tmp_ws, ignore_errors=True)
            shutil.rmtree(tmp_runs, ignore_errors=True)

    def test_51_focused_single_specialist_mode_and_bypass(self):
        blend = arena_core.detect_and_blend_studios("Fix auth cache TTL", ARENA_ROOT, self.profiles, explicit_studios="code_strategy")

        # 1. resolve_execution_mode: explicit focused + auto 1-track, preserving >= 2 tracks unchanged
        for apply_ws in (True, False):
            r_exp = arena_core.resolve_execution_mode("Fix bug", blend, apply_ws, 3, git_enabled=True, requested_mode="focused")
            self.assertEqual((r_exp["mode"], r_exp["effective_workspace"], r_exp["reason"]), ("focused", "inherit", "explicit_focused"))
            r_one = arena_core.resolve_execution_mode("Fix bug", blend, apply_ws, 1, git_enabled=True, requested_mode="auto")
            self.assertEqual((r_one["mode"], r_one["effective_workspace"], r_one["reason"]), ("focused", "inherit", "auto_single_track_focused"))
        self.assertEqual(arena_core.resolve_execution_mode("Fix bug", blend, True, 2, git_enabled=True)["mode"], "compete")
        self.assertEqual(arena_core.resolve_execution_mode("Build 8 mods", blend, True, 8, git_enabled=True)["mode"], "parallel_builders")
        self.assertEqual(arena_core.resolve_execution_mode("Fix bug", blend, True, None, git_enabled=True)["mode"], "compete")
        self.assertEqual(arena_core.resolve_execution_mode("Fix bug", blend, True, 1, requested_mode="compete")["mode"], "compete")

        # 2. plan_adaptive_swarm(explicit_agents=1) + build_fast_start_director_pack 1-track focused
        p1 = arena_core.plan_adaptive_swarm("Fix parser edge case", blend, explicit_agents=1)
        self.assertEqual((p1["competitors"], p1["judges_count"], p1["allow_director_scaling"]), (1, 2, False))
        one_track = [{
            "name": "Cache TTL Fix",
            "strategy": "Enforce monotonic TTL eviction inside CacheStore.get()",
            "owned_scope": "src/cache.py, tests/test_cache.py",
            "do_not_touch": "src/api.py",
            "deliverable_contract": "Patch CacheStore.get() in src/cache.py and add expiry unit tests in tests/test_cache.py.",
        }]
        pack_auto = arena_core.build_fast_start_director_pack("Fix TTL in src/cache.py", "Cache TTL Fix", "Single focused fix", one_track, studio_blend=blend, execution_mode="auto")
        self.assertEqual((pack_auto["execution_mode"], len(pack_auto["angles"])), ("focused", 1))
        self.assertFalse(arena_core.detect_long_dashes(json.dumps(pack_auto))["found"])
        pack_exp = arena_core.build_fast_start_director_pack("Fix TTL", tracks=one_track, studio_blend=blend, execution_mode="focused")
        self.assertEqual(pack_exp["execution_mode"], "focused")

        # 3. Sharpening guard (canonical + alias): accepts crisp 1-track, rejects vague 1-track
        self.assertIs(arena_core.is_brief_already_sharpened, arena_core.is_request_already_sharpened)
        crisp_full = arena_core.is_request_already_sharpened(
            "Fix cache TTL",
            sharpened_task="Enforce monotonic TTL expiration in src/cache.py CacheStore.get() and cover boundary cases in tests/test_cache.py.",
            must_haves=["Evict entries older than ttl_s in CacheStore.get()"],
            verification_checks=["python -m unittest tests/test_cache.py exits 0"],
            tracks=one_track,
            execution_mode="focused",
        )
        self.assertTrue(crisp_full["sharpened"])
        crisp_direct = arena_core.is_request_already_sharpened(
            "Patch TTL expiration in src/cache.py CacheStore.get()",
            verification_checks=["python -m unittest tests/test_cache.py exits 0"],
            tracks=one_track,
            execution_mode="auto",
        )
        self.assertTrue(crisp_direct["sharpened"])
        for bad_kwargs in (
            {"raw_task": "Please make the UI nicer", "tracks": one_track, "verification_checks": ["python -m unittest exits 0"]},
            {"raw_task": "Fix cache bug", "tracks": [{"name": "Fix", "strategy": "Make it better", "owned_scope": "src/cache.py", "deliverable_contract": "Make it nicer and cleaner overall"}], "verification_checks": ["python -m unittest exits 0"]},
            {"raw_task": "Fix cache bug", "tracks": [{"name": "Fix", "strategy": "Fix TTL check in src/cache.py", "owned_scope": "*", "deliverable_contract": "Patch CacheStore.get() in src/cache.py with tests."}], "verification_checks": ["python -m unittest exits 0"]},
            {"raw_task": "Fix cache bug", "tracks": one_track, "verification_checks": ["verify everything works"]},
            {"raw_task": "Fix cache bug", "tracks": [{"name": "Fix", "strategy": "Fix cache", "owned_scope": "", "deliverable_contract": ""}], "verification_checks": ["python -m unittest exits 0"]},
        ):
            self.assertFalse(arena_core.is_request_already_sharpened(**bad_kwargs)["sharpened"], f"Expected rejection for {bad_kwargs}")

        # 4. E2E Workflow Focused Bypass: direct disk write, tracks/track_1.md + champion_r1.md,
        #    skips stage_2_semi & stage_2_synth, emits final_render_ready, default 2 judges, Stage 4 Improver
        tmp_ws = tempfile.mkdtemp(prefix="foxswarm_focus_ws_")
        tmp_runs = tempfile.mkdtemp(prefix="foxswarm_focus_runs_")
        orig_cwd = os.getcwd()
        try:
            target_py = os.path.join(tmp_ws, "target.py")
            preview_png = os.path.join(tmp_ws, "preview_final.png")
            with open(target_py, "w", encoding="utf-8") as f:
                f.write("VAL = 1\n")
            with open(preview_png, "wb") as f:
                f.write(b"\x89PNG\r\n\x1a\n" + b"\x07" * 48)

            def _on_focused_reply(key, _role, _rid, rep):
                if key.startswith("stage_2_compete"):
                    with open(target_py, "w", encoding="utf-8") as f:
                        f.write("VAL = 2\n")
                    rep["files_touched"] = ["target.py"]
                    rep["rendered_artifacts"] = [preview_png]
                    rep["self_checks_run"] = ["python -m py_compile target.py exited 0"]
                elif "improve" in key:
                    with open(target_py, "w", encoding="utf-8") as f:
                        f.write("VAL = 3\n")
                    rep["files_touched"] = ["target.py"]
                    rep["rendered_artifacts"] = [preview_png]
                    rep["self_checks_run"] = ["python -m py_compile target.py exited 0"]

            os.chdir(tmp_ws)
            focused_tracks = [{
                "name": "Target Fix",
                "strategy": "Update VAL constant in target.py and render visual preview_final.png",
                "owned_scope": "target.py",
                "do_not_touch": "README.md",
                "deliverable_contract": "Update target.py cleanly, verify syntax with py_compile, and attach preview_final.png.",
            }]
            r_foc = self._run_workflow_harness(
                {
                    **self._sharpened_fast_fields(),
                    "task": "Update target.py cleanly in focused mode",
                    "goal_title": "Focused Specialist Mode",
                    "goal_subtitle": "Single specialist plus independent 2-judge Jury",
                    "studios": "apps_web_ui",
                    "apply_to_workspace": True,
                    "git_safety": False,
                    "backup_safety": True,
                    "save_memory": False,
                    "use_trajectory": False,
                    "max_rounds": 2,
                    "runs_dir": tmp_runs,
                    "tracks": focused_tracks,
                },
                stub_overrides={
                    "solution": "FOCUSED_LOSSLESS_SENTINEL: updated target.py directly on disk.",
                    "judge_scores": [84, 96],
                    "on_stage_reply": _on_focused_reply,
                },
            )
            keys_f = [c["key"] for c in r_foc["calls"]]
            self.assertEqual(r_foc["result"]["execution_mode"], "focused")
            self.assertTrue(r_foc["result"]["fast_start"])
            self.assertEqual(r_foc["result"]["competitors_requested"], 1)
            self.assertEqual(r_foc["result"]["judges_panel_size"], 2)
            self.assertEqual(r_foc["result"]["effective_workspace"], "inherit")
            self.assertFalse(any(k.startswith("stage_1_director") for k in keys_f))
            self.assertEqual(sum(1 for k in keys_f if k.startswith("stage_2_compete")), 1)
            self.assertFalse(any(k.startswith("stage_2_semi") for k in keys_f))
            self.assertFalse(any(k.startswith("stage_2_synth") for k in keys_f))
            self.assertFalse(any(e["type"] == "phase_started" and e["data"].get("stage_id") == "stage_2_synth" for e in r_foc["events"]))
            self.assertEqual(sum(1 for k in keys_f if k.startswith("stage_3_r1_judge")), 2)
            self.assertEqual(sum(1 for k in keys_f if k.startswith("stage_3_r1_improve")), 1)
            self.assertEqual(r_foc["result"]["rounds_run"], 2)
            self.assertTrue(r_foc["result"]["blind_audit"]["approved"])
            spec_call = next(c for c in r_foc["calls"] if c["key"].startswith("stage_2_compete"))
            self.assertIn("FOCUSED DIRECT DISK WRITE MODE", spec_call["prompt"])
            self.assertNotIn("do NOT edit shared workspace files concurrently", spec_call["prompt"])
            track1_p = os.path.join(r_foc["run_dir"], "tracks", "track_1.md")
            champ1_p = os.path.join(r_foc["run_dir"], "tracks", "champion_r1.md")
            self.assertTrue(os.path.isfile(track1_p))
            self.assertTrue(os.path.isfile(champ1_p))
            for p in (track1_p, champ1_p):
                with open(p, encoding="utf-8") as f:
                    self.assertIn("FOCUSED_LOSSLESS_SENTINEL", f.read())
            self.assertTrue(
                any(os.path.basename(e.get("src", "")) == "target.py" for e in (r_foc["state"].get("pre_run_nongit_backup") or []))
            )
            self.assertFalse(
                os.path.isdir(os.path.join(r_foc["run_dir"], "backups")),
                "backups/ must be pruned on approved done runs",
            )
            fr_evs = [e["data"] for e in r_foc["events"] if e["type"] == "final_render_ready"]
            self.assertGreaterEqual(len(fr_evs), 1)
            self.assertEqual(os.path.realpath(fr_evs[0]["primary_path"]), os.path.realpath(preview_png))

            # 5. Caller explicit judges_count=1 override + explicit execution_mode='focused' without tracks
            r_ovr = self._run_workflow_harness(
                {
                    **self._sharpened_fast_fields(),
                    "task": "Single focused check with 1 judge override",
                    "studios": "code_strategy",
                    "apply_to_workspace": False,
                    "git_safety": False,
                    "save_memory": False,
                    "use_trajectory": False,
                    "judges_count": 1,
                    "max_rounds": 1,
                    "execution_mode": "focused",
                    "runs_dir": tmp_runs,
                    "tracks": focused_tracks,
                },
                stub_overrides={"judge_scores": [96]},
            )
            self.assertEqual((r_ovr["result"]["execution_mode"], r_ovr["result"]["judges_panel_size"]), ("focused", 1))
            self.assertFalse(any(c["key"].startswith("stage_2_synth") for c in r_ovr["calls"]))

            r_notrk = self._run_workflow_harness(
                {
                    "task": "Fix edge case in parser cleanly",
                    "studios": "code_strategy",
                    "execution_mode": "focused",
                    "enable_grounding": False,
                    "apply_to_workspace": False,
                    "git_safety": False,
                    "save_memory": False,
                    "use_trajectory": False,
                    "max_rounds": 1,
                    "runs_dir": tmp_runs,
                },
                stub_overrides={"judge_scores": [96]},
            )
            self.assertEqual((r_notrk["result"]["execution_mode"], r_notrk["result"]["competitors_requested"], r_notrk["result"]["judges_panel_size"]), ("focused", 1, 2))
            self.assertTrue(any(c["key"].startswith("stage_1_director") for c in r_notrk["calls"]))
            self.assertFalse(any(c["key"].startswith("stage_2_synth") for c in r_notrk["calls"]))
        finally:
            os.chdir(orig_cwd)
            shutil.rmtree(tmp_ws, ignore_errors=True)
            shutil.rmtree(tmp_runs, ignore_errors=True)

    def test_52_engine_audit_watchdog_prompts_focused_and_reliability(self):
        # 1. Watchdog initial-think grace, heavy-media judge, Focused boost, override parity
        t_j = arena_core.resolve_agent_timeouts("stage_3_r1_judge", ["apps_web_ui"])
        t_jv = arena_core.resolve_agent_timeouts("stage_3_r1_judge", ["video_motion"])
        t_c = arena_core.resolve_agent_timeouts("stage_2_compete", ["apps_web_ui"])
        t_f = arena_core.resolve_agent_timeouts("stage_2_compete", ["apps_web_ui"], is_focused=True)
        self.assertGreater(t_j["initial_think_timeout_s"], t_j["stall_timeout_s"])
        self.assertGreater(t_jv["stall_timeout_s"], t_j["stall_timeout_s"])
        self.assertGreater(t_f["stall_timeout_s"], t_c["stall_timeout_s"])
        t_ov = arena_core.resolve_agent_timeouts("stage_2_compete", stall_override=0.25, hard_override=0.5)
        self.assertEqual(t_ov["initial_think_timeout_s"], 0.25)

        # 2. RAM wave override safety, word-boundary animation task check, 18-track ultra-dense index
        self.assertEqual(arena_core.compute_optimal_wave_size(12, False, 4.0, override=""), 12)
        self.assertEqual(arena_core.compute_optimal_wave_size(12, False, 4.0, override="bad"), 12)
        self.assertFalse(arena_core.is_animation_quality_task("Build a promotion banner gift card page"))
        self.assertTrue(arena_core.is_animation_quality_task("Build a fluid 60fps sprite animation"))
        entries_18 = [
            {"index": i, "angle_name": f"Mod {i}", "summary": "Implemented module cleanly." * 3, "key_decisions": ["D1", "D2"], "file_path": f"/tmp/tracks/track_{i}.md", "char_count": 420}
            for i in range(1, 19)
        ]
        idx_18 = arena_core.format_track_index_for_prompt(entries_18, heading_prefix="Builder Report")
        self.assertLess(len(idx_18.encode("utf-8")), 4200)
        self.assertIn("track_18.md", idx_18)
        self.assertNotIn("Key decisions:", idx_18)

        # 3. Transcript tag cache invalidation + transcript_full.jsonl progress + anonymous jury note ID sync
        tmp_brain = tempfile.mkdtemp(prefix="foxswarm_t52_brain_")
        tmp_run = tempfile.mkdtemp(prefix="foxswarm_t52_run_")
        tmp_ws = tempfile.mkdtemp(prefix="foxswarm_t52_ws_")
        tmp_runs = tempfile.mkdtemp(prefix="foxswarm_t52_runs_")
        orig_cwd = os.getcwd()
        try:
            cid = "c1112222-3333-4444-5555-666677778899"
            tr_dir = os.path.join(tmp_brain, cid, ".system_generated", "logs")
            os.makedirs(tr_dir, exist_ok=True)
            tr_p = os.path.join(tr_dir, "transcript.jsonl")
            full_p = os.path.join(tr_dir, "transcript_full.jsonl")
            with open(tr_p, "w", encoding="utf-8") as f:
                f.write('{"type":"USER_INPUT","content":"[ARENA_TAG run=r52 agent=a1]"}\n')
            self.assertEqual(os.path.realpath(arena_core.find_agent_transcript_file("r52", "a1", brain_dir=tmp_brain)), os.path.realpath(tr_p))
            s1 = arena_core.read_transcript_progress_signature(tr_p)
            with open(full_p, "w", encoding="utf-8") as f:
                f.write('{"type":"PLANNER_RESPONSE","content":"step"}\n')
            self.assertNotEqual(s1, arena_core.read_transcript_progress_signature(tr_p))

            with open(os.path.join(tmp_run, "jury_notes.jsonl"), "w", encoding="utf-8") as f:
                f.write(json.dumps({"text": "Fix header contrast", "status": "queued"}) + "\n")
            loaded = arena_core.load_jury_notes(tmp_run)
            self.assertEqual(loaded[0]["id"], "note_1")
            self.assertEqual(arena_core.mark_jury_notes_status(tmp_run, ["note_1"], "resolved"), 1)
            self.assertEqual(arena_core.load_jury_notes(tmp_run)[0]["status"], "resolved")
            self.assertIn("blocking issue", arena_core.format_jury_notes_block([{"id": "n1", "text": "Fix", "status": "queued"}]).lower())

            # 4. E2E Focused Mode: scoped non-Git backup, zero prompt contradictions, Round 2 scope + DISCARD render refresh
            target_py = os.path.join(tmp_ws, "target.py")
            untouched_py = os.path.join(tmp_ws, "untouched.py")
            hero_png = os.path.join(tmp_ws, "hero_final.png")
            with open(target_py, "w", encoding="utf-8") as f:
                f.write("V = 1\n")
            with open(untouched_py, "w", encoding="utf-8") as f:
                f.write("U = 1\n")
            with open(hero_png, "wb") as f:
                f.write(b"\x89PNG\r\n\x1a\n" + b"\x01" * 32)

            def _on_rep(key, _role, _rid, rep):
                if key.startswith("stage_2_compete"):
                    rep["files_touched"] = ["target.py"]
                    rep["rendered_artifacts"] = [hero_png]
                elif "improve" in key:
                    with open(hero_png, "wb") as f:
                        f.write(b"\x89PNG\r\n\x1a\n" + b"\x99" * 96)
                    rep["files_touched"] = ["target.py"]
                    rep["rendered_artifacts"] = [hero_png]

            os.chdir(tmp_ws)
            r = self._run_workflow_harness(
                {
                    **self._sharpened_fast_fields(),
                    "task": "Update target.py in focused mode cleanly",
                    "studios": "apps_web_ui",
                    "apply_to_workspace": True,
                    "git_safety": False,
                    "backup_safety": True,
                    "save_memory": False,
                    "use_trajectory": False,
                    "max_rounds": 2,
                    "runs_dir": tmp_runs,
                    "tracks": [{"name": "Target", "strategy": "Update target.py", "owned_scope": "target.py, hero_final.png", "do_not_touch": "untouched.py", "deliverable_contract": "Update target.py and hero_final.png."}],
                },
                stub_overrides={"judge_scores": [88, 70], "on_stage_reply": _on_rep},
            )
            self.assertFalse(r["result"]["visual_ab_enabled"])
            self.assertTrue(os.path.isdir(os.path.join(r["run_dir"], "backups", "pre_run_focused")))
            self.assertFalse(os.path.isfile(os.path.join(r["run_dir"], "backups", "pre_run_focused", "untouched.py")))
            spec_c = next(c for c in r["calls"] if c["key"].startswith("stage_2_compete"))
            imp_c = next(c for c in r["calls"] if c["key"].startswith("stage_3_r1_improve"))
            tech_sys = next(c for c in r["calls"] if c["key"] == "stage_3_tech_judge")
            bench_c = next(c for c in r["calls"] if c["key"].startswith("stage_3_r1_judge") and "Benchmark" in c["role"])
            self.assertIn("sole specialist", spec_c["prompt"])
            self.assertNotIn("concurrent workers", spec_c["prompt"])
            self.assertIn("Do not touch: untouched.py", imp_c["prompt"])
            self.assertIn("world_benchmark_passed", tech_sys["prompt"])
            self.assertIn("concrete_proof_verified", bench_c["prompt"])
            fr_evs = [e["data"] for e in r["events"] if e["type"] == "final_render_ready"]
            self.assertTrue(any(ev.get("stage_id") == "stage_3_r2_rollback" for ev in fr_evs))
        finally:
            os.chdir(orig_cwd)
            for d in (tmp_brain, tmp_run, tmp_ws, tmp_runs):
                shutil.rmtree(d, ignore_errors=True)



    def test_53_incremental_preflight_cache_and_shared_transcript_poller(self):
        tmp_ws = tempfile.mkdtemp(prefix="foxswarm_t53_ws_")
        tmp_runs = tempfile.mkdtemp(prefix="foxswarm_t53_runs_")
        tmp_brain = tempfile.mkdtemp(prefix="foxswarm_t53_brain_")
        orig_cwd, orig_sub, orig_which = os.getcwd(), arena_core.run_subprocess_bounded, shutil.which
        orig_node, orig_scandir, orig_batch = arena_core._resolve_stable_node_exe, os.scandir, arena_core.scan_agent_transcripts_batch
        orig_rt = arena_core.detect_local_runtime_paths
        try:
            # 1. Incremental probe_cache: hit on unchanged, invalidate on edit/HTML dep/prior failure, None backward-compat
            files_map = {
                "clean.py": "def ok(x):\n    return x + 1\n",
                "clean.mjs": "export const OK = 1;\n",
                "clean.json": '{"ok": true}\n',
                "app.js": "window.__ok = 1;\n",
                "index.html": '<!doctype html><script src="app.js"></script><p>ok</p>\n',
                "broken.py": "def broken(:\n    pass\n",
                "bad.mjs": "export function broken( {\n",
            }
            for fn, txt in files_map.items():
                with open(os.path.join(tmp_ws, fn), "w", encoding="utf-8") as f:
                    f.write(txt)
            with open(os.path.join(tmp_ws, "clip.mp4"), "wb") as f:
                f.write(b"\x00\x00\x00\x18ftypmp42" + b"\x01" * 32)
            with open(os.path.join(tmp_ws, "bad_clip.mp4"), "wb") as f:
                f.write(b"CORRUPT")
            has_pil = False
            try:
                from PIL import Image
                f24 = [Image.new("RGBA", (16, 16), (0, (i * 10) % 255, 200, 255)) for i in range(24)]
                f24[0].save(os.path.join(tmp_ws, "fluid.webp"), format="WEBP", save_all=True, append_images=f24[1:], duration=42, loop=0)
                f4 = [Image.new("RGBA", (16, 16), (255, i * 50, 0, 255)) for i in range(4)]
                f4[0].save(os.path.join(tmp_ws, "choppy.webp"), format="WEBP", save_all=True, append_images=f4[1:], duration=260, loop=0)
                has_pil = True
            except Exception:
                pass

            sub_calls = {"ruff": 0, "node": 0, "web": 0, "ffprobe": 0, "ffmpeg": 0}
            shutil.which = lambda n: f"fake_{n}" if n in ("ruff", "ffprobe", "ffmpeg") else orig_which(n)
            arena_core._resolve_stable_node_exe = lambda: "fake_node"
            arena_core.detect_local_runtime_paths = lambda: {"python": sys.executable, "python_playwright": True}

            def _fake_sub(cmd, **kw):
                exe = str(cmd[0])
                if exe == "fake_ruff":
                    sub_calls["ruff"] += 1
                    bads = [c for c in cmd[5:] if os.path.basename(c) == "broken.py"]
                    return subprocess.CompletedProcess(cmd, 1, f"{bads[0]}:1:12: E999 SyntaxError\n", "") if bads else subprocess.CompletedProcess(cmd, 0, "", "")
                if exe == "fake_node":
                    sub_calls["node"] += 1
                    with open(cmd[-1], encoding="utf-8") as _nf:
                        txt = _nf.read()
                    return subprocess.CompletedProcess(cmd, 1, "", "SyntaxError") if ("broken(" in txt or "SYNTAX_ERR(" in txt) else subprocess.CompletedProcess(cmd, 0, "", "")
                if "-c" in cmd and "sync_playwright" in str(cmd[-1]):
                    sub_calls["web"] += 1
                    pl = json.loads(kw.get("input_data") or "{}")
                    vps = {"420px": {"scroll_width": 420, "inner_width": 420, "overflow_px": 0, "has_overflow": False}, "1280px": {"scroll_width": 1280, "inner_width": 1280, "overflow_px": 0, "has_overflow": False}}
                    return subprocess.CompletedProcess(cmd, 0, json.dumps({"status": "ok", "reason": "", "files": [{"path": it["raw"], "url": "http://127.0.0.1:1/" + it["raw"], "viewports": vps} for it in pl.get("files") or []], "console_errors": [], "page_errors": [], "horizontal_overflow": [], "severe_overflow_hits": []}), "")
                if exe == "fake_ffprobe":
                    sub_calls["ffprobe"] += 1
                    if os.path.basename(cmd[-1]) == "bad_clip.mp4":
                        return subprocess.CompletedProcess(cmd, 1, "", "Invalid data")
                    return subprocess.CompletedProcess(cmd, 0, json.dumps({"format": {"duration": "2.0"}, "streams": [{"codec_type": "video", "codec_name": "h264", "width": 1280, "height": 720, "avg_frame_rate": "30/1", "nb_frames": "60"}, {"codec_type": "audio", "codec_name": "aac"}]}), "")
                if exe == "fake_ffmpeg":
                    sub_calls["ffmpeg"] += 1
                    return subprocess.CompletedProcess(cmd, 0, "", "Integrated loudness:\n  I:         -14.2 LUFS\n")
                return orig_sub(cmd, **kw)

            arena_core.run_subprocess_bounded = _fake_sub
            clean_files = ["clean.py", "clean.mjs", "clean.json", "index.html", "clip.mp4"] + (["fluid.webp"] if has_pil else [])

            p_n1 = arena_core.run_local_preflight_probes(tmp_ws, files_touched=clean_files, raw_task="fluid 60fps animation", probe_cache=None)
            c_n1 = dict(sub_calls)
            p_n2 = arena_core.run_local_preflight_probes(tmp_ws, files_touched=clean_files, raw_task="fluid 60fps animation", probe_cache=None)
            self.assertFalse(p_n1["probe_cache_stats"]["enabled"])
            self.assertEqual(p_n2["probe_cache_stats"]["hits"], 0)
            self.assertGreater(sub_calls["node"], c_n1["node"])

            cache, sub_calls = {}, {k: 0 for k in sub_calls}
            p_r1 = arena_core.run_local_preflight_probes(tmp_ws, files_touched=clean_files, raw_task="fluid 60fps animation", probe_cache=cache)
            r1_c = dict(sub_calls)
            self.assertEqual((r1_c["ruff"], r1_c["node"], r1_c["web"], r1_c["ffmpeg"]), (1, 1, 1, 1))
            p_r2 = arena_core.run_local_preflight_probes(tmp_ws, files_touched=clean_files, raw_task="fluid 60fps animation", probe_cache=cache)
            self.assertEqual(sub_calls, r1_c)
            self.assertEqual(p_r2["probe_cache_stats"]["misses"], 0)
            self.assertGreaterEqual(p_r2["probe_cache_stats"]["hits"], 8)
            self.assertEqual(p_r2["files_checked_count"], p_r1["files_checked_count"])

            with open(os.path.join(tmp_ws, "clean.mjs"), "w", encoding="utf-8") as f:
                f.write("export function SYNTAX_ERR( {\n")
            with open(os.path.join(tmp_ws, "app.js"), "w", encoding="utf-8") as f:
                f.write("window.__ok = 2; // modified local dep\n")
            p_r3 = arena_core.run_local_preflight_probes(tmp_ws, files_touched=clean_files, raw_task="fluid 60fps animation", probe_cache=cache)
            self.assertEqual((sub_calls["ruff"], sub_calls["ffmpeg"]), (r1_c["ruff"], r1_c["ffmpeg"]))
            self.assertEqual((sub_calls["node"], sub_calls["web"]), (r1_c["node"] + 1, r1_c["web"] + 1))
            self.assertEqual(len(p_r3["static_checks"]["js_syntax_errors"]), 1)

            fail_cache, sub_calls = {}, {k: 0 for k in sub_calls}
            fail_files = ["broken.py", "bad.mjs", "bad_clip.mp4"] + (["choppy.webp"] if has_pil else [])
            pf_f1 = arena_core.run_local_preflight_probes(tmp_ws, files_touched=fail_files, raw_task="fluid 60fps animation", probe_cache=fail_cache)
            f1_c = dict(sub_calls)
            pf_f2 = arena_core.run_local_preflight_probes(tmp_ws, files_touched=fail_files, raw_task="fluid 60fps animation", probe_cache=fail_cache)
            self.assertEqual(pf_f2["probe_cache_stats"]["hits"], 0)
            self.assertEqual((sub_calls["ruff"], sub_calls["node"]), (f1_c["ruff"] + 1, f1_c["node"] + 1))
            self.assertGreater(sub_calls["ffprobe"], f1_c["ffprobe"])
            self.assertEqual(len(pf_f1["static_checks"]["py_syntax_errors"]), 1)
            if has_pil:
                self.assertEqual(len(pf_f2["animation_quality"]["low_fps_hits"]), 1)

            shutil.which, arena_core._resolve_stable_node_exe, arena_core.run_subprocess_bounded, arena_core.detect_local_runtime_paths = orig_which, orig_node, orig_sub, orig_rt

            # 2. E2E Stage 3: Round 2 cache reuse + DISCARD rollback clears preflight_probe_cache before Round 3
            stable_mjs, evolving_py = os.path.join(tmp_ws, "stable.mjs"), os.path.join(tmp_ws, "evolving.py")
            with open(stable_mjs, "w", encoding="utf-8") as f:
                f.write("export const STABLE = 42;\n")
            with open(evolving_py, "w", encoding="utf-8") as f:
                f.write("VAL = 1\n")

            def _on_stage_cache(key, _role, _rid, rep):
                if key.startswith("stage_2_compete"):
                    rep["files_touched"] = ["stable.mjs", "evolving.py"]
                elif key.startswith("stage_3_r1_improve"):
                    with open(evolving_py, "w", encoding="utf-8") as f:
                        f.write("VAL = 2  # regressed r2\n")
                    rep["files_touched"] = ["stable.mjs", "evolving.py"]
                elif key.startswith("stage_3_r2_improve"):
                    with open(evolving_py, "w", encoding="utf-8") as f:
                        f.write("VAL = 3  # fixed r3\n")
                    rep["files_touched"] = ["stable.mjs", "evolving.py"]

            os.chdir(tmp_ws)
            r_c = self._run_workflow_harness(
                {**self._sharpened_fast_fields(), "task": "Verify Stage 3 preflight cache and DISCARD rollback", "studios": "code_strategy", "apply_to_workspace": True, "git_safety": False, "backup_safety": True, "save_memory": False, "use_trajectory": False, "judges_count": 1, "max_rounds": 3, "runs_dir": tmp_runs, "brain_dir": tmp_brain, "tracks": [{"name": "CoreMod", "strategy": "Update evolving.py", "owned_scope": "stable.mjs, evolving.py", "deliverable_contract": "Verify both files."}]},
                stub_overrides={"judge_scores": [84, 70, 96], "on_stage_reply": _on_stage_cache},
            )
            pf_evs = [e["data"] for e in r_c["events"] if e["type"] == "preflight_done"]
            self.assertEqual((len(pf_evs), pf_evs[0]["probe_cache_stats"]["hits"], r_c["result"]["experiment_log"][1]["decision"], pf_evs[2]["probe_cache_stats"]["hits"]), (3, 0, "DISCARD", 0))
            self.assertGreaterEqual(pf_evs[1]["probe_cache_stats"]["by_probe"]["text_scan"]["hits"], 1)
            self.assertTrue(r_c["poller_closed"] and r_c["poller_task"] is None)

            # 3. SharedTranscriptPoller O(1) single-scan dispatch across 6 concurrent waiters + transcript_full.jsonl + stall + init_think + cancel
            real_b = os.path.normcase(os.path.realpath(tmp_brain))
            metrics = {"scandir": 0, "max_batch": 0}

            def _cnt_scandir(path="."):
                try:
                    if isinstance(path, (str, bytes, os.PathLike)) and os.path.normcase(os.path.realpath(path)) == real_b:
                        metrics["scandir"] += 1
                except (OSError, TypeError):
                    pass
                return orig_scandir(path)

            def _cnt_batch(rid, reqs, **kw):
                metrics["max_batch"] = max(metrics["max_batch"], len(reqs))
                return orig_batch(rid, reqs, **kw)

            os.scandir, arena_core.scan_agent_transcripts_batch = _cnt_scandir, _cnt_batch

            async def _on_await(st):
                m = re.search(r"\[ARENA_TAG\s+run=([^\s\]]+)\s+agent=([^\]]+)\]", st.prompt or "")
                if not m or not m.group(2).startswith("stage_2_compete"):
                    return
                rid, akey = m.group(1), m.group(2)
                st.conversation_id = "unmapped-conv-id"
                td = os.path.join(tmp_brain, f"c53-{akey.replace('_', '-')}", ".system_generated", "logs")
                os.makedirs(td, exist_ok=True)
                with open(os.path.join(td, "transcript.jsonl"), "w", encoding="utf-8") as f:
                    f.write(json.dumps({"type": "USER_INPUT", "content": f"[ARENA_TAG run={rid} agent={akey}]"}) + "\n")
                if "TrackProgress" in st.role:
                    for step in range(12):
                        await asyncio.sleep(0.06)
                        with open(os.path.join(td, "transcript_full.jsonl"), "a", encoding="utf-8") as f:
                            f.write(json.dumps({"type": "PLANNER_RESPONSE", "content": f"hb {step}"}) + "\n")
                elif "TrackStall" in st.role and "Recovery Mode:" not in (st.prompt or ""):
                    await asyncio.sleep(30)
                else:
                    await asyncio.sleep(0.20)

            tracks6 = [{"name": n, "strategy": f"S {n}", "owned_scope": f"{n.lower()}.py", "deliverable_contract": f"Ship {n}."} for n in ("TrackA", "TrackB", "TrackC", "TrackD", "TrackProgress", "TrackStall")]
            r_p = self._run_workflow_harness(
                {**self._sharpened_fast_fields(), "task": "Run 6 concurrent agents under SharedTranscriptPoller", "studios": "code_strategy", "apply_to_workspace": False, "git_safety": False, "save_memory": False, "use_trajectory": False, "judges_count": 1, "max_rounds": 1, "runs_dir": tmp_runs, "brain_dir": tmp_brain, "agent_stall_timeout_s": 0.55, "agent_hard_timeout_s": 3.5, "agent_watchdog_poll_s": 0.05, "tracks": tracks6},
                stub_overrides={"judge_scores": [96], "on_await": _on_await},
            )
            self.assertEqual(r_p["result"]["competitors_succeeded"], 6)
            self.assertGreaterEqual(r_p["poller_max_batch"], 6)
            self.assertGreaterEqual(metrics["scandir"], 1, f"Expected real brain_dir scandir to execute, got {metrics}")
            self.assertLessEqual(metrics["scandir"], 4, f"Expected O(1) scans across 6 waiters, got {metrics}")
            fin_p = next(e["data"] for e in r_p["events"] if e["type"] == "agent_finished" and "TrackProgress" in str(e["data"].get("role")))
            fin_s = next(e["data"] for e in r_p["events"] if e["type"] == "agent_finished" and "TrackStall" in str(e["data"].get("role")))
            self.assertTrue(fin_p["ok"] and "recovered_from_stall" not in fin_p, f"TrackProgress stalled unexpectedly: {fin_p}")
            self.assertTrue(fin_s["ok"] and fin_s.get("recovered_from_stall") is True, f"TrackStall failed to recover: {fin_s}")
            self.assertTrue(r_p["poller_closed"] and r_p["poller_task"] is None)

            wf_ast = ast.parse(self._get_wrapped_workflow_source(os.path.join(SCRIPTS_DIR, "foxswarm_workflow.py")))
            defs = [n for n in wf_ast.body[0].body if isinstance(n, (ast.ClassDef, ast.AsyncFunctionDef)) and n.name in ("SharedTranscriptPoller", "await_with_stall_watchdog")]
            ns_p = {"asyncio": asyncio, "time": time, "arena_core": arena_core, "active_studios": ["code_strategy"], "agent_stall_timeout_override": None, "agent_hard_timeout_override": None, "agent_watchdog_poll_override": None}
            mod_p = self._load_temp_module(
                "_foxswarm_poller_unit",
                ast.unparse(ast.Module(body=defs, type_ignores=[])),
                initial_globals=ns_p,
            )
            it_dir = os.path.join(tmp_brain, "c5311111-2222-3333-4444-555566667777", ".system_generated", "logs")
            os.makedirs(it_dir, exist_ok=True)
            with open(os.path.join(it_dir, "transcript.jsonl"), "w", encoding="utf-8") as f:
                f.write(json.dumps({"type": "USER_INPUT", "content": "[ARENA_TAG run=run_t53_it agent=a_init]"}) + "\n")

            async def _check_init_and_cancel():
                pol = mod_p.SharedTranscriptPoller(run_id="run_t53_it", brain_dir=tmp_brain)
                mod_p.transcript_poller = pol
                aw = mod_p.await_with_stall_watchdog
                async def _ok():
                    await asyncio.sleep(0.28)
                    return "INIT_OK"
                self.assertEqual(await aw(_ok(), "stage_2_compete", "InitAgent", "a_init", stall_timeout_s=0.12, initial_think_timeout_s=0.90, hard_timeout_s=2.5, poll_interval_s=0.04, poller=pol), "INIT_OK")
                cancel_started = asyncio.Event()
                async def _cancel_coro():
                    cancel_started.set()
                    await asyncio.sleep(30)
                tc = asyncio.create_task(aw(_cancel_coro(), "stage_2_compete", "CancelAgent", "a_cancel", stall_timeout_s=5.0, hard_timeout_s=10.0, poll_interval_s=0.04, poller=pol))
                await asyncio.wait_for(cancel_started.wait(), timeout=2.0)
                wait_deadline = time.monotonic() + 1.0
                while ("a_cancel" not in {w.get("tag_agent_key") for w in pol._waiters.values()} or pol._task is None) and time.monotonic() < wait_deadline:
                    await asyncio.sleep(0.01)
                self.assertIn("a_cancel", {w.get("tag_agent_key") for w in pol._waiters.values()})
                self.assertIsNotNone(pol._task)
                tc.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await tc
                self.assertNotIn("a_cancel", {w.get("tag_agent_key") for w in pol._waiters.values()})
                await pol.aclose()
                self.assertTrue(pol._closed and pol._task is None and not pol._waiters)

            asyncio.run(_check_init_and_cancel())
        finally:
            os.chdir(orig_cwd)
            shutil.which, arena_core._resolve_stable_node_exe, arena_core.run_subprocess_bounded, arena_core.detect_local_runtime_paths = orig_which, orig_node, orig_sub, orig_rt
            os.scandir, arena_core.scan_agent_transcripts_batch = orig_scandir, orig_batch
            for d in (tmp_ws, tmp_runs, tmp_brain):
                shutil.rmtree(d, ignore_errors=True)

    @staticmethod
    def _load_sibling_module(mod_name: str):
        mod_path = os.path.join(SCRIPTS_DIR, f"{mod_name}.py")
        if not os.path.isfile(mod_path):
            raise FileNotFoundError(f"Missing sibling engine module: {mod_path}")
        spec = importlib.util.spec_from_file_location(mod_name, mod_path)
        if spec is None or spec.loader is None:
            raise ImportError(f"Unable to build module spec for {mod_path}")
        mod = importlib.util.module_from_spec(spec)
        prev = sys.modules.get(mod_name)
        sys.modules[mod_name] = mod
        try:
            spec.loader.exec_module(mod)
        except BaseException:
            if prev is None:
                sys.modules.pop(mod_name, None)
            else:
                sys.modules[mod_name] = prev
            raise
        return mod

    @staticmethod
    def _write_test_png(path: str, width: int, height: int, rgba, box=None):
        import struct
        import zlib

        def _chunk(ctype: bytes, data: bytes) -> bytes:
            crc = zlib.crc32(ctype + data) & 0xFFFFFFFF
            return struct.pack(">I", len(data)) + ctype + data + struct.pack(">I", crc)

        rows = []
        for y in range(height):
            row = bytearray([0])
            for x in range(width):
                if box and box[0] <= x < box[2] and box[1] <= y < box[3]:
                    row.extend(box[4])
                else:
                    row.extend(rgba)
            rows.append(bytes(row))
        ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
        payload = (
            b"\x89PNG\r\n\x1a\n"
            + _chunk(b"IHDR", ihdr)
            + _chunk(b"IDAT", zlib.compress(b"".join(rows)))
            + _chunk(b"IEND", b"")
        )
        with open(path, "wb") as f:
            f.write(payload)

    def test_54_module1_foxswarm_fastpath(self):
        fp = self._load_sibling_module("foxswarm_fastpath")
        tmp_nongit = tempfile.mkdtemp(prefix="foxswarm_fp_ng_")
        tmp_git = tempfile.mkdtemp(prefix="foxswarm_fp_git_")
        try:
            # 1. can_use_workspace_share: non-Git, missing dir, mismatched root -> (False, reason)
            ok_ng, r_ng = fp.can_use_workspace_share(tmp_nongit, git_enabled=False, git_root=None)
            self.assertFalse(ok_ng)
            self.assertTrue(isinstance(r_ng, str) and len(r_ng) > 0)
            self.assertFalse(arena_core.detect_long_dashes(r_ng)["found"])

            missing_dir = os.path.join(tmp_nongit, "does_not_exist")
            ok_miss, r_miss = fp.can_use_workspace_share(missing_dir, git_enabled=True, git_root=None)
            self.assertFalse(ok_miss)
            self.assertTrue(isinstance(r_miss, str) and len(r_miss) > 0)

            ok_empty, r_empty = fp.can_use_workspace_share("", git_enabled=True, git_root=None)
            self.assertFalse(ok_empty)
            self.assertTrue(isinstance(r_empty, str) and len(r_empty) > 0)

            # 2. Real committed Git repo: Windows/POSIX paths succeed with zero side effects
            init_file = os.path.join(tmp_git, "seed.txt")
            with open(init_file, "w", encoding="utf-8") as f:
                f.write("seed\n")
            arena_core.run_subprocess_bounded(["git", "init", "-q"], cwd=tmp_git, timeout=10)
            arena_core.run_subprocess_bounded(["git", "config", "user.email", "ci@example.com"], cwd=tmp_git, timeout=10)
            arena_core.run_subprocess_bounded(["git", "config", "user.name", "CI"], cwd=tmp_git, timeout=10)
            arena_core.run_subprocess_bounded(["git", "add", "-A"], cwd=tmp_git, timeout=10)
            arena_core.run_subprocess_bounded(["git", "commit", "-q", "-m", "init"], cwd=tmp_git, timeout=10)

            before_entries = sorted(os.listdir(tmp_git))
            ok_git, r_git = fp.can_use_workspace_share(tmp_git, git_enabled=True, git_root=tmp_git)
            self.assertTrue(ok_git, f"Expected valid committed Git repo to allow share: {r_git}")
            self.assertTrue(isinstance(r_git, str) and len(r_git) > 0)
            self.assertFalse(arena_core.detect_long_dashes(r_git)["found"])

            ok_git_infer, r_infer = fp.can_use_workspace_share(tmp_git, git_enabled=True, git_root=None)
            self.assertTrue(ok_git_infer, f"Expected git_root=None inference on real repo to pass: {r_infer}")

            posix_git = tmp_git.replace("\\", "/")
            ok_posix, r_posix = fp.can_use_workspace_share(posix_git, git_enabled=True, git_root=posix_git)
            self.assertTrue(ok_posix, f"Expected POSIX slash path to pass: {r_posix}")

            # Non-Git dir passed with unrelated git_root must return False
            ok_mismatch, _ = fp.can_use_workspace_share(tmp_nongit, git_enabled=True, git_root=tmp_git)
            self.assertFalse(ok_mismatch)

            # Pure stdlib / zero side effects on disk
            self.assertEqual(sorted(os.listdir(tmp_git)), before_entries)

            # 3. resolve_direct_disjoint_write: all boolean & fallback combinations
            disjoint_ok = {"disjoint": True, "reason": "all scopes disjoint"}
            disjoint_bad = {"disjoint": False, "reason": "overlapping ui/app.js"}

            for args_true in (
                (True, True, disjoint_ok, True, False),
                (True, True, disjoint_ok, False, True),
                (True, True, disjoint_ok, True, True),
            ):
                enabled, reason = fp.resolve_direct_disjoint_write(*args_true)
                self.assertTrue(enabled, f"Expected direct disjoint write enabled for {args_true}, got {reason}")
                self.assertTrue(isinstance(reason, str) and len(reason) > 0)
                self.assertFalse(arena_core.detect_long_dashes(reason)["found"])

            for args_false in (
                (False, True, disjoint_ok, True, True),
                (True, False, disjoint_ok, True, True),
                (True, True, disjoint_bad, True, True),
                (True, True, None, True, True),
                (True, True, {}, True, True),
                (True, True, disjoint_ok, False, False),
            ):
                enabled, reason = fp.resolve_direct_disjoint_write(*args_false)
                self.assertFalse(enabled, f"Expected direct disjoint write disabled for {args_false}, got {reason}")
                self.assertTrue(isinstance(reason, str) and len(reason) > 0)
                self.assertFalse(arena_core.detect_long_dashes(reason)["found"])
        finally:
            shutil.rmtree(tmp_nongit, ignore_errors=True)
            shutil.rmtree(tmp_git, ignore_errors=True)

    def test_55_module2_foxswarm_pipeline(self):
        pl = self._load_sibling_module("foxswarm_pipeline")

        def _extract_cand(args):
            for a in reversed(args):
                if isinstance(a, dict):
                    return a
            return {"angle_name": "Track", "summary": "ok"}

        def _extract_batch(args):
            for a in args:
                if isinstance(a, list):
                    return a
            return []

        async def _run_cases():
            # 1. Empty wave degrades cleanly
            empty_res = await pl.run_wave_with_pipelined_groups(
                [],
                lambda _x: asyncio.sleep(0, result={}),
                lambda *_a, **_k: asyncio.sleep(0, result={}),
                lambda *_a, **_k: {},
            )
            self.assertEqual(empty_res["outcomes"], [])
            self.assertEqual(empty_res["winners"], [])
            self.assertEqual(empty_res["pipelined_groups"], [])
            self.assertEqual(empty_res["unbatched_entries"], [])
            self.assertFalse(empty_res["pipelined_used"])

            # 2. enable_pipelining=False preserves deterministic order matching wave_angles even with reversed delays
            items_10 = [{"id": i, "name": f"Angle_{i}"} for i in range(10)]
            group_calls_off = []

            async def _comp_rev(item):
                await asyncio.sleep(0.004 * (10 - item["id"]))
                return {"ok": True, "id": item["id"], "angle_name": item["name"], "summary": f"Done {item['id']}", "solution": "ok"}

            async def _grp_off(*args, **kwargs):
                group_calls_off.append((args, kwargs))
                return {"angle_name": "Group", "summary": "merged", "solution": "g"}

            def _wt_noop(*args, **kwargs):
                c = _extract_cand(args)
                return {"angle_name": c.get("angle_name", "Track"), "summary": c.get("summary", "ok"), "file_path": "/tmp/t.md", "char_count": 10}

            res_off = await pl.run_wave_with_pipelined_groups(
                items_10, _comp_rev, _grp_off, _wt_noop, group_min=8, group_max=10, enable_pipelining=False
            )
            self.assertFalse(res_off["pipelined_used"])
            self.assertEqual(res_off["pipelined_groups"], [])
            self.assertEqual(len(group_calls_off), 0)
            self.assertEqual(len(res_off["outcomes"]), 10)
            self.assertEqual(len(res_off["winners"]), 10)
            out_ids_off = [
                (o.get("id") if isinstance(o, dict) and "id" in o else (o.get("result", {}).get("id") if isinstance(o, dict) else None))
                for o in res_off["outcomes"]
            ]
            self.assertEqual(out_ids_off, list(range(10)))

            # 3. Small wave (< group_min) skips pipelining even when enable_pipelining=True
            res_small = await pl.run_wave_with_pipelined_groups(
                items_10[:5], _comp_rev, _grp_off, _wt_noop, group_min=8, group_max=10, enable_pipelining=True
            )
            self.assertFalse(res_small["pipelined_used"])
            self.assertEqual(res_small["pipelined_groups"], [])
            self.assertEqual(len(res_small["outcomes"]), 5)
            self.assertEqual(len(res_small["winners"]), 5)

            # 4. Large wave (12 items, indices 0..1 slow, 2..11 fast): true pipelined overlap + exact ordering
            items_12 = [{"id": i, "name": f"Mod_{i}"} for i in range(12)]
            timing = {"slow_ends": [], "group_starts": [], "group_batch_sizes": [], "tracks_written": 0}
            group_started = asyncio.Event()

            async def _comp_overlap(item):
                if item["id"] in (0, 1):
                    try:
                        await asyncio.wait_for(group_started.wait(), timeout=2.0)
                    except asyncio.TimeoutError:
                        pass
                    await asyncio.sleep(0.02)
                    timing["slow_ends"].append(time.perf_counter())
                else:
                    await asyncio.sleep(0.004)
                return {"ok": True, "id": item["id"], "angle_name": item["name"], "summary": f"Built {item['name']}", "solution": "patch"}

            def _wt_rec(*args, **kwargs):
                timing["tracks_written"] += 1
                c = _extract_cand(args)
                return {
                    "index": timing["tracks_written"],
                    "angle_name": c.get("angle_name", "Track"),
                    "summary": c.get("summary", "ok"),
                    "key_decisions": ["D1"],
                    "file_path": f"/tmp/track_{timing['tracks_written']}.md",
                    "char_count": 40,
                }

            async def _grp_overlap(*args, **kwargs):
                timing["group_starts"].append(time.perf_counter())
                group_started.set()
                batch = _extract_batch(args)
                timing["group_batch_sizes"].append(len(batch))
                await asyncio.sleep(0.01)
                return {"angle_name": f"Group_{len(timing['group_starts'])}", "summary": f"Merged {len(batch)}", "solution": "grp_ok"}

            res_pipe = await pl.run_wave_with_pipelined_groups(
                items_12, _comp_overlap, _grp_overlap, _wt_rec, group_min=8, group_max=10, enable_pipelining=True
            )
            self.assertTrue(res_pipe["pipelined_used"])
            self.assertGreaterEqual(len(res_pipe["pipelined_groups"]), 1)
            self.assertEqual(len(res_pipe["outcomes"]), 12)
            self.assertEqual(len(res_pipe["winners"]), 12)
            out_ids_12 = [
                (o.get("id") if isinstance(o, dict) and "id" in o else (o.get("result", {}).get("id") if isinstance(o, dict) else None))
                for o in res_pipe["outcomes"]
            ]
            self.assertEqual(out_ids_12, list(range(12)), "Deterministic outcome ordering must match wave_angles")
            self.assertTrue(timing["group_starts"] and timing["slow_ends"])
            self.assertLess(
                timing["group_starts"][0],
                max(timing["slow_ends"]),
                "Pipelined group synthesis must start before slowest wave worker finishes",
            )
            batched_total = sum(timing["group_batch_sizes"])
            self.assertEqual(batched_total + len(res_pipe["unbatched_entries"]), 12)

            # 5. Competitor exception isolation: 1 raised error never crashes peers or breaks order
            async def _comp_with_err(item):
                await asyncio.sleep(0.005)
                if item["id"] == 3:
                    raise RuntimeError("synthetic_worker_crash")
                return {"ok": True, "id": item["id"], "angle_name": item["name"], "summary": "ok", "solution": "ok"}

            res_err = await pl.run_wave_with_pipelined_groups(
                items_10, _comp_with_err, _grp_overlap, _wt_rec, group_min=8, group_max=10, enable_pipelining=True
            )
            self.assertEqual(len(res_err["outcomes"]), 10)
            self.assertEqual(len(res_err["winners"]), 9)

            # 6. Cancellation propagates cleanly without hanging child coroutines
            started_children = {"count": 0}
            cancelled_children = {"count": 0}
            all_started = asyncio.Event()

            async def _comp_hang(_item):
                started_children["count"] += 1
                if started_children["count"] >= 3:
                    all_started.set()
                try:
                    await asyncio.sleep(10)
                except asyncio.CancelledError:
                    cancelled_children["count"] += 1
                    raise

            t_cancel = asyncio.create_task(
                pl.run_wave_with_pipelined_groups(
                    items_10[:3], _comp_hang, _grp_overlap, _wt_rec, group_min=8, group_max=10, enable_pipelining=True
                )
            )
            await asyncio.wait_for(all_started.wait(), timeout=2.0)
            await asyncio.sleep(0)
            t0 = time.monotonic()
            t_cancel.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await t_cancel
            self.assertLess(time.monotonic() - t0, 2.5)
            self.assertEqual(cancelled_children["count"], 3)

            # 7. Cancel mid-pipelined group synthesis and immediately relaunch a fresh wave cleanly
            mid_group_entered = asyncio.Event()
            mid_slow_started = asyncio.Event()
            mid_cancel_counts = {"workers": 0, "groups": 0, "slow_started": 0}

            async def _comp_mid_cancel(item):
                if item["id"] in (0, 1):
                    mid_cancel_counts["slow_started"] += 1
                    if mid_cancel_counts["slow_started"] >= 2:
                        mid_slow_started.set()
                    try:
                        await asyncio.sleep(10)
                    except asyncio.CancelledError:
                        mid_cancel_counts["workers"] += 1
                        raise
                await asyncio.sleep(0.002)
                return {"ok": True, "id": item["id"], "angle_name": item["name"], "summary": "fast", "solution": "ok"}

            async def _grp_mid_cancel(*_args, **_kwargs):
                mid_group_entered.set()
                try:
                    await asyncio.sleep(10)
                except asyncio.CancelledError:
                    mid_cancel_counts["groups"] += 1
                    raise

            t_mid = asyncio.create_task(
                pl.run_wave_with_pipelined_groups(
                    items_12, _comp_mid_cancel, _grp_mid_cancel, _wt_rec, group_min=8, group_max=10, enable_pipelining=True
                )
            )
            await asyncio.wait_for(asyncio.gather(mid_group_entered.wait(), mid_slow_started.wait()), timeout=2.0)
            await asyncio.sleep(0)
            t_mid0 = time.monotonic()
            t_mid.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await t_mid
            self.assertLess(time.monotonic() - t_mid0, 2.5)
            self.assertEqual(mid_cancel_counts["workers"], 2)
            self.assertGreaterEqual(mid_cancel_counts["groups"], 1)

            async def _comp_relaunch(item):
                await asyncio.sleep(0.002)
                return {"ok": True, "id": item["id"], "angle_name": item["name"], "summary": "relaunched", "solution": "ok"}

            res_relaunch = await pl.run_wave_with_pipelined_groups(
                items_10, _comp_relaunch, _grp_overlap, _wt_rec, group_min=8, group_max=10, enable_pipelining=True
            )
            self.assertTrue(res_relaunch["pipelined_used"])
            self.assertEqual(len(res_relaunch["outcomes"]), 10)
            relaunch_ids = [
                (o.get("id") if isinstance(o, dict) and "id" in o else (o.get("result", {}).get("id") if isinstance(o, dict) else None))
                for o in res_relaunch["outcomes"]
            ]
            self.assertEqual(relaunch_ids, list(range(10)))

        asyncio.run(_run_cases())

    def test_56_module3_foxswarm_probes_ext(self):
        pe = self._load_sibling_module("foxswarm_probes_ext")
        tmp = tempfile.mkdtemp(prefix="foxswarm_pext_")
        try:
            # 1. probe_js_syntax_files: clean, broken, Windows/POSIX paths, graceful fallback, cache
            os.makedirs(os.path.join(tmp, "sub"), exist_ok=True)
            with open(os.path.join(tmp, "ok.js"), "w", encoding="utf-8") as f:
                f.write("const x = 1 + 2;\n")
            with open(os.path.join(tmp, "ok.mjs"), "w", encoding="utf-8") as f:
                f.write("export const OK = true;\n")
            with open(os.path.join(tmp, "ok.cjs"), "w", encoding="utf-8") as f:
                f.write("module.exports = { ok: 1 };\n")
            with open(os.path.join(tmp, "sub", "bad.mjs"), "w", encoding="utf-8") as f:
                f.write("export function broken( {\n")

            self.assertEqual(pe.probe_js_syntax_files([], tmp, ""), [])
            self.assertEqual(pe.probe_js_syntax_files(["ok.mjs", "sub/bad.mjs"], tmp, ""), [])
            self.assertEqual(pe.probe_js_syntax_files(["ok.mjs"], tmp, None), [])

            node_exe = arena_core._resolve_stable_node_exe() or shutil.which("node")
            if node_exe:
                self.assertEqual(pe.probe_js_syntax_files(["ok.js", "ok.mjs", "ok.cjs"], tmp, node_exe), [])
                cache, failed_fps, cstats = {}, set(), {"hits": 0, "misses": 0}
                bad_posix = pe.probe_js_syntax_files(
                    ["ok.mjs", "sub/bad.mjs"], tmp, node_exe, probe_cache=cache, failed_fps=failed_fps, cache_stats=cstats
                )
                self.assertEqual(len(bad_posix), 1)
                self.assertIn("bad.mjs", bad_posix[0])

                # Windows backslash relative path + second-pass cache reuse on unchanged clean file
                win_rel = "sub" + "\\" + "bad.mjs"
                bad_win = pe.probe_js_syntax_files(
                    ["ok.mjs", win_rel], tmp, node_exe, probe_cache=cache, failed_fps=failed_fps, cache_stats=cstats
                )
                self.assertEqual(len(bad_win), 1)
                self.assertIn("bad.mjs", bad_win[0])

            # 2. probe_typescript_tsc: empty & missing-tsconfig graceful fallback
            res_ts_empty = pe.probe_typescript_tsc([], tmp, timeout=5)
            self.assertIsInstance(res_ts_empty, dict)
            self.assertIn(res_ts_empty.get("status"), ("skipped", "ok"))

            ts_file = os.path.join(tmp, "sample.ts")
            with open(ts_file, "w", encoding="utf-8") as f:
                f.write("export const count: number = 42;\n")
            res_ts_notsc = pe.probe_typescript_tsc(
                ["sample.ts"], tmp, probe_cache={}, failed_fps=set(), cache_stats={"hits": 0, "misses": 0}, timeout=5
            )
            self.assertIsInstance(res_ts_notsc, dict)
            self.assertIn("status", res_ts_notsc)

            # 3. scan_personal_path_leaks: clean paths pass, Windows/macOS/Linux leaks caught
            clean_txt = (
                "const root = '~/.gemini/foxswarm/runs';\n"
                "const rel = 'skills/foxswarm/scripts/foxswarm_core.py';\n"
                "const docUrl = 'https://example.com/users/profile';\n"
            )
            self.assertEqual(pe.scan_personal_path_leaks(clean_txt, "src/clean.ts"), [])
            self.assertEqual(pe.scan_personal_path_leaks("", "src/empty.ts"), [])

            win_bs = "C:" + "\\" + "Users" + "\\" + "devuser" + "\\" + "repo" + "\\" + "app.py"
            win_fs = "C:" + "/" + "Users" + "/" + "devuser" + "/" + "repo/app.py"
            mac_p = "/" + "Users" + "/" + "devuser" + "/Projects/app.ts"
            lin_p = "/" + "home" + "/" + "devuser" + "/workspace/main.py"
            for leaked_path in (win_bs, win_fs, mac_p, lin_p):
                hits = pe.scan_personal_path_leaks(f'PATH = "{leaked_path}"\n', "src/config.py")
                self.assertTrue(len(hits) >= 1, f"Expected personal path leak hit for synthetic path: {leaked_path}")
                for h in hits:
                    self.assertFalse(arena_core.detect_long_dashes(h)["found"])

            # 4. classify_mechanical_preflight_blockers: clean vs multi-blocker triage
            clean_pf = {
                "disk_long_dashes": {"found": False, "total_count": 0, "files": []},
                "static_checks": {
                    "json_errors": [],
                    "py_syntax_errors": [],
                    "js_syntax_errors": [],
                    "secret_hits": [],
                    "personal_path_hits": [],
                    "ruff_issues": [],
                },
                "tsc_probe": {"status": "skipped", "errors": []},
            }
            cls_ok = pe.classify_mechanical_preflight_blockers(clean_pf)
            self.assertFalse(cls_ok["has_mechanical_blockers"])
            self.assertEqual(cls_ok["blockers"], [])
            self.assertIsInstance(cls_ok["fix_brief"], str)

            cls_empty = pe.classify_mechanical_preflight_blockers({})
            self.assertFalse(cls_empty["has_mechanical_blockers"])
            self.assertEqual(cls_empty["blockers"], [])

            dirty_pf = {
                "disk_long_dashes": {"found": True, "total_count": 2, "files": [{"path": "docs/guide.md", "count": 2}]},
                "static_checks": {
                    "json_errors": ["cfg.json: Expecting value"],
                    "py_syntax_errors": ["bad.py:1: SyntaxError"],
                    "js_syntax_errors": ["bad.mjs: SyntaxError"],
                    "secret_hits": ["leak.ts (github_token)"],
                    "personal_path_hits": ["config.py: concrete home path"],
                    "ruff_issues": [],
                },
            }
            cls_bad = pe.classify_mechanical_preflight_blockers(dirty_pf)
            self.assertTrue(cls_bad["has_mechanical_blockers"])
            self.assertGreaterEqual(len(cls_bad["blockers"]), 4)
            self.assertTrue(isinstance(cls_bad["fix_brief"], str) and len(cls_bad["fix_brief"]) > 0)
            self.assertFalse(arena_core.detect_long_dashes(cls_bad["fix_brief"])["found"])

            # 5. probe_config_syntax_files: valid/invalid TOML & YAML, cache hit, PyYAML unavailable fallback
            with open(os.path.join(tmp, "pyproject.toml"), "w", encoding="utf-8") as f:
                f.write('[project]\nname = "foxswarm"\nversion = "1.2.0"\n')
            with open(os.path.join(tmp, "sub", "broken.toml"), "w", encoding="utf-8") as f:
                f.write('[project\nname = "broken"\n')
            with open(os.path.join(tmp, "ok.yaml"), "w", encoding="utf-8") as f:
                f.write("name: foxswarm\nsteps:\n  - run: echo ok\n")
            with open(os.path.join(tmp, "sub", "bad.yml"), "w", encoding="utf-8") as f:
                f.write("jobs:\n  build: [unclosed\n")

            self.assertEqual(pe.probe_config_syntax_files([], tmp), [])
            cfg_cache, cfg_failed, cfg_stats = {}, set(), {"hits": 0, "misses": 0}
            self.assertEqual(
                pe.probe_config_syntax_files(
                    ["pyproject.toml"], tmp, probe_cache=cfg_cache, failed_fps=cfg_failed, cache_stats=cfg_stats
                ),
                [],
            )
            self.assertEqual(cfg_stats["misses"], 1)
            self.assertEqual(cfg_stats["hits"], 0)
            # Second call on unchanged file hits cache
            self.assertEqual(
                pe.probe_config_syntax_files(
                    ["pyproject.toml"], tmp, probe_cache=cfg_cache, failed_fps=cfg_failed, cache_stats=cfg_stats
                ),
                [],
            )
            self.assertEqual(cfg_stats["hits"], 1)

            bad_toml_errs = pe.probe_config_syntax_files(
                ["pyproject.toml", "sub/broken.toml"],
                tmp,
                probe_cache=cfg_cache,
                failed_fps=cfg_failed,
                cache_stats=cfg_stats,
            )
            self.assertEqual(len(bad_toml_errs), 1)
            self.assertIn("sub/broken.toml", bad_toml_errs[0])
            self.assertNotIn(tmp, bad_toml_errs[0])

            # YAML checks when PyYAML is available, and clean no-op fallback when unavailable
            try:
                import yaml as _yaml_mod  # noqa: F401
                has_yaml = True
            except ImportError:
                has_yaml = False
            if has_yaml:
                self.assertEqual(
                    pe.probe_config_syntax_files(
                        ["ok.yaml"], tmp, probe_cache=cfg_cache, failed_fps=cfg_failed, cache_stats=cfg_stats
                    ),
                    [],
                )
                bad_yaml_errs = pe.probe_config_syntax_files(
                    ["ok.yaml", "sub/bad.yml"],
                    tmp,
                    probe_cache=cfg_cache,
                    failed_fps=cfg_failed,
                    cache_stats=cfg_stats,
                )
                self.assertEqual(len(bad_yaml_errs), 1)
                self.assertIn("sub/bad.yml", bad_yaml_errs[0])
                self.assertNotIn(tmp, bad_yaml_errs[0])
                # Custom YAML tags (e.g. CloudFormation !Ref) and alias graphs stay safe without false positives
                with open(os.path.join(tmp, "tagged.yaml"), "w", encoding="utf-8") as f:
                    f.write("Resources:\n  BucketName: !Ref MyBucket\n  Anchor: &a [1, 2]\n  Ref: *a\n")
                self.assertEqual(
                    pe.probe_config_syntax_files(["tagged.yaml"], tmp, probe_cache={}, failed_fps=set()),
                    [],
                )

            from unittest import mock

            fake_private_path = os.path.join(os.path.expanduser("~"), "secretuser", "private", "pyproject.toml")
            with mock.patch("builtins.open", side_effect=PermissionError(13, "Permission denied", fake_private_path)):
                os_errs = pe.probe_config_syntax_files(["pyproject.toml"], tmp, probe_cache={}, failed_fps=set())
                self.assertEqual(len(os_errs), 1)
                self.assertIn("pyproject.toml: Permission denied", os_errs[0])
                self.assertNotIn("secretuser", os_errs[0])

            with mock.patch.dict(sys.modules, {"yaml": None}):
                fallback_errs = pe.probe_config_syntax_files(["ok.yaml", "sub/bad.yml"], tmp)
                self.assertEqual(fallback_errs, [])

            # Wired into run_local_preflight_probes
            pf_cfg = arena_core.run_local_preflight_probes(
                tmp,
                files_touched=["pyproject.toml", "sub/broken.toml"],
                probe_cache={},
            )
            cfg_errs = (pf_cfg.get("static_checks") or {}).get("config_syntax_errors") or []
            self.assertEqual(len(cfg_errs), 1)
            self.assertIn("sub/broken.toml", cfg_errs[0])
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_57_module4_foxswarm_contracts(self):
        fc = self._load_sibling_module("foxswarm_contracts")
        tmp = tempfile.mkdtemp(prefix="foxswarm_contracts_")
        try:
            os.makedirs(os.path.join(tmp, "pkg"), exist_ok=True)
            os.makedirs(os.path.join(tmp, "web"), exist_ok=True)

            files = {
                "pkg/__init__.py": "",
                "pkg/core_mod.py": (
                    "MAX_SCORE = 100\n"
                    "class ScoreModel:\n    pass\n"
                    "def compute_score(x):\n    return x\n"
                ),
                "pkg/clean_py.py": (
                    "import json\n"
                    "import os\n"
                    "import nonexistent_third_party_pkg\n"
                    "from .core_mod import compute_score, ScoreModel, MAX_SCORE\n"
                    "VAL = compute_score(MAX_SCORE)\n"
                ),
                "pkg/drift_py.py": (
                    "from .core_mod import compute_score, ghost_py_symbol\n"
                ),
                "pkg/broken_syntax.py": "def broken(:\n    pass\n",
                "web/api.mjs": (
                    "export const API_VER = 2;\n"
                    "export function fetchItems() { return []; }\n"
                    "export default function defaultApi() { return true; }\n"
                ),
                "web/clean.mjs": (
                    "import fs from 'node:fs';\n"
                    "import React, { useState } from 'react';\n"
                    "import defaultApi, { fetchItems, API_VER } from './api.mjs';\n"
                    "export const ok = Boolean(fs && React && useState && defaultApi && fetchItems && API_VER);\n"
                ),
                "web/drift.mjs": (
                    "import { fetchItems, missingJsExport } from './api.mjs';\n"
                    "export const x = [fetchItems, missingJsExport];\n"
                ),
                "web/models.ts": (
                    "export interface UserCard { id: string; }\n"
                    "export type CardTone = 'ok' | 'warn';\n"
                    "export function renderCard(c: UserCard): string { return c.id; }\n"
                ),
                "web/Card.tsx": (
                    "import React from 'react';\n"
                    "import type { UserCard, CardTone } from './models';\n"
                    "import { renderCard, type UserCard as UC } from './models';\n"
                    "export const Card = (p: UC) => renderCard(p);\n"
                ),
                "web/drift_ts.ts": (
                    "import { missingTsExport } from './models';\n"
                    "export const broken = missingTsExport;\n"
                ),
                "web/cjs_lib.cjs": "module.exports = { makeId: () => 1 };\n",
                "web/cjs_use.cjs": (
                    "const path = require('path');\n"
                    "const { makeId } = require('./cjs_lib.cjs');\n"
                    "module.exports = { id: makeId(), sep: path.sep };\n"
                ),
            }
            for rel, content in files.items():
                full = os.path.join(tmp, rel.replace("/", os.sep))
                with open(full, "w", encoding="utf-8") as f:
                    f.write(content)

            # 1. Empty list fallback
            empty_rep = fc.check_cross_module_contracts(tmp, [])
            self.assertEqual(empty_rep["checked_files"], 0)
            self.assertEqual(empty_rep["drift_count"], 0)
            self.assertEqual(empty_rep["issues"], [])
            self.assertEqual(fc.format_contract_drift_block(empty_rep), "")

            # 2. Clean JS/MJS/CJS/TS/TSX + Python files: ZERO false positives on external packages or import type
            clean_list = [
                "pkg/core_mod.py",
                "pkg/clean_py.py",
                "web/api.mjs",
                "web/clean.mjs",
                "web/models.ts",
                "web/Card.tsx",
                "web/cjs_lib.cjs",
                "web/cjs_use.cjs",
            ]
            t0 = time.monotonic()
            clean_rep = fc.check_cross_module_contracts(tmp, clean_list)
            self.assertLess(time.monotonic() - t0, 3.0)
            self.assertEqual(clean_rep["drift_count"], 0, f"Unexpected false positive drift: {clean_rep['issues']}")
            self.assertEqual(clean_rep["issues"], [])
            self.assertGreaterEqual(clean_rep["checked_files"], 6)
            self.assertEqual(fc.format_contract_drift_block(clean_rep), "")

            # 3. Real drift detection across Python, MJS, and TS (with Windows backslash & POSIX paths)
            win_drift_py = "pkg" + "\\" + "drift_py.py"
            win_drift_mjs = "web" + "\\" + "drift.mjs"
            drift_list = clean_list + [win_drift_py, win_drift_mjs, "web/drift_ts.ts", "pkg/broken_syntax.py"]
            t1 = time.monotonic()
            drift_rep = fc.check_cross_module_contracts(tmp, drift_list)
            self.assertLess(time.monotonic() - t1, 3.0)
            self.assertGreaterEqual(drift_rep["drift_count"], 3, f"Expected >= 3 contract drifts, got: {drift_rep}")
            self.assertGreaterEqual(len(drift_rep["issues"]), 3)
            blob = json.dumps(drift_rep["issues"]) + "\n" + str(drift_rep.get("summary_md") or "")
            for sym in ("ghost_py_symbol", "missingJsExport", "missingTsExport"):
                self.assertIn(sym, blob, f"Missing expected drifted symbol '{sym}' in report")

            # 4. Plain-text formatter hygiene (no ## / ** / long dashes)
            block = fc.format_contract_drift_block(drift_rep)
            self.assertTrue(len(block) > 0)
            self.assertNotIn("## ", block)
            self.assertNotIn("**", block)
            self.assertFalse(arena_core.detect_long_dashes(block)["found"])
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_58_module5_foxswarm_memory(self):
        fm = self._load_sibling_module("foxswarm_memory")

        # 1. extract_task_stack_tokens: empty fallback, stack/studio/file tokens, Windows vs POSIX parity
        self.assertEqual(fm.extract_task_stack_tokens(""), set())
        self.assertEqual(fm.extract_task_stack_tokens(None, None, None), set())

        toks = fm.extract_task_stack_tokens(
            "Build responsive React TypeScript Playwright dashboard with SQLite queries",
            active_studios=["apps_web_ui"],
            files_touched=["web/components/Quota.tsx", "server/db.py"],
        )
        self.assertIsInstance(toks, set)
        self.assertTrue(all(isinstance(t, str) and t == t.lower() for t in toks))
        for expected in ("react", "playwright", "sqlite"):
            self.assertIn(expected, toks, f"Expected stack token '{expected}' in {toks}")

        win_path = "web" + "\\" + "components" + "\\" + "Quota.tsx"
        self.assertEqual(
            fm.extract_task_stack_tokens("Quota UI", files_touched=[win_path]),
            fm.extract_task_stack_tokens("Quota UI", files_touched=["web/components/Quota.tsx"]),
        )

        # 2. rank_memory_lessons: empty fallback & top_k=0
        self.assertEqual(fm.rank_memory_lessons([], "Build React dashboard"), [])
        self.assertEqual(fm.rank_memory_lessons(None, "Build React dashboard"), [])

        dict_blocks = [
            {"studio": "games", "date": "2026-12-10", "text": "Godot GDScript: verify project.godot physics tick rate."},
            {"studio": "3d_webgl", "date": "2026-12-11", "text": "Blender Cycles HDRI: ensure AgX tone mapping on GLB exports."},
            {"studio": "video_motion", "date": "2026-12-12", "text": "Remotion FFmpeg: target -14 LUFS loudness and CFR 60fps."},
            {"studio": "apps_web_ui", "date": "2026-12-15", "text": "React TypeScript Playwright: check 390px overflow and console errors."},
            {"studio": "apps_web_ui", "date": "2026-12-16", "text": "Playwright SQLite dashboard: verify React state hydration cleanly."},
            {"studio": "apps_web_ui", "date": "2026-12-14", "text": "General CSS layout spacing check."},
        ]
        str_blocks = [f"### [{b['studio']}] {b['date']}\n- {b['text']}" for b in dict_blocks]

        def _entry_text(entry) -> str:
            if isinstance(entry, dict):
                return " ".join(str(v) for v in entry.values() if isinstance(v, str))
            return str(entry)

        supported_modes = 0
        for blocks in (dict_blocks, str_blocks):
            try:
                ranked = fm.rank_memory_lessons(
                    blocks,
                    "Build responsive React TypeScript Playwright dashboard with SQLite",
                    active_studios=["apps_web_ui"],
                    files_touched=["web/App.tsx", "server/db.py"],
                    top_k=3,
                )
            except (TypeError, AttributeError):
                continue
            supported_modes += 1
            self.assertIsInstance(ranked, list)
            self.assertLessEqual(len(ranked), 3)
            self.assertGreaterEqual(len(ranked), 2)
            self.assertTrue(all(isinstance(item, dict) for item in ranked))
            top2_text = " ".join(_entry_text(x).lower() for x in ranked[:2])
            self.assertIn("playwright", top2_text)
            self.assertIn("react", top2_text)
            self.assertNotIn("blender", top2_text)
            self.assertNotIn("godot", top2_text)

            # top_k=0 returns empty list
            self.assertEqual(fm.rank_memory_lessons(blocks, "React", top_k=0), [])

            # Deterministic tie-breaking on equal-score lessons
            tied_in = (
                [
                    {"studio": "code_strategy", "text": "Pytest fixture rule alpha"},
                    {"studio": "code_strategy", "text": "Pytest fixture rule beta"},
                    {"studio": "code_strategy", "text": "Pytest fixture rule gamma"},
                ]
                if isinstance(blocks[0], dict)
                else [
                    "### [code_strategy]\n- Pytest fixture rule alpha",
                    "### [code_strategy]\n- Pytest fixture rule beta",
                    "### [code_strategy]\n- Pytest fixture rule gamma",
                ]
            )
            tie_a = fm.rank_memory_lessons(tied_in, "Run pytest fixtures", active_studios=["code_strategy"], top_k=3)
            tie_b = fm.rank_memory_lessons(tied_in, "Run pytest fixtures", active_studios=["code_strategy"], top_k=3)
            self.assertEqual(tie_a, tie_b, "Tie-breaking must be 100% deterministic")

        self.assertGreaterEqual(supported_modes, 1, "rank_memory_lessons must support dict or string memory blocks")

        # 3. Feature 5 budget enforcement & Stage 2 include_permanent=False regression check
        tmp_mem_dir = tempfile.mkdtemp(prefix="foxswarm_mem58_")
        try:
            mem_file = os.path.join(tmp_mem_dir, "lessons_learned.md")
            perm_lines = [
                f"- Permanent baseline rule #{i}: enforce deterministic verification and portable workspace hygiene."
                for i in range(1, 16)
            ]
            perm_block = "## [2026-01-01 00:00] [studios:global] Regles permanentes de base\n" + "\n".join(perm_lines)
            self.assertGreater(len(perm_block), 1200)
            mem_doc = (
                "# Lecons persistantes\n\n"
                + perm_block
                + "\n\n"
                + "## [2026-12-10 10:00] [studios:games] Godot Physics Tick\n"
                + "- Godot GDScript: lock physics tick rate at 60Hz and verify scene tree cleanup.\n\n"
                + "## [2026-12-15 11:00] [studios:apps_web_ui] TypeScript React State Safety\n"
                + "- React TypeScript dashboard: avoid stale closures and verify Playwright selectors.\n\n"
                + "## [2026-12-16 14:00] [studios:apps_web_ui] React Playwright Quota Audit\n"
                + "- React TypeScript Playwright: verify zero console errors and 390px layout width.\n\n"
                + "## [2026-12-17 09:30] [studios:apps_web_ui] SQLite Dashboard Hydration\n"
                + "- Playwright SQLite dashboard: keep React state hydration deterministic.\n"
            )
            with open(mem_file, "w", encoding="utf-8") as f:
                f.write(mem_doc)

            # (a) Default include_permanent=True strictly respects max_chars=450 (and 800) with clean boundary
            loaded_450 = arena_core.load_memory_lessons(
                active_studios=["apps_web_ui"],
                max_chars=450,
                memory_path=mem_file,
                raw_task="Build React TypeScript Playwright SQLite dashboard",
                files_touched=["web/App.tsx", "server/db.py"],
                top_k=5,
            )
            self.assertLessEqual(len(loaded_450), 450, f"load_memory_lessons exceeded max_chars=450: {len(loaded_450)}")
            self.assertTrue(len(loaded_450) > 0)

            loaded_800 = arena_core.load_memory_lessons(
                active_studios=["apps_web_ui"],
                max_chars=800,
                memory_path=mem_file,
                raw_task="Build React TypeScript Playwright SQLite dashboard",
                files_touched=["web/App.tsx", "server/db.py"],
                top_k=5,
            )
            self.assertLessEqual(len(loaded_800), 800, f"load_memory_lessons exceeded max_chars=800: {len(loaded_800)}")

            # (b) include_permanent=False surfaces top stack-matched non-permanent lessons inside 550-char budget
            loaded_stage2 = arena_core.load_memory_lessons(
                active_studios=["apps_web_ui"],
                max_chars=550,
                memory_path=mem_file,
                raw_task="Build React TypeScript Playwright SQLite dashboard",
                files_touched=["web/App.tsx", "server/db.py"],
                top_k=5,
                include_permanent=False,
            )
            self.assertLessEqual(len(loaded_stage2), 550)
            self.assertNotIn("Regles permanentes de base", loaded_stage2)
            self.assertIn("Playwright", loaded_stage2)
            self.assertIn("React", loaded_stage2)
            self.assertNotIn("Godot", loaded_stage2)
        finally:
            shutil.rmtree(tmp_mem_dir, ignore_errors=True)

    def test_59_module6_foxswarm_visual_diff_and_ui_isolation(self):
        vd = self._load_sibling_module("foxswarm_visual_diff")
        tmp_ws = tempfile.mkdtemp(prefix="foxswarm_vdiff_ws_")
        tmp_run = tempfile.mkdtemp(prefix="foxswarm_vdiff_run_")
        try:
            hero_p = os.path.join(tmp_ws, "hero_final.png")
            same_p = os.path.join(tmp_ws, "unchanged.png")
            resize_p = os.path.join(tmp_ws, "resized.png")
            mp4_p = os.path.join(tmp_ws, "clip.mp4")

            self._write_test_png(hero_p, 64, 48, (20, 60, 180, 255))
            self._write_test_png(same_p, 48, 48, (30, 30, 30, 255))
            self._write_test_png(resize_p, 64, 48, (40, 120, 80, 255))
            with open(mp4_p, "wb") as f:
                f.write(b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 32)

            # 1. Empty & missing artifact fallbacks
            self.assertEqual(vd.snapshot_round_visuals(tmp_run, 1, []), {})
            self.assertEqual(vd.snapshot_round_visuals(tmp_run, 1, [os.path.join(tmp_ws, "missing.png")]), {})
            self.assertEqual(vd.format_backstage_diff_block([]), "")

            # 2. snapshot_round_visuals: stores strictly under <run_dir>/tracks/round_visuals/, zero input mutation
            r1_arts = [hero_p.replace("\\", "/"), same_p, resize_p, mp4_p]
            r1_orig = list(r1_arts)
            snaps_r1 = vd.snapshot_round_visuals(tmp_run, 1, r1_arts)
            self.assertEqual(r1_arts, r1_orig, "snapshot_round_visuals must NEVER mutate verified_artifacts")
            self.assertIsInstance(snaps_r1, dict)
            self.assertGreaterEqual(len(snaps_r1), 3)

            rv_root = os.path.realpath(os.path.join(tmp_run, "tracks", "round_visuals"))
            for dst in snaps_r1.values():
                self.assertTrue(os.path.isfile(dst))
                self.assertEqual(
                    os.path.commonpath([rv_root, os.path.realpath(dst)]),
                    rv_root,
                    f"Round visual snapshot escaped backstage round_visuals dir: {dst}",
                )

            # 3. Round 2 edits: mutate hero_final.png & resized.png; leave unchanged.png byte-identical
            self._write_test_png(hero_p, 64, 48, (20, 60, 180, 255), box=(16, 12, 48, 36, (250, 250, 250, 255)))
            self._write_test_png(resize_p, 96, 64, (200, 80, 40, 255))

            r2_arts = [hero_p, same_p, resize_p]
            r2_orig = list(r2_arts)
            sheets = vd.build_backstage_before_after_sheets(
                tmp_run, 1, 2, snaps_r1, r2_arts, diff_threshold_pct=0.05
            )
            self.assertEqual(r2_arts, r2_orig, "build_backstage_before_after_sheets must NEVER mutate curr_artifacts")
            self.assertIsInstance(sheets, list)

            ba_root = os.path.realpath(os.path.join(tmp_run, "tracks", "before_after"))
            has_pil = importlib.util.find_spec("PIL") is not None
            if has_pil:
                self.assertGreaterEqual(len(sheets), 1, "Changed visual must produce a backstage before/after diff sheet")
                for sh in sheets:
                    self.assertIsInstance(sh, dict)
                    sh_path = str(
                        sh.get("sheet_path")
                        or sh.get("diff_sheet_path")
                        or sh.get("path")
                        or sh.get("output_path")
                        or ""
                    )
                    self.assertTrue(os.path.isfile(sh_path), f"Missing backstage diff sheet file: {sh}")
                    self.assertGreater(os.path.getsize(sh_path), 64)
                    self.assertEqual(
                        os.path.commonpath([ba_root, os.path.realpath(sh_path)]),
                        ba_root,
                        f"Diff sheet escaped backstage tracks/before_after dir: {sh_path}",
                    )

                # Identical image below diff_threshold_pct produces 0 sheets
                same_only_sheets = vd.build_backstage_before_after_sheets(
                    tmp_run, 1, 2, snaps_r1, [same_p], diff_threshold_pct=0.05
                )
                self.assertEqual(same_only_sheets, [], "Identical PNG below diff_threshold_pct must not emit a sheet")

                # format_backstage_diff_block: plain text, zero ## / ** / long dashes
                block = vd.format_backstage_diff_block(sheets)
                self.assertTrue(len(block) > 0)
                self.assertIn("before_after", block.replace("\\", "/"))
                self.assertNotIn("## ", block)
                self.assertNotIn("**", block)
                self.assertFalse(arena_core.detect_long_dashes(block)["found"])

            # Empty prev_snapshots degrades gracefully
            self.assertEqual(
                vd.build_backstage_before_after_sheets(tmp_run, 1, 2, {}, r2_arts, diff_threshold_pct=0.05),
                [],
            )

            # Strict UI isolation: backstage folders must NEVER leak outside <run_dir>/tracks/
            top_entries = set(os.listdir(tmp_run))
            self.assertNotIn("round_visuals", top_entries)
            self.assertNotIn("before_after", top_entries)
            self.assertNotIn("final_render", top_entries)
        finally:
            shutil.rmtree(tmp_ws, ignore_errors=True)
            shutil.rmtree(tmp_run, ignore_errors=True)

    def test_60_six_modules_loader_hygiene_and_e2e_backstage_isolation(self):
        expected_exports = {
            "foxswarm_fastpath": ("can_use_workspace_share", "resolve_direct_disjoint_write"),
            "foxswarm_pipeline": ("run_wave_with_pipelined_groups",),
            "foxswarm_probes_ext": (
                "probe_config_syntax_files",
                "probe_js_syntax_files",
                "probe_typescript_tsc",
                "scan_personal_path_leaks",
                "classify_mechanical_preflight_blockers",
            ),
            "foxswarm_contracts": ("check_cross_module_contracts", "format_contract_drift_block"),
            "foxswarm_memory": ("extract_task_stack_tokens", "rank_memory_lessons"),
            "foxswarm_visual_diff": (
                "snapshot_round_visuals",
                "build_backstage_before_after_sheets",
                "format_backstage_diff_block",
            ),
        }

        personal_user = bytes((102, 121, 97, 110, 105)).decode("ascii")
        concrete_user_path_re = re.compile(
            r"(?:[A-Za-z]:\\Users\\[A-Za-z0-9._-]+|[A-Za-z]:/Users/[A-Za-z0-9._-]+|/Users/[A-Za-z0-9._-]+|/home/[A-Za-z0-9._-]+)"
        )
        allowed_roots = set(getattr(sys, "stdlib_module_names", set())) | {
            "foxswarm_core",
            "foxswarm_fastpath",
            "foxswarm_pipeline",
            "foxswarm_probes_ext",
            "foxswarm_contracts",
            "foxswarm_memory",
            "foxswarm_visual_diff",
        }

        tmp_cwd = tempfile.mkdtemp(prefix="foxswarm_cwd60_")
        tmp_ws = tempfile.mkdtemp(prefix="foxswarm_e2e60_ws_")
        tmp_runs = tempfile.mkdtemp(prefix="foxswarm_e2e60_runs_")
        orig_cwd = os.getcwd()
        try:
            # 1. CWD-independent loading, AST/Py3.11 safety, stdlib purity, zero dashes/BOM/personal paths
            os.chdir(tmp_cwd)
            for mod_name, exports in expected_exports.items():
                mod_path = os.path.join(SCRIPTS_DIR, f"{mod_name}.py")
                self.assertTrue(os.path.isfile(mod_path), f"Missing module file: {mod_path}")
                with open(mod_path, "rb") as f:
                    raw_b = f.read()
                self.assertFalse(raw_b.startswith(b"\xef\xbb\xbf"), f"UTF-8 BOM found in {mod_name}.py")
                src = raw_b.decode("utf-8")
                tree = ast.parse(src, filename=mod_path)
                self.assertEqual(
                    self._find_py311_fstring_expr_backslashes(src),
                    [],
                    f"Py3.8-3.11 f-string backslash risk in {mod_name}.py",
                )
                self.assertFalse(arena_core.detect_long_dashes(src)["found"], f"Long dash found in {mod_name}.py")
                self.assertNotIn(personal_user, src.lower(), f"Personal user token found in {mod_name}.py")
                self.assertIsNone(concrete_user_path_re.search(src), f"Concrete personal path in {mod_name}.py")

                mod_allowed = allowed_roots | ({"PIL"} if mod_name == "foxswarm_visual_diff" else set())
                for node in ast.walk(tree):
                    if isinstance(node, ast.Import):
                        for alias in node.names:
                            root = alias.name.split(".")[0]
                            self.assertIn(root, mod_allowed, f"Non-stdlib import '{root}' in {mod_name}.py")
                    elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
                        root = node.module.split(".")[0]
                        self.assertIn(root, mod_allowed, f"Non-stdlib from-import '{root}' in {mod_name}.py")

                mod = self._load_sibling_module(mod_name)
                for fn_name in exports:
                    self.assertTrue(
                        callable(getattr(mod, fn_name, None)),
                        f"Missing or non-callable export {mod_name}.{fn_name}",
                    )

            # 2. Wiring presence across foxswarm_core.py + foxswarm_workflow.py
            with open(os.path.join(SCRIPTS_DIR, "foxswarm_core.py"), encoding="utf-8") as f:
                core_src = f.read()
            with open(os.path.join(SCRIPTS_DIR, "foxswarm_workflow.py"), encoding="utf-8") as f:
                wf_src = f.read()
            ast.parse("async def _wf():\n" + "\n".join("    " + ln for ln in wf_src.splitlines()))
            combined_engine = core_src + "\n" + wf_src
            for mod_name in expected_exports:
                self.assertIn(mod_name, combined_engine, f"Module {mod_name} not wired into foxswarm_core/workflow")

            # 3. Docs & CHANGELOG hygiene (when full repo docs/ are present alongside plugin scripts)
            if os.path.isdir(os.path.join(PLUGIN_ROOT, "docs")):
                doc_paths = (
                    os.path.join(PLUGIN_ROOT, "docs", "ARCHITECTURE.md"),
                    os.path.join(PLUGIN_ROOT, "docs", "WORKFLOW_STAGES.md"),
                    os.path.join(PLUGIN_ROOT, "CHANGELOG.md"),
                )
                docs_combined = ""
                for dp in doc_paths:
                    with open(dp, "rb") as f:
                        db = f.read()
                    self.assertFalse(db.startswith(b"\xef\xbb\xbf"), f"UTF-8 BOM in {os.path.basename(dp)}")
                    dt = db.decode("utf-8")
                    self.assertFalse(arena_core.detect_long_dashes(dt)["found"], f"Long dash in {os.path.basename(dp)}")
                    self.assertNotIn(personal_user, dt.lower(), f"Personal user token in {os.path.basename(dp)}")
                    self.assertIsNone(concrete_user_path_re.search(dt), f"Concrete personal path in {os.path.basename(dp)}")
                    docs_combined += "\n" + dt
                for mod_name in expected_exports:
                    self.assertIn(mod_name, docs_combined, f"Module {mod_name} not documented in docs/CHANGELOG")

            # 4. E2E Visual 2-round workflow run: strict backstage-only invariant for visual diffs
            hero_png = os.path.join(tmp_ws, "hero_final.png")
            self._write_test_png(hero_png, 64, 48, (20, 60, 180, 255))

            def _on_visual_stage(key, _role, _rid, rep):
                if key.startswith(("stage_2_compete", "stage_2_synth")):
                    rep["files_touched"] = ["hero_final.png"]
                    rep["rendered_artifacts"] = [hero_png]
                elif key.startswith("stage_3_r1_improve"):
                    self._write_test_png(hero_png, 64, 48, (20, 60, 180, 255), box=(12, 10, 52, 38, (255, 255, 255, 255)))
                    rep["files_touched"] = ["hero_final.png"]
                    rep["rendered_artifacts"] = [hero_png]

            os.chdir(tmp_ws)
            r_e2e = self._run_workflow_harness(
                {
                    **self._sharpened_fast_fields(),
                    "task": "Verify backstage visual diff isolation across Round 1 and Round 2",
                    "goal_title": "Backstage Visual Diff Isolation",
                    "goal_subtitle": "Keep diff sheets strictly backstage for Jury only",
                    "studios": "apps_web_ui",
                    "apply_to_workspace": False,
                    "git_safety": False,
                    "save_memory": False,
                    "use_trajectory": False,
                    "judges_count": 1,
                    "max_rounds": 2,
                    "runs_dir": tmp_runs,
                    "tracks": [
                        {
                            "name": "HeroVisual",
                            "strategy": "Render hero_final.png cleanly",
                            "owned_scope": "hero_final.png",
                            "deliverable_contract": "Produce verified hero_final.png.",
                        }
                    ],
                },
                stub_overrides={"judge_scores": [84, 96], "on_stage_reply": _on_visual_stage},
            )
            self.assertEqual(r_e2e["result"]["rounds_run"], 2)
            self.assertTrue(r_e2e["result"]["blind_audit"]["approved"])

            # Backstage visual diff paths must NEVER leak into final_render_ready or UI-facing rendered_artifacts
            fr_events = [e["data"] for e in r_e2e["events"] if e["type"] == "final_render_ready"]
            self.assertGreaterEqual(len(fr_events), 1)
            for ev in fr_events:
                for path_str in [ev.get("primary_path", "")] + list(ev.get("artifacts") or []):
                    norm_p = str(path_str).replace("\\", "/").lower()
                    self.assertNotIn("before_after", norm_p, f"Backstage diff leaked into final_render_ready: {path_str}")
                    self.assertNotIn("round_visuals", norm_p, f"Backstage snapshot leaked into final_render_ready: {path_str}")
            for path_str in list(r_e2e["result"].get("final_render_artifacts") or []) + list(
                (r_e2e["state"].get("best_champion") or {}).get("rendered_artifacts") or []
            ):
                norm_p = str(path_str).replace("\\", "/").lower()
                self.assertNotIn("before_after", norm_p, f"Backstage diff leaked into rendered_artifacts: {path_str}")
                self.assertNotIn("round_visuals", norm_p, f"Backstage snapshot leaked into rendered_artifacts: {path_str}")
            for call in r_e2e["calls"]:
                self.assertFalse(arena_core.detect_long_dashes(call["prompt"])["found"])
        finally:
            os.chdir(orig_cwd)
            for d in (tmp_cwd, tmp_ws, tmp_runs):
                shutil.rmtree(d, ignore_errors=True)

    def test_61_round2_adversarial_edge_cases_and_security(self):
        import concurrent.futures
        import subprocess as sp

        # 1. Isolated unregistered importlib load of foxswarm_contracts.py must succeed on Python 3.12+
        unreg_name = "_foxswarm_contracts_unreg_probe"
        sys.modules.pop(unreg_name, None)
        c_path = os.path.join(SCRIPTS_DIR, "foxswarm_contracts.py")
        c_spec = importlib.util.spec_from_file_location(unreg_name, c_path)
        c_mod = importlib.util.module_from_spec(c_spec)
        c_spec.loader.exec_module(c_mod)
        self.assertNotIn(unreg_name, sys.modules)
        self.assertTrue(callable(c_mod.check_cross_module_contracts))

        # 2. Thread-safe concurrent load_sibling_module under ThreadPoolExecutor
        sys.modules.pop("foxswarm_fastpath", None)
        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
            futs = [pool.submit(arena_core.load_sibling_module, "foxswarm_fastpath") for _ in range(16)]
            mods = [f.result() for f in futs]
        self.assertTrue(all(m is not None and callable(getattr(m, "can_use_workspace_share", None)) for m in mods))
        self.assertEqual(len({id(m) for m in mods}), 1)

        # 3. foxswarm_probes_ext: boundary containment, empty work_dir, forward-slash PII, BatBadBut, alt timeout
        pe = self._load_sibling_module("foxswarm_probes_ext")
        tmp_parent = tempfile.mkdtemp(prefix="foxswarm_r2_sec_")
        try:
            ws_dir = os.path.join(tmp_parent, "ws")
            out_dir = os.path.join(tmp_parent, "outside")
            os.makedirs(ws_dir, exist_ok=True)
            os.makedirs(out_dir, exist_ok=True)
            evil_js = os.path.join(out_dir, "evil.js")
            with open(evil_js, "w", encoding="utf-8") as f:
                f.write("function broken( {\n")
            good_js = os.path.join(ws_dir, "ok.js")
            with open(good_js, "w", encoding="utf-8") as f:
                f.write("const ok = 1;\n")
            out_ts = os.path.join(out_dir, "out.ts")
            with open(out_ts, "w", encoding="utf-8") as f:
                f.write("export const x: number = 'bad';\n")
            with open(os.path.join(tmp_parent, "tsconfig.json"), "w", encoding="utf-8") as f:
                f.write('{"compilerOptions": {"noEmit": true}}\n')
            with open(os.path.join(tmp_parent, "package.json"), "w", encoding="utf-8") as f:
                f.write('{"type": "module"}\n')

            invoked_cmds = []

            def _rec_runner(cmd, **_kw):
                invoked_cmds.append(list(cmd))
                return sp.CompletedProcess(cmd, 0, "", "")

            errs_escape = pe.probe_js_syntax_files(
                ["../outside/evil.js", evil_js, "ok.js"],
                ws_dir,
                "node",
                subprocess_runner=_rec_runner,
            )
            self.assertEqual(errs_escape, [])
            self.assertEqual(len(invoked_cmds), 1)
            self.assertTrue(os.path.realpath(invoked_cmds[0][-1]) == os.path.realpath(good_js))

            # Empty work_dir must NOT walk upward to parent tsconfig.json or package.json
            self.assertEqual(pe._find_nearest_tsconfig(out_ts, ""), "")
            self.assertIsNone(pe._nearest_package_type(good_js, "", {}))

            # Windows forward-slash path produces strictly 1 win_user_path hit (no duplicate macos_user_path)
            win_fwd = "C:" + "/" + "Users" + "/" + "devuser" + "/project/app.py"
            fwd_hits = pe.scan_personal_path_leaks(f'P = "{win_fwd}"\n', "cfg.py")
            self.assertEqual(len(fwd_hits), 1, f"Expected single hit without macOS duplicate, got: {fwd_hits}")
            self.assertIn("win_user_path", fwd_hits[0])
            self.assertNotIn("devuser", fwd_hits[0])

            # Fallback scan_personal_path_leaks in foxswarm_core redacts username
            orig_loader = arena_core.load_sibling_module
            try:
                arena_core.load_sibling_module = lambda _name: None
                fb_hits = arena_core.scan_personal_path_leaks(f'P = "{win_fwd}"\n', "cfg.py")
                self.assertEqual(len(fb_hits), 1)
                self.assertIn("<redacted>", fb_hits[0])
                self.assertNotIn("devuser", fb_hits[0])
            finally:
                arena_core.load_sibling_module = orig_loader

            # Windows .cmd BatBadBut metacharacter guard skips unsafe cfg_path containing '&'
            amp_ws = os.path.join(tmp_parent, "ws_a&b")
            os.makedirs(amp_ws, exist_ok=True)
            amp_ts = os.path.join(amp_ws, "mod.mts")
            with open(amp_ts, "w", encoding="utf-8") as f:
                f.write("export const n: number = 1;\n")
            with open(os.path.join(amp_ws, "tsconfig.json"), "w", encoding="utf-8") as f:
                f.write('{"compilerOptions": {"noEmit": true}}\n')
            orig_resolve_tsc = pe._resolve_tsc_command
            cmd_called = []
            try:
                pe._resolve_tsc_command = lambda _d, _w: [os.path.join(amp_ws, "tsc.cmd")]
                res_cmd = pe.probe_typescript_tsc(
                    ["mod.mts"],
                    amp_ws,
                    subprocess_runner=lambda cmd, **_k: cmd_called.append(cmd) or sp.CompletedProcess(cmd, 0, "", ""),
                )
                self.assertEqual(res_cmd["status"], "skipped")
                self.assertEqual(res_cmd["reason"], "unsafe_cmd_path")
                self.assertEqual(cmd_called, [])
            finally:
                pe._resolve_tsc_command = orig_resolve_tsc

            # Alt-extension timeout in probe_js_syntax_files must NOT append a false syntax error
            esm_js = os.path.join(ws_dir, "esm_mod.js")
            with open(esm_js, "w", encoding="utf-8") as f:
                f.write("export const v = 1;\n")
            call_n = [0]

            def _timeout_alt_runner(cmd, **_kw):
                call_n[0] += 1
                if call_n[0] == 1:
                    return sp.CompletedProcess(cmd, 1, "", "SyntaxError: Cannot use import statement outside a module\n")
                raise sp.TimeoutExpired(cmd, 0.8)

            timeout_errs = pe.probe_js_syntax_files(["esm_mod.js"], ws_dir, "node", subprocess_runner=_timeout_alt_runner)
            self.assertEqual(timeout_errs, [])

            # .mts/.cts picked up by run_local_preflight_probes + 5-tuple tsc cache eviction on failed fp
            mts_file = os.path.join(ws_dir, "calc.mts")
            with open(mts_file, "w", encoding="utf-8") as f:
                f.write("export const x = 1; // clean\n")
            mts_fp = arena_core._file_fingerprint(mts_file)
            probe_cache = {
                "tsc": {
                    ("tsc", "cfg", None, None, (mts_fp,)): True,
                    ("tsc", "other_cfg", None, None, (("other", 1, 1),)): True,
                }
            }
            arena_core._evict_failed_fps_from_cache(probe_cache, {mts_fp})
            self.assertEqual(len(probe_cache["tsc"]), 1)
            self.assertIn(("tsc", "other_cfg", None, None, (("other", 1, 1),)), probe_cache["tsc"])

            # enforce_dual_caps: co-occurring secret_hits + personal_path_hits under strict_benchmark=False
            capped = arena_core.enforce_dual_caps(
                [{"score": 95, "concrete_proof_verified": True, "world_benchmark_passed": True}],
                strict_proof=True,
                strict_benchmark=False,
                static_errors={
                    "secret_hits": ["env.ts (github_token)"],
                    "personal_path_hits": ["cfg.py:1: personal path leak (win_user_path: C:\\Users\\<redacted>)"],
                },
            )
            self.assertEqual(capped[0]["score"], 75)
            self.assertIn("secret_leak_cap_75", capped[0]["caps_applied"])
            self.assertIn("personal_path_cap_75", capped[0]["caps_applied"])
            joined_blk = "\n".join(capped[0]["blocking_issues"])
            self.assertIn("secret or API key", joined_blk)
            self.assertIn("Personal user path leak", joined_blk)
        finally:
            shutil.rmtree(tmp_parent, ignore_errors=True)

        # 4. foxswarm_contracts: division-vs-regex, cyclic re-exports, deep templates, TS generic arrows
        fc = self._load_sibling_module("foxswarm_contracts")
        tmp_c = tempfile.mkdtemp(prefix="foxswarm_r2_contracts_")
        try:
            os.makedirs(os.path.join(tmp_c, "js"), exist_ok=True)
            os.makedirs(os.path.join(tmp_c, "pypkg"), exist_ok=True)
            c_files = {
                "js/div_mod.ts": (
                    "export function half(x: number) { return (x) / 2; } // trailing division comment\n"
                    "export function checkRe(s: string) { if (s) /abc\\/def/.test(s); const fn = (v: string) => /xyz/.test(v); return fn(s); }\n"
                    "export const pair = <A, B>(a: A, b: B): Record<string, unknown> => ({ a, b });\n"
                    "export const cmpA = 1 < 2, cmpB = 3 > 1;\n"
                    "export function keptAfterDiv() { return 42; }\n"
                ),
                "js/use_div.ts": (
                    "import { half, checkRe, pair, cmpA, cmpB, keptAfterDiv } from './div_mod';\n"
                    "export const res = [half, checkRe, pair, cmpA, cmpB, keptAfterDiv];\n"
                ),
                "js/bad_generic_import.ts": (
                    "import { B } from './div_mod';\n"
                    "export const bad = B;\n"
                ),
                "js/cyc_a.ts": "export const A_SYM = 1;\nexport * from './cyc_b';\n",
                "js/cyc_b.ts": "export const B_SYM = 2;\nexport * from './cyc_a';\n",
                "js/use_cyc.ts": (
                    "import { B_SYM } from './cyc_a';\n"
                    "import { A_SYM } from './cyc_b';\n"
                    "export const both = [A_SYM, B_SYM];\n"
                ),
                "js/deep_tpl.js": (
                    "export const tpl = " + ("`${" * 200) + "1" + ("}`" * 200) + ";\n"
                    "export const okAfterTpl = true;\n"
                ),
                "pypkg/__init__.py": "",
                "pypkg/cyc_a.py": "A_VAL = 1\nfrom .cyc_b import *\n",
                "pypkg/cyc_b.py": "B_VAL = 2\nfrom .cyc_a import *\n",
                "pypkg/use_cyc.py": "from .cyc_a import B_VAL\nfrom .cyc_b import A_VAL\n",
            }
            for rel, content in c_files.items():
                with open(os.path.join(tmp_c, rel.replace("/", os.sep)), "w", encoding="utf-8") as f:
                    f.write(content)

            clean_r2 = fc.check_cross_module_contracts(
                tmp_c,
                ["js/div_mod.ts", "js/use_div.ts", "js/use_cyc.ts", "js/deep_tpl.js", "pypkg/use_cyc.py"],
            )
            self.assertEqual(clean_r2["drift_count"], 0, f"Unexpected drift on valid R2 edge cases: {clean_r2['issues']}")

            # B must NOT be spuriously exported by `export const pair = <A, B>(...)`
            bad_gen = fc.check_cross_module_contracts(tmp_c, ["js/bad_generic_import.ts"])
            self.assertEqual(bad_gen["drift_count"], 1)
            self.assertEqual(bad_gen["issues"][0]["symbol"], "B")

            # Deeply nested destructuring must not raise RecursionError
            deep_destr = ("{a:" * 150) + "leaf" + ("}" * 150)
            self.assertIsInstance(fc._extract_destructuring_bindings(deep_destr), set)
        finally:
            shutil.rmtree(tmp_c, ignore_errors=True)

        # 5. foxswarm_visual_diff: DecompressionBombError and corrupt PNG must not abort remaining valid pairs
        vd = self._load_sibling_module("foxswarm_visual_diff")
        if getattr(vd, "HAS_PILLOW", False) and getattr(vd, "Image", None) is not None:
            tmp_vd_ws = tempfile.mkdtemp(prefix="foxswarm_r2_vd_ws_")
            tmp_vd_run = tempfile.mkdtemp(prefix="foxswarm_r2_vd_run_")
            try:
                bomb_p = os.path.join(tmp_vd_ws, "bomb.png")
                corrupt_p = os.path.join(tmp_vd_ws, "corrupt.png")
                valid_p = os.path.join(tmp_vd_ws, "valid.png")
                self._write_test_png(bomb_p, 48, 48, (10, 20, 30, 255))
                self._write_test_png(corrupt_p, 48, 48, (10, 20, 30, 255))
                self._write_test_png(valid_p, 48, 48, (10, 20, 30, 255))

                snaps = vd.snapshot_round_visuals(tmp_vd_run, 1, [bomb_p, corrupt_p, valid_p])
                self._write_test_png(bomb_p, 48, 48, (200, 200, 200, 255))
                with open(corrupt_p, "wb") as f:
                    f.write(b"\x89PNG\r\n\x1a\nTRUNCATED_CORRUPT")
                self._write_test_png(valid_p, 48, 48, (220, 40, 40, 255))

                orig_open = vd.Image.open

                def _bomb_open(path, *a, **kw):
                    if os.path.basename(str(path)).endswith("bomb.png"):
                        raise vd.Image.DecompressionBombError("synthetic_decompression_bomb")
                    return orig_open(path, *a, **kw)

                vd.Image.open = _bomb_open
                try:
                    sheets = vd.build_backstage_before_after_sheets(
                        tmp_vd_run, 1, 2, snaps, [bomb_p, corrupt_p, valid_p], diff_threshold_pct=0.05
                    )
                finally:
                    vd.Image.open = orig_open

                self.assertEqual(len(sheets), 1, f"Expected 1 valid sheet after skipping bomb & corrupt PNG, got {sheets}")
                self.assertEqual(sheets[0]["label"], "valid")
            finally:
                shutil.rmtree(tmp_vd_ws, ignore_errors=True)
                shutil.rmtree(tmp_vd_run, ignore_errors=True)

        # 6. foxswarm_workflow: multi-wave monotonic group numbering, BaseException outcome safety, explicit_safety_waived telemetry
        tmp_wf_ws = tempfile.mkdtemp(prefix="foxswarm_r2_wf_ws_")
        tmp_wf_runs = tempfile.mkdtemp(prefix="foxswarm_r2_wf_runs_")
        orig_cwd = os.getcwd()
        try:
            os.makedirs(os.path.join(tmp_wf_ws, "mods"), exist_ok=True)
            tracks_20 = []
            for i in range(1, 21):
                rel = f"mods/m{i}.py"
                with open(os.path.join(tmp_wf_ws, "mods", f"m{i}.py"), "w", encoding="utf-8") as f:
                    f.write(f"V = {i}\n")
                tracks_20.append({
                    "name": f"Mod{i}",
                    "strategy": f"Update {rel}",
                    "owned_scope": rel,
                    "deliverable_contract": f"Update {rel} cleanly.",
                })

            os.chdir(tmp_wf_ws)
            r_wf = self._run_workflow_harness(
                {
                    **self._sharpened_fast_fields(),
                    "task": "Parallel build 20 independent modules with pipelined synthesis",
                    "goal_title": "Multi-Wave Pipeline Monotonic Groups",
                    "goal_subtitle": "Verify unique G1/G2 labels and explicit_safety_waived telemetry",
                    "studios": "code_strategy",
                    "execution_mode": "parallel_builders",
                    "apply_to_workspace": True,
                    "git_safety": False,
                    "backup_safety": False,
                    "save_memory": False,
                    "use_trajectory": False,
                    "wave_size": 10,
                    "judges_count": 1,
                    "max_rounds": 1,
                    "runs_dir": tmp_wf_runs,
                    "tracks": tracks_20,
                },
                stub_overrides={"judge_scores": [95]},
            )
            plan_evs = [e["data"] for e in r_wf["events"] if e["type"] == "plan_ready"]
            self.assertTrue(plan_evs)
            self.assertEqual(plan_evs[0].get("direct_disjoint_reason"), "explicit_safety_waived")

            group_roles = [c["role"] for c in r_wf["calls"] if str(c.get("key") or "").startswith("stage_2_semi")]
            self.assertGreaterEqual(len(group_roles), 2, f"Expected >=2 pipelined groups across 2 waves, got {group_roles}")
            self.assertEqual(len(group_roles), len(set(group_roles)), f"Duplicate multi-wave group labels: {group_roles}")
            self.assertTrue(any("G1" in r for r in group_roles) and any("G2" in r for r in group_roles), f"Expected monotonic G1/G2 roles, got {group_roles}")

            # Verify BaseException inside pipelined outcomes never crashes workflow normalization
            pl_mod = self._load_sibling_module("foxswarm_pipeline")
            orig_pipe_fn = pl_mod.run_wave_with_pipelined_groups
            pipe_invoked = [False]

            async def _pipe_with_raw_exc(wave_angles, run_comp_fn, run_group_fn, write_track_fn, **kw):
                pipe_invoked[0] = True
                res = await orig_pipe_fn(wave_angles, run_comp_fn, run_group_fn, write_track_fn, **kw)
                if res["outcomes"]:
                    res["outcomes"][0] = RuntimeError("raw_pipeline_exception")
                return res

            pl_mod.run_wave_with_pipelined_groups = _pipe_with_raw_exc
            try:
                r_exc = self._run_workflow_harness(
                    {
                        **self._sharpened_fast_fields(),
                        "task": "Parallel build 11 modules with raw exception outcome",
                        "goal_title": "Pipeline BaseException Normalization",
                        "goal_subtitle": "Normalize non-dict outcomes safely",
                        "studios": "code_strategy",
                        "execution_mode": "parallel_builders",
                        "apply_to_workspace": False,
                        "git_safety": False,
                        "backup_safety": False,
                        "save_memory": False,
                        "use_trajectory": False,
                        "wave_size": 11,
                        "judges_count": 1,
                        "max_rounds": 1,
                        "runs_dir": tmp_wf_runs,
                        "tracks": tracks_20[:11],
                    },
                    stub_overrides={"judge_scores": [95]},
                )
                self.assertTrue(pipe_invoked[0], "Expected pipelined wave runner to execute")
                self.assertTrue(r_exc["result"]["blind_audit"]["approved"])
            finally:
                pl_mod.run_wave_with_pipelined_groups = orig_pipe_fn
        finally:
            os.chdir(orig_cwd)
            for d in (tmp_wf_ws, tmp_wf_runs):
                shutil.rmtree(d, ignore_errors=True)


    def test_62_shared_contracts_why_rationale_and_e2e(self):
        # 1. Single-entry parsing: plain string, pipes without why, inline | why:/| rationale:, dicts, multiline, hygiene
        self.assertIsNone(arena_core.parse_shared_contract_entry(None))
        self.assertIsNone(arena_core.parse_shared_contract_entry("   "))
        self.assertIsNone(arena_core.parse_shared_contract_entry({"contract": "  ", "why": "orphan"}))

        plain = arena_core.parse_shared_contract_entry("DOM Contract: #gHideInactive")
        self.assertEqual(plain, {"contract": "DOM Contract: #gHideInactive", "why": ""})

        pipe_enum = arena_core.parse_shared_contract_entry("Status enum: running | done | failed")
        self.assertEqual(pipe_enum, {"contract": "Status enum: running | done | failed", "why": ""})

        inline_why = arena_core.parse_shared_contract_entry(
            "Keep #gHideInactive scoped to live cards | why: prevents hiding replay | history nodes"
        )
        self.assertEqual(
            inline_why,
            {
                "contract": "Keep #gHideInactive scoped to live cards",
                "why": "prevents hiding replay | history nodes",
            },
        )

        inline_rat = arena_core.parse_shared_contract_entry(
            "## **Keep** v1 payload \u2014 frozen | RATIONALE: **Why:** external clients parse \u2013 legacy keys"
        )
        self.assertEqual(
            inline_rat,
            {"contract": "Keep v1 payload - frozen", "why": "external clients parse - legacy keys"},
        )

        empty_inline_why = arena_core.parse_shared_contract_entry("Keep export foo | why:   ")
        self.assertEqual(empty_inline_why, {"contract": "Keep export foo", "why": ""})

        multiline_rt = arena_core.parse_shared_contract_entry("Keep queue isolated\n  Why: prevents event loop starvation")
        self.assertEqual(
            multiline_rt,
            {"contract": "Keep queue isolated", "why": "prevents event loop starvation"},
        )

        dict_std = arena_core.parse_shared_contract_entry(
            {"contract": "Separate read/write stores", "why": "Why: prevents monitor lock contention"}
        )
        self.assertEqual(
            dict_std,
            {"contract": "Separate read/write stores", "why": "prevents monitor lock contention"},
        )

        dict_none_why = arena_core.parse_shared_contract_entry({"contract": "Freeze API route", "why": None})
        self.assertEqual(dict_none_why, {"contract": "Freeze API route", "why": ""})

        dict_alias = arena_core.parse_shared_contract_entry(
            {"rule": "Keep GIT_INDEX_FILE isolated", "rationale": "avoids mutating user staging area"}
        )
        self.assertEqual(
            dict_alias,
            {"contract": "Keep GIT_INDEX_FILE isolated", "why": "avoids mutating user staging area"},
        )

        dict_embedded = arena_core.parse_shared_contract_entry(
            {"contract": "Pin .is-expanded class | why: CSS grid 0fr-to-1fr transition hooks onto it"}
        )
        self.assertEqual(
            dict_embedded,
            {
                "contract": "Pin .is-expanded class",
                "why": "CSS grid 0fr-to-1fr transition hooks onto it",
            },
        )

        # 2. normalize_shared_contracts: mixed formats, JSON string, malformed '{...}' literal, tuple, dedupe + upgrade
        norm = arena_core.normalize_shared_contracts([
            "DOM Contract: #gHideInactive",
            {"contract": "dom contract: #ghideinactive", "why": "keeps historical replay visible"},
            "Export buildSnapshot() | why: sidecar and MCP App import the same helper",
            {"rule": "Zero BOM in patch exports", "rationale": "git apply rejects UTF-8 BOM headers"},
            {"contract": "", "why": "skip empty"},
            "Status enum: ok | warn | fail",
        ])
        self.assertEqual(
            norm,
            [
                {"contract": "DOM Contract: #gHideInactive", "why": "keeps historical replay visible"},
                {"contract": "Export buildSnapshot()", "why": "sidecar and MCP App import the same helper"},
                {"contract": "Zero BOM in patch exports", "why": "git apply rejects UTF-8 BOM headers"},
                {"contract": "Status enum: ok | warn | fail", "why": ""},
            ],
        )

        json_norm = arena_core.normalize_shared_contracts(
            json.dumps([{"contract": "API v2", "why": "keeps old clients working"}, "Plain rule"])
        )
        self.assertEqual(len(json_norm), 2)
        self.assertEqual(json_norm[0]["why"], "keeps old clients working")
        self.assertEqual(json_norm[1], {"contract": "Plain rule", "why": ""})

        brace_literal = arena_core.normalize_shared_contracts(
            "{status, data} response shape | why: backward-compatible wire payload"
        )
        self.assertEqual(
            brace_literal,
            [{"contract": "{status, data} response shape", "why": "backward-compatible wire payload"}],
        )

        tuple_norm = arena_core.normalize_shared_contracts(("Keep port 4577", {"contract": "Keep port 4577", "why": "pinned client default"}))
        self.assertEqual(tuple_norm, [{"contract": "Keep port 4577", "why": "pinned client default"}])

        # 3. Formatting helpers: exact '- <contract>' + '  Why: <rationale>' layout, no empty Why line, guard line
        bullets = arena_core.format_shared_contracts_bullets([
            "Plain contract only",
            {"contract": "Keep #gHideInactive scoped", "why": "avoids hiding replay steps"},
        ])
        self.assertEqual(
            bullets,
            "- Plain contract only\n- Keep #gHideInactive scoped\n  Why: avoids hiding replay steps",
        )
        self.assertEqual(arena_core.format_shared_contracts_bullets([]), "- (none)")
        self.assertEqual(arena_core.format_shared_contracts_block([]), "")

        block = arena_core.format_shared_contracts_block([
            {"contract": "## **Keep** #gHideInactive \u2014 live only", "why": "**Avoids** hiding replay \u2013 steps"},
            "Plain invariant",
        ])
        self.assertTrue(block.startswith("Shared Contracts (Must Honor)\n"))
        self.assertIn('never refactor away or "clean up" a contract backed by a Why rationale', block)
        self.assertIn("- Keep #gHideInactive - live only\n  Why: Avoids hiding replay - steps", block)
        self.assertIn("\n- Plain invariant", block)
        self.assertFalse(block.endswith("Why: "))
        self.assertNotIn("##", block)
        self.assertNotIn("**", block)
        self.assertFalse(arena_core.detect_long_dashes(block)["found"])

        # 4. filter_contracts_for_scope: matches tokens in BOTH contract and why, keeps string/dict compatibility
        mixed_many = [
            {"contract": "Pin #gHideInactive live filter", "why": "prevents ui/graph.js replay regression"},
            {"contract": "Keep SQLite WAL read-only", "why": "shared/backend_core.mjs runs concurrent readers"},
        ] + [{"contract": f"Backend rule {i}", "why": "isolated storage layer"} for i in range(6)]
        scoped_dicts = arena_core.filter_contracts_for_scope(mixed_many, owned_scope="ui/graph.js", angle_name="Graph")
        self.assertEqual(len(scoped_dicts), 1)
        self.assertEqual(scoped_dicts[0]["contract"], "Pin #gHideInactive live filter")
        self.assertIn("ui/graph.js", scoped_dicts[0]["why"])

        inline_many = [
            "Keep replay flag isolated | why: ui/graph.js scrubber restores it on Live return"
        ] + [f"Storage contract {i}: backend_core.mjs" for i in range(7)]
        scoped_strs = arena_core.filter_contracts_for_scope(inline_many, owned_scope="ui/graph.js", angle_name="Graph")
        self.assertEqual(len(scoped_strs), 1)
        self.assertIsInstance(scoped_strs[0], str)
        self.assertIn("ui/graph.js", scoped_strs[0])

        # 5. build_fast_start_director_pack + build_run_brief_document
        blend = arena_core.detect_and_blend_studios("Python orchestration", ARENA_ROOT, self.profiles, explicit_studios="code_strategy")
        pack = arena_core.build_fast_start_director_pack(
            "Add why rationale support",
            "Shared Contracts Rationale",
            "Preserve intentional boundaries",
            [{"name": "Core", "strategy": "Implement parser", "owned_scope": "foxswarm_core.py", "deliverable_contract": "Export helpers."}],
            shared_contracts=[
                "Plain contract",
                "Keep inline parser | why: Fast-Start callers pass compact strings",
                {"rule": "Keep dict format", "rationale": "Stage 1 Director emits structured JSON"},
            ],
            studio_blend=blend,
        )
        self.assertEqual(len(pack["shared_contracts"]), 3)
        self.assertEqual(pack["shared_contracts"][1]["why"], "Fast-Start callers pass compact strings")
        self.assertEqual(pack["shared_contracts"][2]["why"], "Stage 1 Director emits structured JSON")
        brief_doc = arena_core.build_run_brief_document(
            raw_task="Add why support",
            director_pack=pack,
            studio_rules_text="- Silent QA only",
            shared_contracts=pack["shared_contracts"],
        )
        self.assertIn("Shared Cross-Module Contracts", brief_doc)
        self.assertIn('never refactor away or "clean up"', brief_doc)
        self.assertIn("- Plain contract\n- Keep inline parser\n  Why: Fast-Start callers pass compact strings", brief_doc)
        self.assertIn("- Keep dict format\n  Why: Stage 1 Director emits structured JSON", brief_doc)
        self.assertFalse(arena_core.detect_long_dashes(brief_doc)["found"])

        # 6. End-to-End workflow verification across Stage 1 Director, brief.md, Stage 2 Builders/Group/Lead, Stage 3 Judges/Improver
        tmp_runs = tempfile.mkdtemp(prefix="foxswarm_why_e2e_")
        try:
            # A. Stage 1 Director emits structured {contract, why} -> canonical state + Builders/Lead/Judges/Improver/brief.md
            r_dir = self._run_workflow_harness(
                {
                    "task": "Refactor cross-module contracts cleanly",
                    "studios": "code_strategy",
                    "apply_to_workspace": False,
                    "git_safety": False,
                    "save_memory": False,
                    "use_trajectory": False,
                    "enable_grounding": False,
                    "judges_count": 2,
                    "max_rounds": 2,
                    "runs_dir": tmp_runs,
                },
                stub_overrides={
                    "director_execution_mode": "compete",
                    "director_shared_contracts": [
                        {
                            "contract": "Keep GIT_INDEX_FILE temp index isolated",
                            "why": "prevents touching the developer working git staging area",
                        },
                        {"contract": "Zero BOM on emitted patches"},
                    ],
                    "judge_scores": [84, 96],
                },
            )
            self.assertEqual(
                r_dir["state"]["director_pack"]["shared_contracts"],
                [
                    {
                        "contract": "Keep GIT_INDEX_FILE temp index isolated",
                        "why": "prevents touching the developer working git staging area",
                    },
                    {"contract": "Zero BOM on emitted patches", "why": ""},
                ],
            )
            dir_call = next(c for c in r_dir["calls"] if c["key"].startswith("stage_1_director"))
            sc_schema = (dir_call.get("schema") or {}).get("properties", {}).get("shared_contracts") or {}
            sc_items = sc_schema.get("items") or {}
            self.assertEqual(sc_items.get("type"), "object")
            self.assertIn("contract", sc_items.get("properties") or {})
            self.assertIn("why", sc_items.get("properties") or {})
            self.assertEqual(sc_items.get("required"), ["contract"])
            self.assertIn('"why" rationale', dir_call["prompt"])
            self.assertIn("never refactor it away", dir_call["prompt"])

            expected_rendered = (
                "- Keep GIT_INDEX_FILE temp index isolated\n"
                "  Why: prevents touching the developer working git staging area\n"
                "- Zero BOM on emitted patches"
            )
            self.assertIn(expected_rendered, r_dir["brief_txt"])
            self.assertIn('never refactor away or "clean up"', r_dir["brief_txt"])

            checked_prefixes = ("stage_2_compete", "stage_2_synth", "stage_3_tech_judge", "stage_3_r1_judge", "stage_3_r1_improve")
            for pref in checked_prefixes:
                matching = [
                    c for c in r_dir["calls"]
                    if c["key"].startswith(pref) and (pref != "stage_3_r1_judge" or "Benchmark" in c["role"])
                ]
                self.assertTrue(matching, f"Missing expected call for {pref}")
                for call in matching:
                    self.assertIn(expected_rendered, call["prompt"], f"Missing rendered Why rationale in {call['key']}")
                    self.assertIn('never refactor away or "clean up"', call["prompt"], f"Missing boundary guard in {call['key']}")
                    self.assertLessEqual(call["prompt_bytes"], 8192, f"{call['key']} exceeded 8 KB budget")
                    self.assertFalse(arena_core.detect_long_dashes(call["prompt"])["found"])

            # B. Fast-Start with 11 tracks + mixed plain/inline/dict contracts -> Group Integrator + Full Jury Judge (1-judge)
            sf = self._sharpened_fast_fields()
            tracks_11 = [
                {"name": f"Mod{i}", "strategy": f"Implement mod_{i}", "owned_scope": f"mod_{i}.py", "deliverable_contract": f"Ship mod_{i}."}
                for i in range(1, 12)
            ]
            r_fast = self._run_workflow_harness(
                {
                    **sf,
                    "task": "Parallel build 11 modules honoring shared contracts with why rationales",
                    "goal_title": "Verify Mixed Shared Contract Rationales",
                    "goal_subtitle": "Render inline and dict rationales across all stages",
                    "studios": "code_strategy",
                    "apply_to_workspace": False,
                    "git_safety": False,
                    "save_memory": False,
                    "use_trajectory": False,
                    "judges_count": 1,
                    "max_rounds": 1,
                    "runs_dir": tmp_runs,
                    "tracks": tracks_11,
                    "shared_contracts": [
                        "Plain invariant: exit code 0",
                        "Keep snapshot cache keyed by mtime_ns | why: avoids stale ETag replies",
                        {"rule": "Never touch glama.json", "rationale": "directory manifest is frozen for this release"},
                    ],
                },
                stub_overrides={"judge_scores": [96]},
            )
            expected_fast = (
                "- Plain invariant: exit code 0\n"
                "- Keep snapshot cache keyed by mtime_ns\n"
                "  Why: avoids stale ETag replies\n"
                "- Never touch glama.json\n"
                "  Why: directory manifest is frozen for this release"
            )
            self.assertIn(expected_fast, r_fast["brief_txt"])
            for pref in ("stage_2_compete", "stage_2_semi", "stage_2_synth", "stage_3_r1_judge"):
                call = next(c for c in r_fast["calls"] if c["key"].startswith(pref))
                self.assertIn(expected_fast, call["prompt"], f"Missing mixed rationale rendering in {pref}")
                self.assertLessEqual(call["prompt_bytes"], 8192, f"{pref} exceeded 8 KB budget")

            # C. Fast-Start auto-sharpen fallback merges plain contract with Stage 1 Director rationale without duplicating
            r_merge = self._run_workflow_harness(
                {
                    "task": "Polish the module boundary",
                    "studios": "code_strategy",
                    "apply_to_workspace": False,
                    "git_safety": False,
                    "save_memory": False,
                    "use_trajectory": False,
                    "enable_grounding": False,
                    "judges_count": 1,
                    "max_rounds": 1,
                    "runs_dir": tmp_runs,
                    "tracks": [{"name": "A", "strategy": "Fix A"}, {"name": "B", "strategy": "Fix B"}],
                    "shared_contracts": ["Keep #gHideInactive scoped"],
                },
                stub_overrides={
                    "director_shared_contracts": [
                        {"contract": "Keep #gHideInactive scoped", "why": "avoids hiding replay steps"},
                    ],
                    "judge_scores": [96],
                },
            )
            merged_sc = r_merge["state"]["director_pack"]["shared_contracts"]
            self.assertEqual(
                merged_sc,
                [{"contract": "Keep #gHideInactive scoped", "why": "avoids hiding replay steps"}],
            )
            self.assertIn("- Keep #gHideInactive scoped\n  Why: avoids hiding replay steps", r_merge["brief_txt"])
        finally:
            shutil.rmtree(tmp_runs, ignore_errors=True)

        # 7. SKILL.md documents shared_contracts why rationale while staying strictly under 95 lines
        with open(os.path.join(ARENA_ROOT, "SKILL.md"), encoding="utf-8") as f:
            skill_txt = f.read()
        self.assertLess(len(skill_txt.splitlines()), 95)
        self.assertIn("shared_contracts", skill_txt)
        self.assertIn("Contract | why: rationale", skill_txt)
        self.assertIn('"why": "..."', skill_txt)

    def test_63_auto_mode_interactions_and_cancel_relaunch(self):
        # 1. resolve_execution_mode automatic-mode matrix across disjoint scopes, git, read-only, and creative studios
        blend_code = arena_core.detect_and_blend_studios(
            "Implement 4 disjoint modules across backend and frontend", ARENA_ROOT, self.profiles, explicit_studios="code_strategy"
        )
        blend_creative = arena_core.detect_and_blend_studios(
            "Create 4 logo concepts", ARENA_ROOT, self.profiles, explicit_studios="ai_visuals_brand"
        )

        r_auto_one = arena_core.resolve_execution_mode(
            "Implement 1 disjoint module", blend_code, True, 1, git_enabled=True, requested_mode="auto", disjoint_scopes=True
        )
        self.assertEqual((r_auto_one["mode"], r_auto_one["effective_workspace"], r_auto_one["reason"]), ("focused", "inherit", "auto_single_track_focused"))

        r_auto_disjoint = arena_core.resolve_execution_mode(
            "Implement 4 disjoint modules across backend and frontend", blend_code, True, 4, git_enabled=True, requested_mode="auto", disjoint_scopes=True
        )
        self.assertEqual(r_auto_disjoint["mode"], "parallel_builders")
        self.assertEqual(r_auto_disjoint["effective_workspace"], "inherit")
        self.assertIn("direct_disjoint", r_auto_disjoint["reason"])

        r_auto_overlap = arena_core.resolve_execution_mode(
            "Implement 4 disjoint modules across backend and frontend", blend_code, True, 4, git_enabled=True, requested_mode="auto", disjoint_scopes=False
        )
        self.assertEqual(r_auto_overlap["mode"], "parallel_builders")
        self.assertEqual(r_auto_overlap["effective_workspace"], "share")

        r_auto_ro = arena_core.resolve_execution_mode(
            "Implement 8 disjoint modules", blend_code, False, 8, git_enabled=True, requested_mode="auto", disjoint_scopes=True
        )
        self.assertEqual((r_auto_ro["mode"], r_auto_ro["effective_workspace"]), ("compete", "inherit"))

        r_auto_creative = arena_core.resolve_execution_mode(
            "Create 4 logo concepts across separate pillars", blend_creative, True, 4, git_enabled=True, requested_mode="auto", disjoint_scopes=True
        )
        self.assertEqual((r_auto_creative["mode"], r_auto_creative["effective_workspace"]), ("compete", "inherit"))

        # 2. SharedTranscriptPoller selective cancellation, sibling isolation, same-key relaunch, and idempotent aclose
        tmp_brain = tempfile.mkdtemp(prefix="foxswarm_t63_brain_")
        tmp_ws = tempfile.mkdtemp(prefix="foxswarm_t63_ws_")
        tmp_runs = tempfile.mkdtemp(prefix="foxswarm_t63_runs_")
        orig_cwd = os.getcwd()
        prev_attr_env = os.environ.get("LESSON_ATTRIBUTION_MODE")
        try:
            wf_path = os.path.join(SCRIPTS_DIR, "foxswarm_workflow.py")
            wf_ast = ast.parse(self._get_wrapped_workflow_source(wf_path))
            defs = [
                n for n in wf_ast.body[0].body
                if isinstance(n, (ast.ClassDef, ast.AsyncFunctionDef))
                and n.name in ("SharedTranscriptPoller", "await_with_stall_watchdog")
            ]
            ns_p = {
                "asyncio": asyncio,
                "time": time,
                "arena_core": arena_core,
                "active_studios": ["code_strategy"],
                "agent_stall_timeout_override": None,
                "agent_hard_timeout_override": None,
                "agent_watchdog_poll_override": None,
            }
            mod_p = self._load_temp_module(
                "_foxswarm_poller_cancel_relaunch",
                ast.unparse(ast.Module(body=defs, type_ignores=[])),
                initial_globals=ns_p,
            )
            relaunch_dir = os.path.join(tmp_brain, "c6311111-2222-3333-4444-555566667777", ".system_generated", "logs")
            os.makedirs(relaunch_dir, exist_ok=True)
            with open(os.path.join(relaunch_dir, "transcript.jsonl"), "w", encoding="utf-8") as f:
                f.write(json.dumps({"type": "USER_INPUT", "content": "[ARENA_TAG run=run_t63 agent=a_relaunch]"}) + "\n")

            async def _check_cancel_and_relaunch():
                pol = mod_p.SharedTranscriptPoller(run_id="run_t63", brain_dir=tmp_brain)
                mod_p.transcript_poller = pol
                aw = mod_p.await_with_stall_watchdog
                cancel_done = asyncio.Event()
                cancel_started = asyncio.Event()

                async def _cancel_wait():
                    cancel_started.set()
                    await asyncio.sleep(30)

                async def _sibling_ok():
                    await asyncio.wait_for(cancel_done.wait(), timeout=2.0)
                    return "SIBLING_OK"

                t_cancel = asyncio.create_task(
                    aw(
                        _cancel_wait(),
                        "stage_2_compete",
                        "CancelOne",
                        "a_relaunch",
                        stall_timeout_s=5.0,
                        hard_timeout_s=10.0,
                        poll_interval_s=0.04,
                        poller=pol,
                    )
                )
                t_sibling = asyncio.create_task(
                    aw(
                        _sibling_ok(),
                        "stage_2_compete",
                        "SiblingKeep",
                        "a_sibling",
                        stall_timeout_s=2.0,
                        initial_think_timeout_s=3.0,
                        hard_timeout_s=6.0,
                        poll_interval_s=0.04,
                        poller=pol,
                    )
                )
                await asyncio.wait_for(cancel_started.wait(), timeout=2.0)
                deadline = time.monotonic() + 1.5
                while (
                    not {"a_relaunch", "a_sibling"}.issubset({w.get("tag_agent_key") for w in pol._waiters.values()})
                    or pol._task is None
                ) and time.monotonic() < deadline:
                    await asyncio.sleep(0.01)
                active_keys = {w.get("tag_agent_key") for w in pol._waiters.values()}
                self.assertIn("a_relaunch", active_keys)
                self.assertIn("a_sibling", active_keys)
                self.assertIsNotNone(pol._task)

                t_cancel.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await t_cancel
                self.assertNotIn("a_relaunch", {w.get("tag_agent_key") for w in pol._waiters.values()})
                cancel_done.set()
                self.assertEqual(await t_sibling, "SIBLING_OK")
                self.assertEqual(len(pol._waiters), 0)

                # Relaunch the same agent key on the same poller and keep alive via transcript_full.jsonl heartbeats
                async def _relaunched_worker():
                    for step in range(9):
                        await asyncio.sleep(0.05)
                        with open(os.path.join(relaunch_dir, "transcript_full.jsonl"), "a", encoding="utf-8") as fh:
                            fh.write(json.dumps({"type": "PLANNER_RESPONSE", "content": f"relaunch_hb_{step}"}) + "\n")
                    return "RELAUNCH_OK"

                res_rl = await aw(
                    _relaunched_worker(),
                    "stage_2_compete",
                    "RelaunchOne",
                    "a_relaunch",
                    stall_timeout_s=0.35,
                    initial_think_timeout_s=0.35,
                    hard_timeout_s=3.0,
                    poll_interval_s=0.04,
                    poller=pol,
                )
                self.assertEqual(res_rl, "RELAUNCH_OK")
                await pol.aclose()
                await pol.aclose()
                self.assertTrue(pol._closed and pol._task is None and not pol._waiters)

            asyncio.run(_check_cancel_and_relaunch())

            # 3. E2E execution_mode="auto" + LESSON_ATTRIBUTION_MODE="auto" + external workflow cancel & relaunch
            for fn in ("mod_x.py", "mod_y.py", "mod_z.py"):
                with open(os.path.join(tmp_ws, fn), "w", encoding="utf-8") as f:
                    f.write("X = 1\n")
            os.environ["LESSON_ATTRIBUTION_MODE"] = "auto"
            os.chdir(tmp_ws)

            auto_tracks = [
                {"name": "ModX", "strategy": "Update mod_x.py", "owned_scope": "mod_x.py", "do_not_touch": "mod_y.py, mod_z.py", "deliverable_contract": "Update mod_x.py cleanly."},
                {"name": "ModY", "strategy": "Update mod_y.py", "owned_scope": "mod_y.py", "do_not_touch": "mod_x.py, mod_z.py", "deliverable_contract": "Update mod_y.py cleanly."},
                {"name": "ModZ", "strategy": "Update mod_z.py", "owned_scope": "mod_z.py", "do_not_touch": "mod_x.py, mod_y.py", "deliverable_contract": "Update mod_z.py cleanly."},
            ]
            r_auto = self._run_workflow_harness(
                {
                    **self._sharpened_fast_fields(),
                    "task": "Implement 3 disjoint modules across backend and frontend",
                    "goal_title": "Auto Mode Direct Disjoint E2E",
                    "goal_subtitle": "Verify auto execution_mode and auto attribution interaction",
                    "studios": "code_strategy",
                    "execution_mode": "auto",
                    "apply_to_workspace": True,
                    "git_safety": False,
                    "backup_safety": True,
                    "save_memory": False,
                    "use_trajectory": False,
                    "judges_count": 1,
                    "max_rounds": 1,
                    "runs_dir": tmp_runs,
                    "tracks": auto_tracks,
                },
                stub_overrides={"judge_scores": [96]},
            )
            self.assertEqual(r_auto["result"]["execution_mode"], "parallel_builders")
            self.assertTrue(r_auto["result"]["direct_disjoint_write"])
            self.assertTrue(r_auto["result"]["blind_audit"]["approved"])
            self.assertTrue(r_auto["poller_closed"] and r_auto["poller_task"] is None)

            # External cancellation mid-Stage-2 closes SharedTranscriptPoller cleanly, and immediate relaunch succeeds
            wrapped_src = self._get_wrapped_workflow_source(wf_path)
            cancel_state = {"poller": None}

            async def _cancel_mid_workflow():
                entered = asyncio.Event()

                class _HangStub:
                    def __init__(self, prompt, schema, role):
                        self.prompt, self.schema, self.role = prompt, schema, role
                        self.conversation_id = "conv-cancel-wf"

                    def __await__(self):
                        async def _go():
                            entered.set()
                            await asyncio.sleep(30)
                        return _go().__await__()

                wf_args_c = {
                    **self._sharpened_fast_fields(),
                    "foxswarm_core_path": os.path.join(SCRIPTS_DIR, "foxswarm_core.py"),
                    "task": "Cancel in-flight run cleanly",
                    "studios": "code_strategy",
                    "execution_mode": "auto",
                    "apply_to_workspace": False,
                    "git_safety": False,
                    "save_memory": False,
                    "use_trajectory": False,
                    "judges_count": 1,
                    "max_rounds": 1,
                    "runs_dir": tmp_runs,
                    "brain_dir": tmp_brain,
                    "agent_stall_timeout_s": 5.0,
                    "agent_hard_timeout_s": 10.0,
                    "agent_watchdog_poll_s": 0.04,
                    "tracks": auto_tracks[:2],
                }
                ns_c = {
                    "__file__": wf_path,
                    "args": wf_args_c,
                    "agent": lambda prompt, schema=None, role="Agent", **_kw: _HangStub(prompt, schema, role),
                    "parallel": lambda items, fn: asyncio.gather(*(fn(x) for x in items)),
                    "phase": lambda _l: None,
                    "log": lambda _m: None,
                    "trajectory": lambda **_kw: asyncio.sleep(0, result=[]),
                    "print": lambda *_a, **_kw: None,
                }
                wf_mod_c = self._load_temp_module("_foxswarm_wf_cancel_probe", wrapped_src, initial_globals=ns_c)
                t_wf = asyncio.create_task(wf_mod_c._run_foxswarm_workflow())
                await asyncio.wait_for(entered.wait(), timeout=30)
                await asyncio.sleep(0.05)
                t_wf.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await t_wf
                cancel_state["poller"] = getattr(wf_mod_c, "transcript_poller", None)

            asyncio.run(_cancel_mid_workflow())
            pol_c = cancel_state["poller"]
            self.assertIsNotNone(pol_c)
            self.assertTrue(getattr(pol_c, "_closed", False))
            self.assertIsNone(getattr(pol_c, "_task", None))

            r_relaunch = self._run_workflow_harness(
                {
                    **self._sharpened_fast_fields(),
                    "task": "Relaunch after cancelled workflow cleanly",
                    "studios": "code_strategy",
                    "execution_mode": "auto",
                    "apply_to_workspace": False,
                    "git_safety": False,
                    "save_memory": False,
                    "use_trajectory": False,
                    "judges_count": 1,
                    "max_rounds": 1,
                    "runs_dir": tmp_runs,
                    "tracks": auto_tracks[:1],
                },
                stub_overrides={"judge_scores": [96]},
            )
            self.assertEqual(r_relaunch["result"]["execution_mode"], "focused")
            self.assertTrue(r_relaunch["result"]["blind_audit"]["approved"])
            self.assertEqual(r_relaunch["latest"]["run_id"], r_relaunch["result"]["run_id"])
            self.assertTrue(r_relaunch["poller_closed"] and r_relaunch["poller_task"] is None)
        finally:
            os.chdir(orig_cwd)
            if prev_attr_env is None:
                os.environ.pop("LESSON_ATTRIBUTION_MODE", None)
            else:
                os.environ["LESSON_ATTRIBUTION_MODE"] = prev_attr_env
            for d in (tmp_brain, tmp_ws, tmp_runs):
                shutil.rmtree(d, ignore_errors=True)

    @staticmethod
    def _call_with_matching_kwargs(fn, candidate_kwargs):
        sig = inspect.signature(fn)
        params = sig.parameters
        accepts_varkw = any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values())
        if accepts_varkw:
            return fn(**candidate_kwargs)
        filtered = {k: v for k, v in candidate_kwargs.items() if k in params}
        return fn(**filtered)

    def test_64_quota_error_detection_parsing_and_sanitization(self):
        # 1. Load foxswarm_quota.py CWD-independently and verify all pinned exports + hygiene
        fq_path = os.path.join(SCRIPTS_DIR, "foxswarm_quota.py")
        self.assertTrue(os.path.isfile(fq_path), f"Missing foxswarm_quota.py at {fq_path}")
        with open(fq_path, "rb") as f:
            raw_b = f.read()
        self.assertFalse(raw_b.startswith(b"\xef\xbb\xbf"), "foxswarm_quota.py must not contain UTF-8 BOM")
        fq_src = raw_b.decode("utf-8")
        fq_tree = ast.parse(fq_src, filename=fq_path)
        self.assertEqual(self._find_py311_fstring_expr_backslashes(fq_src), [])
        self.assertFalse(arena_core.detect_long_dashes(fq_src)["found"], "Long dash found in foxswarm_quota.py")
        personal_user = bytes((102, 121, 97, 110, 105)).decode("ascii")
        self.assertNotIn(personal_user, fq_src.lower(), "Personal user marker found in foxswarm_quota.py")
        concrete_user_path_re = re.compile(
            r"(?:[A-Za-z]:\\Users\\[A-Za-z0-9._-]+|[A-Za-z]:/Users/[A-Za-z0-9._-]+|/Users/[A-Za-z0-9._-]+|/home/[A-Za-z0-9._-]+)"
        )
        self.assertIsNone(concrete_user_path_re.search(fq_src), "Concrete personal path in foxswarm_quota.py")
        allowed_roots = set(getattr(sys, "stdlib_module_names", set())) | {"foxswarm_core", "foxswarm_quota"}
        for node in ast.walk(fq_tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    self.assertIn(alias.name.split(".")[0], allowed_roots)
            elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
                self.assertIn(node.module.split(".")[0], allowed_roots)

        fq = self._load_sibling_module("foxswarm_quota")
        pinned_exports = (
            "QuotaExhaustedError",
            "is_quota_or_rate_limit_error",
            "parse_quota_reset_delay_s",
            "sanitize_quota_reason",
            "compute_file_sha256",
            "get_resume_checkpoint_path",
            "get_cancel_sentinel_path",
            "is_run_cancelled_sentinel",
            "build_resume_checkpoint",
            "save_resume_checkpoint",
            "load_resume_checkpoint",
            "verify_completed_tracks",
            "build_paused_quota_handoff",
            "wait_for_quota_reset_async",
            "wait_for_quota_reset_sync",
        )
        for sym in pinned_exports:
            self.assertTrue(hasattr(fq, sym), f"Missing pinned foxswarm_quota export: {sym}")

        # 2. QuotaExhaustedError contract
        err = fq.QuotaExhaustedError(
            "Quota exceeded for model",
            raw_error="HTTP 429 RESOURCE_EXHAUSTED",
            retry_after_s=120,
            resume_at_iso="2026-12-22T05:00:00Z",
            stage_id="stage_2_compete",
            role="W1 · Core",
        )
        self.assertIsInstance(err, Exception)
        self.assertEqual(err.reason, "Quota exceeded for model")
        self.assertEqual(err.raw_error, "HTTP 429 RESOURCE_EXHAUSTED")
        self.assertEqual(err.retry_after_s, 120)
        self.assertEqual(err.resume_at_iso, "2026-12-22T05:00:00Z")
        self.assertEqual(err.stage_id, "stage_2_compete")
        self.assertEqual(err.role, "W1 · Core")
        self.assertIn("Quota exceeded", str(err))

        # 3. Real quota/rate-limit error detection vs false-positive rejection
        true_positives = (
            "RESOURCE_EXHAUSTED: You exceeded your current quota, please check your plan and billing details.",
            "HTTP 429 Too Many Requests: rate limit exceeded. Retry-After: 120",
            "Error 429: quota exceeded for generate_content_requests",
            "Your model quota will reset in 2h 15m",
            "rate_limit_exceeded: tokens per minute limit reached",
            "Too many requests, please try again in 45 minutes",
            "Usage limit reached. Quota resets at 2026-12-22T06:00:00Z",
        )
        for msg in true_positives:
            self.assertTrue(
                fq.is_quota_or_rate_limit_error(msg),
                f"Expected quota error detection to return True for: {msg}",
            )

        false_positives = (
            "",
            None,
            "   ",
            "SyntaxError: invalid syntax on line 429",
            "AssertionError: expected 429 items but received 428",
            "NullPointerException at Parser.java:429",
            "JSON schema validation failed: missing required property summary",
            "TypeError: cannot read properties of undefined (reading length)",
            "ValueError: frame rate must be between 20 and 60 fps",
            "HTTP 500 Internal Server Error",
            "HTTP 404 Not Found: Requested entity was not found",
            "FileNotFoundError: missing config file settings.json",
            "TimeoutError: agent stalled after 180s with zero transcript activity",
            "PermissionError: Access is denied while writing build artifact",
        )
        for msg in false_positives:
            self.assertFalse(
                fq.is_quota_or_rate_limit_error(msg),
                f"False positive quota detection on non-quota error: {msg!r}",
            )

        # 4. parse_quota_reset_delay_s: duration, Retry-After, ISO-8601, clock, clamping, safety buffer, fallback
        now_epoch = float(calendar.timegm((2026, 12, 22, 4, 0, 0, 0, 0, 0)))  # 2026-12-22T04:00:00Z
        expected_keys = {"delay_s", "base_delay_s", "buffer_s", "source", "resume_at_iso"}

        def _assert_parsed_shape(res, min_expected_s=None, max_expected_s=None):
            self.assertIsInstance(res, dict)
            self.assertTrue(expected_keys.issubset(set(res.keys())), f"Missing keys in {res}")
            self.assertIsInstance(res["source"], str)
            self.assertTrue(len(res["source"]) > 0)
            iso_val = str(res["resume_at_iso"])
            parsed_dt = datetime.datetime.fromisoformat(iso_val.replace("Z", "+00:00"))
            self.assertIsNotNone(parsed_dt.tzinfo, f"resume_at_iso must be timezone-aware UTC: {iso_val}")
            delta_from_expected = abs(parsed_dt.timestamp() - (now_epoch + res["delay_s"]))
            self.assertLessEqual(delta_from_expected, 2.0, f"resume_at_iso mismatch: {iso_val} vs {res}")
            if min_expected_s is not None:
                self.assertGreaterEqual(res["delay_s"], min_expected_s)
            if max_expected_s is not None:
                self.assertLessEqual(res["delay_s"], max_expected_s)

        # Duration: hours + minutes
        r_hm = fq.parse_quota_reset_delay_s("Quota exceeded. Try again in 2h 30m", now_epoch=now_epoch, buffer_s=30)
        _assert_parsed_shape(r_hm)
        self.assertEqual(r_hm["base_delay_s"], 9000)
        self.assertEqual(r_hm["buffer_s"], 30)
        self.assertEqual(r_hm["delay_s"], 9030)

        # Duration: minutes + seconds
        r_ms = fq.parse_quota_reset_delay_s("Rate limit reached. Reset in 45m 15s", now_epoch=now_epoch, buffer_s=30)
        _assert_parsed_shape(r_ms)
        self.assertEqual(r_ms["base_delay_s"], 2715)
        self.assertEqual(r_ms["delay_s"], 2745)

        # Duration: natural words
        r_words = fq.parse_quota_reset_delay_s("Please wait 1 hour and 10 minutes before retrying", now_epoch=now_epoch, buffer_s=30)
        _assert_parsed_shape(r_words)
        self.assertEqual(r_words["base_delay_s"], 4200)
        self.assertEqual(r_words["delay_s"], 4230)

        # Duration: seconds
        r_sec = fq.parse_quota_reset_delay_s("Please try again in 90 seconds", now_epoch=now_epoch, buffer_s=30)
        _assert_parsed_shape(r_sec)
        self.assertEqual(r_sec["base_delay_s"], 90)
        self.assertEqual(r_sec["delay_s"], 120)

        # Retry-After header with custom safety buffer
        r_ra = fq.parse_quota_reset_delay_s("HTTP 429 Too Many Requests. Retry-After: 180", now_epoch=now_epoch, buffer_s=45)
        _assert_parsed_shape(r_ra)
        self.assertEqual(r_ra["base_delay_s"], 180)
        self.assertEqual(r_ra["buffer_s"], 45)
        self.assertEqual(r_ra["delay_s"], 225)

        # ISO-8601 future timestamp (+75 min = 4500s)
        r_iso = fq.parse_quota_reset_delay_s("Quota resets at 2026-12-22T05:15:00Z", now_epoch=now_epoch, buffer_s=30)
        _assert_parsed_shape(r_iso)
        self.assertTrue(4499 <= r_iso["base_delay_s"] <= 4501, f"Unexpected ISO base_delay_s: {r_iso}")
        self.assertTrue(4529 <= r_iso["delay_s"] <= 4531, f"Unexpected ISO delay_s: {r_iso}")

        # ISO-8601 past timestamp must never go negative and must obey min_wait_s
        r_iso_past = fq.parse_quota_reset_delay_s(
            "Quota resets at 2026-12-22T03:00:00Z", now_epoch=now_epoch, min_wait_s=30, buffer_s=30
        )
        _assert_parsed_shape(r_iso_past, min_expected_s=30, max_expected_s=21600)

        # Clock reset time (06:30 UTC -> 2h 30m = 9000s)
        r_clk = fq.parse_quota_reset_delay_s("Your quota will reset at 06:30 UTC", now_epoch=now_epoch, buffer_s=30)
        _assert_parsed_shape(r_clk)
        self.assertTrue(8999 <= r_clk["base_delay_s"] <= 9001, f"Unexpected clock base_delay_s: {r_clk}")
        self.assertTrue(9029 <= r_clk["delay_s"] <= 9031, f"Unexpected clock delay_s: {r_clk}")

        # Lower & upper clamping boundaries
        r_min = fq.parse_quota_reset_delay_s("Retry-After: 2", now_epoch=now_epoch, min_wait_s=30, max_wait_s=3600, buffer_s=0)
        _assert_parsed_shape(r_min)
        self.assertEqual(r_min["delay_s"], 30)

        r_max_zero_buf = fq.parse_quota_reset_delay_s(
            "Quota resets in 48 hours", now_epoch=now_epoch, min_wait_s=30, max_wait_s=3600, buffer_s=0
        )
        _assert_parsed_shape(r_max_zero_buf)
        self.assertEqual(r_max_zero_buf["delay_s"], 3600)

        r_max_buf = fq.parse_quota_reset_delay_s(
            "Quota resets in 48 hours", now_epoch=now_epoch, min_wait_s=30, max_wait_s=3600, buffer_s=30
        )
        _assert_parsed_shape(r_max_buf, min_expected_s=3600, max_expected_s=3630)

        # Default fallback & attempt backoff bounded by max_wait_s
        r_def0 = fq.parse_quota_reset_delay_s(
            "RESOURCE_EXHAUSTED: quota exceeded", now_epoch=now_epoch, default_wait_s=900, min_wait_s=30, max_wait_s=21600, buffer_s=30, attempt=0
        )
        r_def2 = fq.parse_quota_reset_delay_s(
            "RESOURCE_EXHAUSTED: quota exceeded", now_epoch=now_epoch, default_wait_s=900, min_wait_s=30, max_wait_s=21600, buffer_s=30, attempt=2
        )
        _assert_parsed_shape(r_def0, min_expected_s=900, max_expected_s=21600)
        _assert_parsed_shape(r_def2, min_expected_s=r_def0["delay_s"], max_expected_s=21600)

        # 5. sanitize_quota_reason: dummy placeholder redaction, path redaction, dash stripping, length bound
        dummy_bearer_val = "".join(("DUMMY", "TEST", "TOK", "0123456789ABCDEF"))
        dummy_query_val = "".join(("DUMMY", "QUERY", "KEY", "9876543210FEDCBA"))
        synth_win_path = "C:" + "\\" + "Users" + "\\" + "devuser" + "\\project\\runner.py"
        synth_unix_path = "/" + "home" + "/" + "devuser" + "/workspace/runner.py"
        noisy_err = (
            "HTTP 429 RESOURCE_EXHAUSTED \u2014 quota exceeded \u2013 retry later\n"
            + "Authorization: Bearer " + dummy_bearer_val + "\r\n"
            + "Endpoint: https://api.example.invalid/v1/models?api_key=" + dummy_query_val + "\n"
            + "WinPath: " + synth_win_path + " UnixPath: " + synth_unix_path + "\n"
            + ("Extra detail padding for length cap verification. " * 8)
        )
        cleaned = fq.sanitize_quota_reason(noisy_err, max_chars=240)
        self.assertIsInstance(cleaned, str)
        self.assertTrue(len(cleaned) > 0)
        self.assertLessEqual(len(cleaned), 240)
        self.assertNotIn("\n", cleaned)
        self.assertNotIn("\r", cleaned)
        self.assertFalse(arena_core.detect_long_dashes(cleaned)["found"])
        self.assertNotIn(dummy_bearer_val, cleaned, "Bearer placeholder value must be redacted")
        self.assertNotIn(dummy_query_val, cleaned, "Query key placeholder value must be redacted")
        self.assertNotIn("devuser", cleaned, "Concrete personal username must be redacted")
        self.assertTrue("429" in cleaned or "quota" in cleaned.lower() or "resource_exhausted" in cleaned.lower())

        tight = fq.sanitize_quota_reason(noisy_err, max_chars=80)
        self.assertLessEqual(len(tight), 80)
        self.assertFalse(arena_core.detect_long_dashes(tight)["found"])

        for empty_in in ("", None, "   \n\t  "):
            empty_out = fq.sanitize_quota_reason(empty_in, max_chars=120)
            self.assertIsInstance(empty_out, str)
            self.assertLessEqual(len(empty_out), 120)
            self.assertFalse(arena_core.detect_long_dashes(empty_out)["found"])

    def test_65_quota_checkpoint_sha256_verify_and_handoff(self):
        fq = self._load_sibling_module("foxswarm_quota")
        tmp_runs = tempfile.mkdtemp(prefix="foxswarm_q65_runs_")
        tmp_outside = tempfile.mkdtemp(prefix="foxswarm_q65_out_")
        try:
            run_id = "20261222_050100_quota_ckpt_test"
            run_dir = os.path.join(tmp_runs, run_id)
            os.makedirs(run_dir, exist_ok=True)

            # 1. Path helpers & strict path-traversal rejection
            ckpt_path = fq.get_resume_checkpoint_path(run_id, tmp_runs)
            sent_path = fq.get_cancel_sentinel_path(run_id, tmp_runs)
            run_dir_real = os.path.realpath(run_dir)
            self.assertEqual(os.path.basename(ckpt_path), "resume_checkpoint.json")
            self.assertEqual(os.path.commonpath([run_dir_real, os.path.realpath(ckpt_path)]), run_dir_real)
            self.assertEqual(os.path.commonpath([run_dir_real, os.path.realpath(sent_path)]), run_dir_real)

            for bad_rid in ("", "..", "../escape", "../../etc", "nested/run", "nested\\run"):
                with self.assertRaises(ValueError, msg=f"get_resume_checkpoint_path must reject {bad_rid!r}"):
                    fq.get_resume_checkpoint_path(bad_rid, tmp_runs)
                with self.assertRaises(ValueError, msg=f"get_cancel_sentinel_path must reject {bad_rid!r}"):
                    fq.get_cancel_sentinel_path(bad_rid, tmp_runs)

            # 2. Write real tracks via arena_core and verify compute_file_sha256
            cands = [
                {
                    "angle_name": "ModAlpha",
                    "summary": "Implemented ModAlpha cleanly.",
                    "key_decisions": ["Pure stdlib helper"],
                    "strengths": ["Deterministic"],
                    "solution": "ALPHA_VERIFIED_CONTENT_V1\n",
                },
                {
                    "angle_name": "ModBeta",
                    "summary": "Implemented ModBeta cleanly.",
                    "key_decisions": ["Atomic writes"],
                    "strengths": ["Fast"],
                    "solution": "BETA_VERIFIED_CONTENT_V1\n",
                },
                {
                    "angle_name": "ModGamma",
                    "summary": "Implemented ModGamma cleanly.",
                    "key_decisions": ["Strict schema"],
                    "strengths": ["Clean"],
                    "solution": "GAMMA_VERIFIED_CONTENT_V1\n",
                },
            ]
            entries = arena_core.write_all_track_files(run_id, cands, prefix="track", runs_dir=tmp_runs)
            self.assertEqual(len(entries), 3)

            completed_tracks = []
            for idx, entry in enumerate(entries, start=1):
                fpath = entry["file_path"]
                with open(fpath, "rb") as f:
                    raw_bytes = f.read()
                exp_sha = hashlib.sha256(raw_bytes).hexdigest()
                got_sha, got_size = fq.compute_file_sha256(fpath)
                self.assertEqual(got_sha, exp_sha)
                self.assertEqual(got_size, len(raw_bytes))
                completed_tracks.append({
                    "index": idx,
                    "angle_name": cands[idx - 1]["angle_name"],
                    "file_path": fpath,
                    "sha256": got_sha,
                    "size_bytes": got_size,
                    "summary": cands[idx - 1]["summary"],
                })

            pending_tracks = [{"index": 4, "angle_name": "ModDelta", "owned_scope": "mod_delta.py"}]
            resume_at_iso = "2026-12-22T06:30:00Z"
            paused_at_iso = "2026-12-22T06:00:00Z"

            # 3. build_resume_checkpoint + atomic save_resume_checkpoint + load_resume_checkpoint
            ckpt = self._call_with_matching_kwargs(
                fq.build_resume_checkpoint,
                {
                    "run_id": run_id,
                    "paused_stage": "stage_2_compete",
                    "completed_tracks": completed_tracks,
                    "pending_tracks": pending_tracks,
                    "completed_groups": [],
                    "current_round": 0,
                    "best_git_tree": None,
                    "quota_reason": "HTTP 429 quota exceeded \u2014 paused cleanly",
                    "resume_at_iso": resume_at_iso,
                    "resume_after_s": 1800,
                    "quota_wait_attempts": 1,
                    "resume_args": {"resume_run_id": run_id, "task": "Build 4 modules"},
                    "task": "Build 4 modules",
                    "raw_task": "Build 4 modules",
                    "auto_resume_enabled": True,
                    "auto_resume": True,
                    "paused_at_iso": paused_at_iso,
                },
            )
            saved_path = fq.save_resume_checkpoint(run_id, ckpt, tmp_runs)
            self.assertEqual(os.path.realpath(saved_path), os.path.realpath(ckpt_path))
            with open(saved_path, "rb") as f:
                saved_raw = f.read()
            self.assertFalse(saved_raw.startswith(b"\xef\xbb\xbf"), "resume_checkpoint.json must be UTF-8 without BOM")
            leftover_tmps = [fn for fn in os.listdir(run_dir) if fn.endswith(".tmp")]
            self.assertEqual(leftover_tmps, [], f"Atomic checkpoint save left stray temp files: {leftover_tmps}")

            loaded = fq.load_resume_checkpoint(run_id, tmp_runs)
            self.assertIsInstance(loaded, dict)
            for req_key in (
                "status",
                "run_id",
                "paused_stage",
                "completed_tracks",
                "pending_tracks",
                "completed_groups",
                "current_round",
                "best_git_tree",
                "quota_reason",
                "resume_at_iso",
                "resume_after_s",
                "quota_wait_attempts",
                "resume_args",
                "quota_pause",
            ):
                self.assertIn(req_key, loaded, f"Checkpoint missing canonical schema key: {req_key}")
            self.assertEqual(loaded["status"], "paused_quota")
            self.assertEqual(loaded["run_id"], run_id)
            self.assertEqual(loaded["paused_stage"], "stage_2_compete")
            self.assertEqual(len(loaded["completed_tracks"]), 3)
            self.assertEqual(len(loaded["pending_tracks"]), 1)
            self.assertEqual(loaded["resume_args"].get("resume_run_id"), run_id)
            self.assertFalse(arena_core.detect_long_dashes(json.dumps(loaded))["found"])

            qp = loaded["quota_pause"]
            for qp_key in (
                "paused_stage",
                "quota_reason",
                "resume_at_iso",
                "resume_after_s",
                "quota_wait_attempts",
                "completed_tracks_count",
                "pending_tracks_count",
                "auto_resume_enabled",
                "paused_at_iso",
            ):
                self.assertIn(qp_key, qp, f"Nested quota_pause missing key: {qp_key}")
            self.assertEqual(qp["completed_tracks_count"], 3)
            self.assertEqual(qp["pending_tracks_count"], 1)

            # Missing & corrupt checkpoint degrade gracefully
            self.assertIsNone(fq.load_resume_checkpoint("20261222_050199_nonexistent", tmp_runs))
            corrupt_rid = "20261222_050198_corrupt_ckpt"
            os.makedirs(os.path.join(tmp_runs, corrupt_rid), exist_ok=True)
            with open(os.path.join(tmp_runs, corrupt_rid, "resume_checkpoint.json"), "w", encoding="utf-8") as f:
                f.write("{truncated_json")
            self.assertIsNone(fq.load_resume_checkpoint(corrupt_rid, tmp_runs))

            # 4. verify_completed_tracks: intact, tampered SHA-256, deleted file, outside-run_dir traversal
            ver_ok, bad_ok = fq.verify_completed_tracks(completed_tracks, run_dir=run_dir)
            self.assertEqual(len(ver_ok), 3)
            self.assertEqual(bad_ok, [])

            # Tamper track_2.md & delete track_3.md
            with open(completed_tracks[1]["file_path"], "a", encoding="utf-8") as f:
                f.write("\nTAMPERED_BYTE\n")
            os.remove(completed_tracks[2]["file_path"])

            ver_part, bad_part = fq.verify_completed_tracks(completed_tracks, run_dir=run_dir)
            self.assertEqual([t["index"] for t in ver_part], [1])
            self.assertEqual(len(bad_part), 2)

            # Outside-run_dir file with valid matching SHA-256 must STILL be rejected
            outside_file = os.path.join(tmp_outside, "escape_track.md")
            with open(outside_file, "w", encoding="utf-8") as f:
                f.write("OUTSIDE_PAYLOAD\n")
            out_sha, out_sz = fq.compute_file_sha256(outside_file)
            ver_esc, bad_esc = fq.verify_completed_tracks(
                [{"index": 9, "angle_name": "Escape", "file_path": outside_file, "sha256": out_sha, "size_bytes": out_sz, "summary": "x"}],
                run_dir=run_dir,
            )
            self.assertEqual(ver_esc, [], "Track path escaping run_dir must be rejected")
            self.assertEqual(len(bad_esc), 1)

            # 5. build_paused_quota_handoff payload contract
            handoff = fq.build_paused_quota_handoff(
                run_id, loaded, workflow_script_path="skills/foxswarm/scripts/foxswarm_workflow.py"
            )
            self.assertIsInstance(handoff, dict)
            self.assertEqual(handoff.get("status"), "paused_quota")
            self.assertEqual(handoff.get("run_id"), run_id)
            handoff_blob = json.dumps(handoff, ensure_ascii=False)
            self.assertIn(run_id, handoff_blob)
            self.assertIn("foxswarm_workflow.py", handoff_blob)
            self.assertIn(resume_at_iso, handoff_blob)
            self.assertFalse(arena_core.detect_long_dashes(handoff_blob)["found"])

            # 6. End-to-End Stage 2 resume skips verified completed track and re-runs tampered track
            blend = arena_core.detect_and_blend_studios(
                "Build 2 disjoint Python modules", ARENA_ROOT, self.profiles, explicit_studios="code_strategy"
            )
            tracks_2 = [
                {"name": "ModAlpha", "strategy": "Build mod_a.py", "owned_scope": "mod_a.py", "deliverable_contract": "Ship mod_a.py."},
                {"name": "ModBeta", "strategy": "Build mod_b.py", "owned_scope": "mod_b.py", "deliverable_contract": "Ship mod_b.py."},
            ]

            def _seed_paused_run(target_rid, tamper_track1=False):
                t_entries = arena_core.write_all_track_files(target_rid, [cands[0]], prefix="track", runs_dir=tmp_runs)
                t1_path = t_entries[0]["file_path"]
                t1_sha, t1_sz = fq.compute_file_sha256(t1_path)
                comp = [{
                    "index": 1,
                    "angle_name": "ModAlpha",
                    "file_path": t1_path,
                    "sha256": t1_sha,
                    "size_bytes": t1_sz,
                    "summary": cands[0]["summary"],
                }]
                pend = [{"index": 2, "angle_name": "ModBeta", "owned_scope": "mod_b.py"}]
                pack = arena_core.build_fast_start_director_pack(
                    "Build ModAlpha and ModBeta",
                    "Quota Resume Verification",
                    "Skip verified tracks on resume",
                    tracks_2,
                    studio_blend=blend,
                    execution_mode="parallel_builders",
                )
                brief_doc = arena_core.build_run_brief_document(
                    raw_task="Build ModAlpha and ModBeta",
                    director_pack=pack,
                    studio_rules_text="- Silent QA only",
                    shared_contracts=[],
                )
                arena_core.write_run_brief_file(target_rid, brief_doc, runs_dir=tmp_runs)
                seed_ckpt = self._call_with_matching_kwargs(
                    fq.build_resume_checkpoint,
                    {
                        "run_id": target_rid,
                        "paused_stage": "stage_2_compete",
                        "completed_tracks": comp,
                        "pending_tracks": pend,
                        "completed_groups": [],
                        "current_round": 0,
                        "best_git_tree": None,
                        "quota_reason": "HTTP 429 quota exceeded",
                        "resume_at_iso": "2026-12-22T05:00:00Z",
                        "resume_after_s": 60,
                        "quota_wait_attempts": 1,
                        "resume_args": {"resume_run_id": target_rid, "task": "Build ModAlpha and ModBeta"},
                        "task": "Build ModAlpha and ModBeta",
                        "auto_resume_enabled": True,
                    },
                )
                fq.save_resume_checkpoint(target_rid, seed_ckpt, tmp_runs)
                arena_state = {
                    **seed_ckpt,
                    "raw_task": "Build ModAlpha and ModBeta",
                    "director_pack": pack,
                    "fast_start": True,
                }
                arena_core.save_checkpoint(target_rid, arena_state, runs_dir=tmp_runs)
                arena_core.append_live_event(target_rid, "run_started", {"raw_task": "Build ModAlpha and ModBeta"}, runs_dir=tmp_runs)
                arena_core.append_live_event(target_rid, "quota_paused", seed_ckpt["quota_pause"], runs_dir=tmp_runs)
                if tamper_track1:
                    with open(t1_path, "a", encoding="utf-8") as f:
                        f.write("\nCORRUPTED_ON_DISK\n")

            skip_rid = "20261222_050200_resume_skip_ok"
            _seed_paused_run(skip_rid, tamper_track1=False)
            r_skip = self._run_workflow_harness(
                {
                    **self._sharpened_fast_fields(),
                    "resume_run_id": skip_rid,
                    "task": "Build ModAlpha and ModBeta",
                    "goal_title": "Quota Resume Skip Verified Track",
                    "goal_subtitle": "Verify SHA-256 track skip on resume",
                    "studios": "code_strategy",
                    "apply_to_workspace": False,
                    "git_safety": False,
                    "save_memory": False,
                    "use_trajectory": False,
                    "judges_count": 1,
                    "max_rounds": 1,
                    "runs_dir": tmp_runs,
                    "tracks": tracks_2,
                },
                stub_overrides={"judge_scores": [96]},
            )
            s2_skip_calls = [c for c in r_skip["calls"] if c["key"].startswith("stage_2_compete")]
            self.assertEqual(r_skip["result"]["run_id"], skip_rid)
            self.assertTrue(r_skip["result"]["blind_audit"]["approved"])
            self.assertEqual(
                len(s2_skip_calls),
                1,
                f"Expected verified completed track to be skipped on resume (1 builder call), got {len(s2_skip_calls)}: {[c['role'] for c in s2_skip_calls]}",
            )

            rerun_rid = "20261222_050210_resume_tampered_rerun"
            _seed_paused_run(rerun_rid, tamper_track1=True)
            r_tamper = self._run_workflow_harness(
                {
                    **self._sharpened_fast_fields(),
                    "resume_run_id": rerun_rid,
                    "task": "Build ModAlpha and ModBeta",
                    "goal_title": "Quota Resume Tampered Track Rerun",
                    "goal_subtitle": "Re-run track when SHA-256 fails verification",
                    "studios": "code_strategy",
                    "apply_to_workspace": False,
                    "git_safety": False,
                    "save_memory": False,
                    "use_trajectory": False,
                    "judges_count": 1,
                    "max_rounds": 1,
                    "runs_dir": tmp_runs,
                    "tracks": tracks_2,
                },
                stub_overrides={"judge_scores": [96]},
            )
            s2_tamper_calls = [c for c in r_tamper["calls"] if c["key"].startswith("stage_2_compete")]
            self.assertEqual(
                len(s2_tamper_calls),
                2,
                f"Expected tampered track to fail SHA-256 check and re-run (2 builder calls), got {len(s2_tamper_calls)}",
            )
        finally:
            shutil.rmtree(tmp_runs, ignore_errors=True)
            shutil.rmtree(tmp_outside, ignore_errors=True)

    def test_66_quota_async_sync_wait_and_cancel_sentinel(self):
        fq = self._load_sibling_module("foxswarm_quota")
        tmp_runs = tempfile.mkdtemp(prefix="foxswarm_q66_wait_")
        try:
            run_id = "20261222_050300_wait_sentinel"
            os.makedirs(os.path.join(tmp_runs, run_id), exist_ok=True)
            sentinel_path = fq.get_cancel_sentinel_path(run_id, tmp_runs)

            # 1. Cancel sentinel lifecycle + traversal safety
            self.assertFalse(fq.is_run_cancelled_sentinel(run_id, tmp_runs))
            with open(sentinel_path, "w", encoding="utf-8") as f:
                f.write("cancelled\n")
            self.assertTrue(fq.is_run_cancelled_sentinel(run_id, tmp_runs))
            os.remove(sentinel_path)
            self.assertFalse(fq.is_run_cancelled_sentinel(run_id, tmp_runs))

            try:
                trav_res = fq.is_run_cancelled_sentinel("../../escape", tmp_runs)
                self.assertFalse(trav_res)
            except ValueError:
                pass

            # 2. Async 0-token wait loop: zero wait, bounded full wait, pre-cancelled, mid-wait sentinel, Task.cancel
            async def _exercise_async():
                # 2a. wait_s <= 0 resumes immediately with 0 sleeps
                zero_sleeps = []

                async def _rec_sleep_zero(dt):
                    zero_sleeps.append(dt)
                    await asyncio.sleep(min(dt, 0.01))

                r_zero = await fq.wait_for_quota_reset_async(0, poll_s=0.05, sleep_fn=_rec_sleep_zero)
                self.assertTrue(r_zero["resumed"])
                self.assertFalse(r_zero["cancelled"])
                self.assertLessEqual(r_zero["remaining_s"], 0.01)
                self.assertEqual(zero_sleeps, [])

                # 2b. Full short wait completes cleanly across multiple polls with on_tick notifications
                sleeps = []
                ticks = []

                async def _rec_sleep(dt):
                    sleeps.append(dt)
                    await asyncio.sleep(dt)

                t0 = time.monotonic()
                r_full = await fq.wait_for_quota_reset_async(
                    0.12,
                    poll_s=0.04,
                    cancel_check=lambda: fq.is_run_cancelled_sentinel(run_id, tmp_runs),
                    on_tick=lambda *a, **kw: ticks.append((a, kw)),
                    sleep_fn=_rec_sleep,
                )
                elapsed = time.monotonic() - t0
                self.assertLess(elapsed, 2.0)
                self.assertTrue(r_full["resumed"])
                self.assertFalse(r_full["cancelled"])
                self.assertGreaterEqual(r_full["waited_s"], 0.08)
                self.assertLessEqual(r_full["remaining_s"], 0.01)
                self.assertGreaterEqual(len(sleeps), 2)
                self.assertGreaterEqual(len(ticks), 1)

                # 2c. Pre-existing cancel sentinel preempts immediately with 0 sleep calls
                with open(sentinel_path, "w", encoding="utf-8") as f:
                    f.write("stop_now\n")
                pre_sleeps = []

                async def _pre_sleep(dt):
                    pre_sleeps.append(dt)
                    await asyncio.sleep(dt)

                r_pre = await fq.wait_for_quota_reset_async(
                    60.0,
                    poll_s=0.05,
                    cancel_check=lambda: fq.is_run_cancelled_sentinel(run_id, tmp_runs),
                    sleep_fn=_pre_sleep,
                )
                self.assertTrue(r_pre["cancelled"])
                self.assertFalse(r_pre["resumed"])
                self.assertEqual(pre_sleeps, [])
                os.remove(sentinel_path)

                # 2d. Cancel sentinel written mid-wait preempts 30s wait promptly
                mid_count = {"n": 0}

                async def _mid_sleep(dt):
                    mid_count["n"] += 1
                    await asyncio.sleep(dt)
                    if mid_count["n"] >= 2 and not os.path.exists(sentinel_path):
                        with open(sentinel_path, "w", encoding="utf-8") as fh:
                            fh.write("mid_cancel\n")

                t_mid0 = time.monotonic()
                r_mid = await fq.wait_for_quota_reset_async(
                    30.0,
                    poll_s=0.03,
                    cancel_check=lambda: fq.is_run_cancelled_sentinel(run_id, tmp_runs),
                    sleep_fn=_mid_sleep,
                )
                self.assertLess(time.monotonic() - t_mid0, 2.0)
                self.assertTrue(r_mid["cancelled"])
                self.assertFalse(r_mid["resumed"])
                self.assertGreater(r_mid["remaining_s"], 0)
                os.remove(sentinel_path)

                # 2e. External asyncio.Task.cancel() propagates CancelledError cleanly
                entered = asyncio.Event()

                async def _cancel_sleep(dt):
                    entered.set()
                    await asyncio.sleep(dt)

                task = asyncio.create_task(
                    fq.wait_for_quota_reset_async(30.0, poll_s=0.25, sleep_fn=_cancel_sleep)
                )
                await asyncio.wait_for(entered.wait(), timeout=2.0)
                t_c0 = time.monotonic()
                task.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await task
                self.assertLess(time.monotonic() - t_c0, 1.5)

            asyncio.run(_exercise_async())

            # 3. Sync wait loop completes short wait and preempts on cancel sentinel
            r_sync_ok = self._call_with_matching_kwargs(
                fq.wait_for_quota_reset_sync,
                {
                    "wait_s": 0.08,
                    "poll_s": 0.03,
                    "cancel_check": lambda: fq.is_run_cancelled_sentinel(run_id, tmp_runs),
                    "sleep_fn": time.sleep,
                },
            )
            self.assertTrue(r_sync_ok["resumed"])
            self.assertFalse(r_sync_ok["cancelled"])

            sync_ticks = {"n": 0}

            def _sync_sleep_trigger(dt):
                sync_ticks["n"] += 1
                time.sleep(dt)
                if sync_ticks["n"] >= 1 and not os.path.exists(sentinel_path):
                    with open(sentinel_path, "w", encoding="utf-8") as fh:
                        fh.write("sync_cancel\n")

            t_s0 = time.monotonic()
            r_sync_can = self._call_with_matching_kwargs(
                fq.wait_for_quota_reset_sync,
                {
                    "wait_s": 15.0,
                    "poll_s": 0.03,
                    "cancel_check": lambda: fq.is_run_cancelled_sentinel(run_id, tmp_runs),
                    "sleep_fn": _sync_sleep_trigger,
                },
            )
            self.assertLess(time.monotonic() - t_s0, 2.0)
            self.assertTrue(r_sync_can["cancelled"])
            self.assertFalse(r_sync_can["resumed"])
        finally:
            shutil.rmtree(tmp_runs, ignore_errors=True)

    def test_67_quota_prune_protection_resume_cli_and_hygiene(self):
        fq = self._load_sibling_module("foxswarm_quota")
        tmp_runs = tempfile.mkdtemp(prefix="foxswarm_q67_cli_")
        try:
            # 1. prune_old_runs MUST protect paused_quota runs even when they are the oldest directories
            now_ts = time.time()
            old_done_ids = [f"20260101_00000{i}_done_old_{i}" for i in range(1, 6)]
            for idx, rid in enumerate(old_done_ids):
                rdir = os.path.join(tmp_runs, rid)
                os.makedirs(rdir, exist_ok=True)
                with open(os.path.join(rdir, "arena_state.json"), "w", encoding="utf-8") as f:
                    json.dump({"run_id": rid, "status": "done"}, f)
                old_t = now_ts - (30 - idx) * 86400
                os.utime(rdir, (old_t, old_t))

            paused_both_id = "20260101_000000_paused_both"
            paused_ckpt_id = "20260101_000000_paused_ckpt_only"
            for prid, write_state in ((paused_both_id, True), (paused_ckpt_id, False)):
                pdir = os.path.join(tmp_runs, prid)
                os.makedirs(pdir, exist_ok=True)
                ckpt = self._call_with_matching_kwargs(
                    fq.build_resume_checkpoint,
                    {
                        "run_id": prid,
                        "paused_stage": "stage_2_compete",
                        "completed_tracks": [],
                        "pending_tracks": [{"index": 1, "angle_name": "Core", "owned_scope": "core.py"}],
                        "completed_groups": [],
                        "current_round": 0,
                        "best_git_tree": None,
                        "quota_reason": "HTTP 429 quota exceeded",
                        "resume_at_iso": "2026-12-22T06:00:00Z",
                        "resume_after_s": 900,
                        "quota_wait_attempts": 1,
                        "resume_args": {"resume_run_id": prid, "task": "Protect paused run"},
                        "task": "Protect paused run",
                        "auto_resume_enabled": True,
                    },
                )
                fq.save_resume_checkpoint(prid, ckpt, tmp_runs)
                if write_state:
                    with open(os.path.join(pdir, "arena_state.json"), "w", encoding="utf-8") as f:
                        json.dump(ckpt, f)
                oldest_t = now_ts - 60 * 86400
                os.utime(pdir, (oldest_t, oldest_t))

            self.assertTrue(hasattr(arena_core, "prune_old_runs"), "arena_core must export prune_old_runs")
            prune_sig = inspect.signature(arena_core.prune_old_runs).parameters
            prune_kw = {}
            for k in ("runs_dir", "base_dir", "root_dir"):
                if k in prune_sig:
                    prune_kw[k] = tmp_runs
                    break
            for k in ("max_runs", "keep", "max_keep", "keep_last", "limit"):
                if k in prune_sig:
                    prune_kw[k] = 2
                    break
            for k in ("max_age_days", "older_than_days"):
                if k in prune_sig:
                    prune_kw[k] = 1
                    break
            arena_core.prune_old_runs(**prune_kw)

            self.assertTrue(os.path.isdir(os.path.join(tmp_runs, paused_both_id)), "paused_quota run must be protected by prune_old_runs")
            self.assertTrue(os.path.isdir(os.path.join(tmp_runs, paused_ckpt_id)), "resume_checkpoint.json run must be protected by prune_old_runs")
            remaining_done = [rid for rid in old_done_ids if os.path.isdir(os.path.join(tmp_runs, rid))]
            self.assertLessEqual(len(remaining_done), 2, f"Expected old completed runs to be pruned to <=2, kept: {remaining_done}")

            # 2. foxswarm_resume.py hygiene + CLI flags + path-traversal rejection
            resume_path = os.path.join(SCRIPTS_DIR, "foxswarm_resume.py")
            self.assertTrue(os.path.isfile(resume_path), f"Missing foxswarm_resume.py at {resume_path}")
            with open(resume_path, "rb") as f:
                res_raw = f.read()
            self.assertFalse(res_raw.startswith(b"\xef\xbb\xbf"), "foxswarm_resume.py must not contain UTF-8 BOM")
            res_src = res_raw.decode("utf-8")
            res_tree = ast.parse(res_src, filename=resume_path)
            self.assertEqual(self._find_py311_fstring_expr_backslashes(res_src), [])
            self.assertFalse(arena_core.detect_long_dashes(res_src)["found"], "Long dash found in foxswarm_resume.py")
            personal_user = bytes((102, 121, 97, 110, 105)).decode("ascii")
            self.assertNotIn(personal_user, res_src.lower(), "Personal user marker in foxswarm_resume.py")
            concrete_user_path_re = re.compile(
                r"(?:[A-Za-z]:\\Users\\[A-Za-z0-9._-]+|[A-Za-z]:/Users/[A-Za-z0-9._-]+|/Users/[A-Za-z0-9._-]+|/home/[A-Za-z0-9._-]+)"
            )
            self.assertIsNone(concrete_user_path_re.search(res_src), "Concrete personal path in foxswarm_resume.py")
            allowed_roots = set(getattr(sys, "stdlib_module_names", set())) | {"foxswarm_core", "foxswarm_quota", "foxswarm_resume"}
            for node in ast.walk(res_tree):
                if isinstance(node, ast.Import):
                    for alias in node.names:
                        self.assertIn(alias.name.split(".")[0], allowed_roots)
                elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
                    self.assertIn(node.module.split(".")[0], allowed_roots)

            def _run_cli(cli_args):
                return subprocess.run(
                    [sys.executable, resume_path, *cli_args],
                    capture_output=True,
                    text=True,
                    timeout=10,
                    creationflags=arena_core.NO_WINDOW_FLAGS,
                )

            help_proc = _run_cli(["--help"])
            self.assertEqual(help_proc.returncode, 0, f"foxswarm_resume.py --help failed: {help_proc.stderr}")
            help_txt = (help_proc.stdout or "") + "\n" + (help_proc.stderr or "")
            self.assertTrue(len(help_txt.strip()) > 20)
            self.assertFalse(arena_core.detect_long_dashes(help_txt)["found"])

            runs_dir_flag = "--runs-dir" if "--runs-dir" in help_txt else None
            run_id_flag = "--run-id" if "--run-id" in help_txt else None
            has_json_flag = "--json" in help_txt
            base_runs_args = [runs_dir_flag, tmp_runs] if runs_dir_flag else []

            exercised_modes = 0

            # 2a. List paused runs CLI mode
            for list_tok in ("--list", "--list-paused", "list"):
                if list_tok in help_txt:
                    list_cmd = ([list_tok, *base_runs_args] if not list_tok.startswith("-") else [*base_runs_args, list_tok])
                    if has_json_flag:
                        list_cmd.append("--json")
                    p_list = _run_cli(list_cmd)
                    self.assertEqual(p_list.returncode, 0, f"{list_tok} failed: {p_list.stderr}")
                    out_list = p_list.stdout or ""
                    self.assertIn(paused_both_id, out_list)
                    if remaining_done:
                        self.assertNotIn(remaining_done[0], out_list, "Completed run must not appear in paused list")
                    if has_json_flag:
                        json.loads(out_list)
                    exercised_modes += 1
                    break

            # 2b. Status / inspect CLI mode
            for status_tok in ("--status", "--inspect", "--show", "--info", "--print-args", "--dry-run"):
                if status_tok in help_txt and run_id_flag:
                    st_cmd = [*base_runs_args, run_id_flag, paused_both_id, status_tok]
                    if has_json_flag:
                        st_cmd.append("--json")
                    p_st = _run_cli(st_cmd)
                    self.assertEqual(p_st.returncode, 0, f"{status_tok} failed: {p_st.stderr}")
                    out_st = p_st.stdout or ""
                    self.assertIn(paused_both_id, out_st)
                    self.assertFalse(arena_core.detect_long_dashes(out_st)["found"])
                    if has_json_flag:
                        json.loads(out_st)
                    exercised_modes += 1
                    break

            # 2c. Cancel CLI mode writes real cancel sentinel on disk
            if "--cancel" in help_txt and run_id_flag:
                self.assertFalse(fq.is_run_cancelled_sentinel(paused_ckpt_id, tmp_runs))
                p_can = _run_cli([*base_runs_args, run_id_flag, paused_ckpt_id, "--cancel"])
                self.assertEqual(p_can.returncode, 0, f"--cancel failed: {p_can.stderr}")
                self.assertTrue(
                    fq.is_run_cancelled_sentinel(paused_ckpt_id, tmp_runs),
                    "foxswarm_resume.py --cancel must create the cancel sentinel file on disk",
                )
                exercised_modes += 1

            self.assertGreaterEqual(
                exercised_modes,
                2,
                f"Expected foxswarm_resume.py CLI to expose at least 2 operational flags (--list/--status/--cancel); help was:\n{help_txt}",
            )

            # 2d. Strict path-traversal rejection in CLI
            traversal_ids = ("../../escape_quota", "..\\..\\escape_quota", "nested/bad_run")
            action_probe = ["--cancel"] if "--cancel" in help_txt else (["--status"] if "--status" in help_txt else [])
            for bad_id in traversal_ids:
                args_bad = ([*base_runs_args, run_id_flag, bad_id, *action_probe] if run_id_flag else [*base_runs_args, bad_id])
                p_bad = _run_cli(args_bad)
                self.assertNotEqual(
                    p_bad.returncode,
                    0,
                    f"foxswarm_resume.py must reject traversal run_id {bad_id!r} with non-zero exit code",
                )

            # 3. Preflight secret-scanner check on new quota modules + test suite itself
            self_probes = arena_core.run_local_preflight_probes(
                SCRIPTS_DIR,
                files_touched=[
                    os.path.join(SCRIPTS_DIR, "foxswarm_quota.py"),
                    os.path.join(SCRIPTS_DIR, "foxswarm_resume.py"),
                    os.path.join(SCRIPTS_DIR, "test_foxswarm.py"),
                ],
                rendered_artifacts=[],
                active_studios=["code_strategy"],
                apply_to_workspace=False,
            )
            self.assertEqual(self_probes["static_checks"]["secret_hits"], [])

            # 4. Wiring check in foxswarm_workflow.py and foxswarm_core.py
            wf_path = os.path.join(SCRIPTS_DIR, "foxswarm_workflow.py")
            with open(wf_path, encoding="utf-8") as f:
                wf_src = f.read()
            ast.parse(self._get_wrapped_workflow_source(wf_path))
            for tok in ("foxswarm_quota", "paused_quota", "quota_paused", "verify_completed_tracks"):
                self.assertIn(tok, wf_src, f"foxswarm_workflow.py missing quota resume wiring: {tok}")

            with open(os.path.join(SCRIPTS_DIR, "foxswarm_core.py"), encoding="utf-8") as f:
                core_src = f.read()
            self.assertIn("paused_quota", core_src, "foxswarm_core.py must protect paused_quota runs in prune_old_runs")
        finally:
            shutil.rmtree(tmp_runs, ignore_errors=True)

    def test_68_quota_checkpoint_status_schema_backoff_and_cli_regressions(self):
        fq = self._load_sibling_module("foxswarm_quota")
        resume_path = os.path.join(SCRIPTS_DIR, "foxswarm_resume.py")
        tmp_runs = tempfile.mkdtemp(prefix="foxswarm_q68_reg_")
        try:
            def _run_cli(cli_args):
                return subprocess.run(
                    [sys.executable, resume_path, *cli_args],
                    capture_output=True,
                    text=True,
                    timeout=10,
                    creationflags=arena_core.NO_WINDOW_FLAGS,
                )

            # 1. build_resume_checkpoint preserves non-paused status and quota_pause=None
            rid_base = "20261222_060000_ckpt_status_reg"
            for non_paused_st in ("running", "done", "cancelled", "failed"):
                ck_q = fq.build_resume_checkpoint(
                    run_id=rid_base,
                    status=non_paused_st,
                    paused_stage="stage_2_compete",
                    pending_tracks=[{"index": 2, "name": "ModBeta", "owned_scope": "mod_b.py"}],
                    completed_groups=[{"index": 3, "pass": 2, "file_path": "tracks/group_p2_g3.md"}],
                )
                self.assertEqual(ck_q["status"], non_paused_st)
                self.assertIsNone(ck_q["quota_pause"])
                self.assertEqual(ck_q["quota_reason"], "")
                self.assertEqual(ck_q["pending_tracks"][0]["angle_name"], "ModBeta")
                self.assertEqual(ck_q["completed_groups"][0]["group_idx"], 3)
                self.assertEqual(ck_q["completed_groups"][0]["pass"], 2)

                ck_core = arena_core.build_resume_checkpoint(
                    run_id=rid_base,
                    status=non_paused_st,
                    paused_stage="stage_2_compete",
                    pending_tracks=[{"index": 2, "name": "ModBeta", "owned_scope": "mod_b.py"}],
                    completed_groups=[{"index": 4, "pass": 1, "file_path": "tracks/group_p1_g4.md"}],
                )
                self.assertEqual(ck_core["status"], non_paused_st)
                self.assertIsNone(ck_core["quota_pause"])
                self.assertEqual(ck_core["quota_reason"], "")
                self.assertEqual(ck_core["pending_tracks"][0]["angle_name"], "ModBeta")
                self.assertEqual(ck_core["completed_groups"][0]["group_idx"], 4)

            # Explicit group_idx=0 must survive without falling back to index
            ck_zero_grp = fq.build_resume_checkpoint(
                run_id=rid_base,
                completed_groups=[{"group_idx": 0, "index": 7, "pass": 1, "file_path": "tracks/g0.md"}],
                auto_resume_enabled=False,
            )
            self.assertEqual(ck_zero_grp["status"], "paused_quota")
            self.assertIsInstance(ck_zero_grp["quota_pause"], dict)
            self.assertFalse(ck_zero_grp["quota_pause"]["auto_resume_enabled"])
            self.assertEqual(ck_zero_grp["completed_groups"][0]["group_idx"], 0)

            # 2. _is_protected_paused_quota_run & prune_old_runs never protect running/done/failed runs
            now_ts = time.time()
            stale_running_id = "20260101_000010_crashed_running"
            stale_done_id = "20260101_000011_done_stale_ckpt"
            stale_failed_id = "20260101_000012_failed_stale_ckpt"
            real_paused_id = "20260101_000001_genuine_paused"
            newest_ids = [f"20260102_00000{i}_newest_done_{i}" for i in range(1, 4)]

            for st_rid, st_val in (
                (stale_running_id, "running"),
                (stale_done_id, "done"),
                (stale_failed_id, "failed"),
            ):
                sdir = os.path.join(tmp_runs, st_rid)
                os.makedirs(sdir, exist_ok=True)
                with open(os.path.join(sdir, "arena_state.json"), "w", encoding="utf-8") as f:
                    json.dump({"run_id": st_rid, "status": st_val}, f)
                # Deliberately seed a stale paused_quota checkpoint to ensure arena_state takes precedence
                stale_ck = fq.build_resume_checkpoint(run_id=st_rid, status="paused_quota")
                fq.save_resume_checkpoint(st_rid, stale_ck, tmp_runs)
                self.assertFalse(
                    arena_core._is_protected_paused_quota_run(sdir),
                    f"_is_protected_paused_quota_run must return False for status={st_val!r}",
                )
                # foxswarm_resume.py --status and --wait must reject with exit 1 & not_paused_quota
                for mode_flag in ("--status", "--export-args", "--wait"):
                    extra_flags = ["--poll-seconds", "0.02"] if mode_flag == "--wait" else []
                    proc = _run_cli(["--runs-dir", tmp_runs, "--run-id", st_rid, mode_flag, *extra_flags])
                    self.assertEqual(
                        proc.returncode,
                        1,
                        f"Expected exit 1 for {mode_flag} on {st_val} run, got {proc.returncode}: {proc.stdout}",
                    )
                    out_obj = json.loads(proc.stdout)
                    self.assertFalse(out_obj["ok"])
                    self.assertEqual(out_obj["error"], "not_paused_quota")
                    self.assertEqual(out_obj["status"], st_val)
                old_t = now_ts - 40 * 86400
                os.utime(sdir, (old_t, old_t))

            # Checkpoint-only non-paused status must also be rejected with exit 1
            ckpt_done_only_id = "20260101_000013_ckpt_done_only"
            os.makedirs(os.path.join(tmp_runs, ckpt_done_only_id), exist_ok=True)
            fq.save_resume_checkpoint(
                ckpt_done_only_id,
                fq.build_resume_checkpoint(run_id=ckpt_done_only_id, status="done"),
                tmp_runs,
            )
            p_ckpt_done = _run_cli(["--runs-dir", tmp_runs, "--run-id", ckpt_done_only_id, "--status"])
            self.assertEqual(p_ckpt_done.returncode, 1)
            p_ckpt_done_obj = json.loads(p_ckpt_done.stdout)
            self.assertEqual(p_ckpt_done_obj["error"], "not_paused_quota")
            self.assertEqual(p_ckpt_done_obj["status"], "done")

            # Seed genuine paused_quota run (oldest) + 3 newest done runs
            p_real_dir = os.path.join(tmp_runs, real_paused_id)
            os.makedirs(p_real_dir, exist_ok=True)
            real_ck = fq.build_resume_checkpoint(run_id=real_paused_id, status="paused_quota", resume_after_s=60)
            fq.save_resume_checkpoint(real_paused_id, real_ck, tmp_runs)
            with open(os.path.join(p_real_dir, "arena_state.json"), "w", encoding="utf-8") as f:
                json.dump(real_ck, f)
            self.assertTrue(arena_core._is_protected_paused_quota_run(p_real_dir))
            oldest_t = now_ts - 90 * 86400
            os.utime(p_real_dir, (oldest_t, oldest_t))

            for idx_n, n_rid in enumerate(newest_ids):
                ndir = os.path.join(tmp_runs, n_rid)
                os.makedirs(ndir, exist_ok=True)
                with open(os.path.join(ndir, "arena_state.json"), "w", encoding="utf-8") as f:
                    json.dump({"run_id": n_rid, "status": "done"}, f)
                t_new = now_ts - (3 - idx_n) * 60
                os.utime(ndir, (t_new, t_new))

            arena_core.prune_old_runs(runs_dir=tmp_runs, max_runs=3)
            self.assertTrue(os.path.isdir(p_real_dir), "Genuine paused_quota run must survive pruning")
            self.assertFalse(os.path.isdir(os.path.join(tmp_runs, stale_running_id)), "Crashed running run must be pruned")
            self.assertFalse(os.path.isdir(os.path.join(tmp_runs, stale_done_id)), "Old done run must be pruned")
            self.assertFalse(os.path.isdir(os.path.join(tmp_runs, stale_failed_id)), "Old failed run must be pruned")

            # 3. End-to-end workflow checks: normal done, graceful handoff, and inline multi-cycle backoff
            tracks_2 = [
                {"name": "ModAlpha", "strategy": "Build mod_a.py", "owned_scope": "mod_a.py", "deliverable_contract": "Ship mod_a.py."},
                {"name": "ModBeta", "strategy": "Build mod_b.py", "owned_scope": "mod_b.py", "deliverable_contract": "Ship mod_b.py."},
            ]
            base_wf_args = {
                **self._sharpened_fast_fields(),
                "task": "Build ModAlpha and ModBeta",
                "goal_title": "Quota Regression Verification",
                "goal_subtitle": "Verify status, nested quota_pause, and backoff",
                "studios": "code_strategy",
                "apply_to_workspace": False,
                "git_safety": False,
                "save_memory": False,
                "use_trajectory": False,
                "judges_count": 1,
                "max_rounds": 1,
                "runs_dir": tmp_runs,
                "tracks": tracks_2,
            }

            # 3a. Normal completed workflow writes status='done' & quota_pause=None to both JSON files
            r_done = self._run_workflow_harness(base_wf_args, stub_overrides={"judge_scores": [96]})
            done_rid = r_done["result"]["run_id"]
            done_ckpt = fq.load_resume_checkpoint(done_rid, tmp_runs)
            self.assertEqual(r_done["state"]["status"], "done")
            self.assertIsNone(r_done["state"].get("quota_pause"))
            self.assertEqual(done_ckpt["status"], "done")
            self.assertIsNone(done_ckpt.get("quota_pause"))
            self.assertEqual(done_ckpt.get("quota_reason"), "")
            self.assertFalse(arena_core._is_protected_paused_quota_run(r_done["run_dir"]))
            p_done_cli = _run_cli(["--runs-dir", tmp_runs, "--run-id", done_rid, "--status"])
            self.assertEqual(p_done_cli.returncode, 1)
            self.assertEqual(json.loads(p_done_cli.stdout)["error"], "not_paused_quota")

            # 3b. Graceful handoff (quota_auto_resume=False) writes paused_quota + angle_name + auto_resume_enabled=False
            async def _fail_beta_quota(agent_obj):
                if "ModBeta" in (agent_obj.role or ""):
                    raise RuntimeError("HTTP 429 RESOURCE_EXHAUSTED: quota exceeded")

            r_handoff = self._run_workflow_harness(
                {**base_wf_args, "quota_auto_resume": False, "quota_default_wait_seconds": 120},
                stub_overrides={"on_await": _fail_beta_quota},
            )
            ho_rid = r_handoff["result"]["run_id"]
            ho_ckpt = fq.load_resume_checkpoint(ho_rid, tmp_runs)
            self.assertEqual(r_handoff["result"]["status"], "paused_quota")
            self.assertFalse(r_handoff["result"]["approved"])
            self.assertEqual(r_handoff["state"]["status"], "paused_quota")
            self.assertEqual(ho_ckpt["status"], "paused_quota")
            self.assertIsInstance(r_handoff["state"].get("quota_pause"), dict)
            self.assertIsInstance(ho_ckpt.get("quota_pause"), dict)
            self.assertFalse(r_handoff["state"]["quota_pause"]["auto_resume_enabled"])
            self.assertFalse(ho_ckpt["quota_pause"]["auto_resume_enabled"])
            self.assertEqual(len(ho_ckpt["pending_tracks"]), 1)
            self.assertEqual(ho_ckpt["pending_tracks"][0]["angle_name"], "ModBeta")
            ho_qp_evs = [e for e in r_handoff["events"] if e.get("type") == "quota_paused"]
            self.assertTrue(len(ho_qp_evs) >= 1)
            self.assertIs(ho_qp_evs[-1]["data"].get("auto_resume_enabled"), False)
            p_ho_cli = _run_cli(["--runs-dir", tmp_runs, "--run-id", ho_rid, "--status"])
            self.assertEqual(p_ho_cli.returncode, 0, f"Expected exit 0 for genuine paused_quota run: {p_ho_cli.stdout}")

            # 3c. Inline cooperative auto-resume across 2 cycles triggers exponential backoff & contracted event fields
            beta_attempts = {"n": 0}

            async def _fail_beta_twice(agent_obj):
                if "ModBeta" in (agent_obj.role or ""):
                    beta_attempts["n"] += 1
                    if beta_attempts["n"] <= 2:
                        raise RuntimeError("HTTP 429 RESOURCE_EXHAUSTED: quota exceeded")

            r_inline = self._run_workflow_harness(
                {
                    **base_wf_args,
                    "quota_auto_resume": True,
                    "quota_max_wait_cycles": 3,
                    "quota_max_wait_minutes": 5,
                    "quota_default_wait_seconds": 1,
                    "quota_poll_seconds": 0.05,
                },
                stub_overrides={"on_await": _fail_beta_twice, "judge_scores": [96]},
            )
            in_rid = r_inline["result"]["run_id"]
            in_ckpt = fq.load_resume_checkpoint(in_rid, tmp_runs)
            qp_events = [e for e in r_inline["events"] if e.get("type") == "quota_paused"]
            qr_events = [e for e in r_inline["events"] if e.get("type") == "quota_resumed"]
            self.assertEqual(len(qp_events), 2, f"Expected 2 inline quota_paused cycles, got {len(qp_events)}")
            self.assertEqual(len(qr_events), 2, f"Expected 2 quota_resumed events, got {len(qr_events)}")
            for ev in qp_events:
                self.assertIs(ev["data"].get("auto_resume_enabled"), True)
            self.assertGreater(
                qp_events[1]["data"]["resume_after_s"],
                qp_events[0]["data"]["resume_after_s"],
                f"Expected exponential backoff on cycle 2: {qp_events}",
            )
            for ev in qr_events:
                self.assertIn("remaining_pending_tracks", ev["data"])
                self.assertEqual(ev["data"]["remaining_pending_tracks"], 1)
            self.assertEqual(r_inline["state"]["status"], "done")
            self.assertIsNone(r_inline["state"].get("quota_pause"))
            self.assertEqual(in_ckpt["status"], "done")
            self.assertIsNone(in_ckpt.get("quota_pause"))
        finally:
            shutil.rmtree(tmp_runs, ignore_errors=True)

    def test_69_long_export_watchdog_heavy_media_recovery_and_jury_guard(self):
        # 1. read_transcript_progress_signature tracks sibling ../tasks/*.log safely without touching transcript.jsonl
        tmp_brain = tempfile.mkdtemp(prefix="foxswarm_t69_brain_")
        try:
            cid = "d6912222-3333-4444-5555-666677778888"
            sysgen_dir = os.path.join(tmp_brain, cid, ".system_generated")
            logs_dir = os.path.join(sysgen_dir, "logs")
            tasks_dir = os.path.join(sysgen_dir, "tasks")
            os.makedirs(logs_dir, exist_ok=True)
            tr_p = os.path.join(logs_dir, "transcript.jsonl")
            with open(tr_p, "w", encoding="utf-8") as f:
                f.write(json.dumps({"type": "USER_INPUT", "content": "[ARENA_TAG run=run_t69 agent=stage_3_r2_improve_1]"}) + "\n")

            self.assertIsNone(arena_core.read_transcript_progress_signature(""))
            self.assertIsNone(arena_core.read_transcript_progress_signature(os.path.join(logs_dir, "missing.jsonl")))

            sig_no_tasks = arena_core.read_transcript_progress_signature(tr_p)
            self.assertIsNotNone(sig_no_tasks)

            os.makedirs(tasks_dir, exist_ok=True)
            self.assertEqual(arena_core.read_transcript_progress_signature(tr_p), sig_no_tasks)

            # Non-.log files and subdirectories named *.log must be ignored
            with open(os.path.join(tasks_dir, "task-meta.json"), "w", encoding="utf-8") as f:
                f.write('{"status":"running"}\n')
            os.makedirs(os.path.join(tasks_dir, "nested_dir.log"), exist_ok=True)
            self.assertEqual(arena_core.read_transcript_progress_signature(tr_p), sig_no_tasks)

            # Active sibling tasks/task-*.log growth updates signature even while transcript.jsonl stays unchanged
            tr_stat_before = os.stat(tr_p)
            log_a = os.path.join(tasks_dir, "task-ffmpeg-export.log")
            with open(log_a, "w", encoding="utf-8") as f:
                f.write("frame=120 fps=30 time=00:00:04.00\n")
            sig_log1 = arena_core.read_transcript_progress_signature(tr_p)
            self.assertNotEqual(sig_log1, sig_no_tasks)
            self.assertGreater(sig_log1[1], sig_no_tasks[1])
            self.assertGreaterEqual(sig_log1[0], sig_no_tasks[0])

            with open(log_a, "a", encoding="utf-8") as f:
                f.write("frame=240 fps=30 time=00:00:08.00\n")
            sig_log2 = arena_core.read_transcript_progress_signature(tr_p)
            self.assertNotEqual(sig_log2, sig_log1)
            self.assertGreater(sig_log2[1], sig_log1[1])

            # Second sibling .log file sums into total size
            log_b = os.path.join(tasks_dir, "task-gif-palette.log")
            with open(log_b, "w", encoding="utf-8") as f:
                f.write("palettegen pass 1 done\n")
            sig_log3 = arena_core.read_transcript_progress_signature(tr_p)
            self.assertGreater(sig_log3[1], sig_log2[1])
            # Active open-handle streaming on Windows NTFS (write + flush without closing handle)
            # must immediately update the signature via live MFT metadata (os.lstat), not stale scandir cache
            log_live = os.path.join(tasks_dir, "task-live-open.log")
            with open(log_live, "w", encoding="utf-8") as live_fh:
                live_fh.write("frame=300 fps=30 time=00:00:10.00\n")
                live_fh.flush()
                sig_open_1 = arena_core.read_transcript_progress_signature(tr_p)
                self.assertNotEqual(sig_open_1, sig_log3)
                self.assertGreater(sig_open_1[1], sig_log3[1])

                live_fh.write("frame=420 fps=30 time=00:00:14.00\n")
                live_fh.flush()
                sig_open_2 = arena_core.read_transcript_progress_signature(tr_p)
                self.assertNotEqual(sig_open_2, sig_open_1)
                self.assertGreater(sig_open_2[1], sig_open_1[1])

            tr_stat_after = os.stat(tr_p)
            self.assertEqual((tr_stat_before.st_mtime_ns, tr_stat_before.st_size), (tr_stat_after.st_mtime_ns, tr_stat_after.st_size))

            # Symlinked .log entries must be skipped via follow_symlinks=False without invoking os.lstat,
            # and non-regular TOCTOU swaps must be filtered out via stat.S_ISREG(tst.st_mode)
            class _FakeSymlinkEntry:
                name = "task-symlink.log"
                path = os.path.join(tasks_dir, "task-symlink.log")

                def is_file(self, *, follow_symlinks=True):
                    if follow_symlinks:
                        raise AssertionError("follow_symlinks=False must be enforced on task log entries")
                    return False

                def stat(self, *, follow_symlinks=True):
                    raise AssertionError("symlinked task log entry must not be stat'd")

            class _FakeToctouSymlinkEntry:
                name = "task-toctou.log"
                path = os.path.join(tasks_dir, "task-toctou.log")

                def is_file(self, *, follow_symlinks=True):
                    if follow_symlinks:
                        raise AssertionError("follow_symlinks=False must be enforced on task log entries")
                    return True

                def stat(self, *, follow_symlinks=True):
                    raise AssertionError("task log progress must use os.lstat, not cached DirEntry.stat")

            class _FakeScandirCtx:
                def __init__(self, entries):
                    self._entries = entries

                def __enter__(self):
                    return iter(self._entries)

                def __exit__(self, exc_type, exc, tb):
                    return False

            orig_scandir = os.scandir
            orig_lstat = os.lstat

            def _guarded_lstat(p, *args, **kwargs):
                base = os.path.basename(str(p))
                if base == "task-symlink.log":
                    raise AssertionError("symlinked task log entry must not be lstat'd when is_file(follow_symlinks=False) is False")
                if base == "task-toctou.log":
                    return os.stat_result((stat.S_IFLNK | 0o777, 0, 0, 1, 0, 0, 4096, 0, 9999999999, 0))
                return orig_lstat(p, *args, **kwargs)

            try:
                os.lstat = _guarded_lstat
                os.scandir = lambda _p: _FakeScandirCtx([_FakeSymlinkEntry()])
                self.assertEqual(arena_core.read_transcript_progress_signature(tr_p), sig_no_tasks)

                os.scandir = lambda _p: _FakeScandirCtx([_FakeToctouSymlinkEntry()])
                self.assertEqual(arena_core.read_transcript_progress_signature(tr_p), sig_no_tasks)
            finally:
                os.scandir = orig_scandir
                os.lstat = orig_lstat

            # Live await_with_stall_watchdog + SharedTranscriptPoller proof: streaming ../tasks/*.log prevents false stall,
            # while hard_timeout_s still catches runaway loops
            wf_path = os.path.join(SCRIPTS_DIR, "foxswarm_workflow.py")
            wf_ast = ast.parse(self._get_wrapped_workflow_source(wf_path))
            poller_defs = [
                n for n in wf_ast.body[0].body
                if isinstance(n, (ast.ClassDef, ast.AsyncFunctionDef))
                and n.name in ("SharedTranscriptPoller", "await_with_stall_watchdog")
            ]
            ns_pol = {
                "asyncio": asyncio,
                "time": time,
                "arena_core": arena_core,
                "active_studios": ["video_motion"],
                "agent_stall_timeout_override": None,
                "agent_hard_timeout_override": None,
                "agent_watchdog_poll_override": None,
            }
            mod_pol = self._load_temp_module(
                "_foxswarm_t69_poller",
                ast.unparse(ast.Module(body=poller_defs, type_ignores=[])),
                initial_globals=ns_pol,
            )

            async def _verify_task_log_watchdog():
                pol = mod_pol.SharedTranscriptPoller(run_id="run_t69", brain_dir=tmp_brain)
                mod_pol.transcript_poller = pol
                aw = mod_pol.await_with_stall_watchdog
                try:
                    live_watchdog_log = os.path.join(tasks_dir, "task-watchdog-open.log")

                    async def _streaming_export():
                        with open(live_watchdog_log, "w", encoding="utf-8") as fh:
                            for step in range(10):
                                await asyncio.sleep(0.055)
                                fh.write(f"export chunk {step}\n")
                                fh.flush()
                        return "EXPORT_OK"

                    res = await aw(
                        _streaming_export(),
                        "stage_3_r2_improve",
                        "R2 · Media Improver",
                        "stage_3_r2_improve_1",
                        stall_timeout_s=0.25,
                        initial_think_timeout_s=0.25,
                        hard_timeout_s=2.5,
                        poll_interval_s=0.03,
                        poller=pol,
                    )
                    self.assertEqual(res, "EXPORT_OK")

                    runaway_log = os.path.join(tasks_dir, "task-watchdog-runaway.log")

                    async def _infinite_logger():
                        idx = 0
                        with open(runaway_log, "w", encoding="utf-8") as fh:
                            while True:
                                await asyncio.sleep(0.04)
                                idx += 1
                                fh.write(f"loop {idx}\n")
                                fh.flush()

                    with self.assertRaises(arena_core.AgentStallError) as hard_ctx:
                        await aw(
                            _infinite_logger(),
                            "stage_3_r2_improve",
                            "R2 · Runaway Logger",
                            "stage_3_r2_improve_1",
                            stall_timeout_s=0.25,
                            initial_think_timeout_s=0.25,
                            hard_timeout_s=0.45,
                            hard_grace_extension_s=0.0,
                            poll_interval_s=0.03,
                            poller=pol,
                        )
                    self.assertEqual(hard_ctx.exception.kind, "hard_timeout")
                finally:
                    await pol.aclose()

            asyncio.run(_verify_task_log_watchdog())
        finally:
            shutil.rmtree(tmp_brain, ignore_errors=True)

        # 2. resolve_agent_timeouts: heavy_media improve upgraded to (600, 720, 2400) while standard stays (270, 360, 1200)
        for heavy_studios in (["video_motion"], ["3d_webgl"], ["video_motion", "ai_visuals_brand"]):
            t_hm = arena_core.resolve_agent_timeouts("stage_3_r2_improve", heavy_studios)
            self.assertEqual(
                (t_hm["stall_timeout_s"], t_hm["initial_think_timeout_s"], t_hm["hard_timeout_s"]),
                (600.0, 720.0, 2400.0),
                f"Unexpected heavy_media improve timeouts for {heavy_studios}: {t_hm}",
            )
        for std_studios in (["code_strategy"], ["apps_web_ui"], ["ai_visuals_brand"], []):
            t_std = arena_core.resolve_agent_timeouts("stage_3_r1_improve", std_studios)
            self.assertEqual(
                (t_std["stall_timeout_s"], t_std["initial_think_timeout_s"], t_std["hard_timeout_s"]),
                (270.0, 360.0, 1200.0),
                f"Unexpected standard improve timeouts for {std_studios}: {t_std}",
            )
        t_hm_ov = arena_core.resolve_agent_timeouts("stage_3_r2_improve", ["video_motion"], stall_override=90, hard_override=300)
        self.assertEqual((t_hm_ov["stall_timeout_s"], t_hm_ov["initial_think_timeout_s"], t_hm_ov["hard_timeout_s"]), (90.0, 90.0, 300.0))

        # 3. safe_run_agent stall recovery preserves 1.0x on unoverridden heavy_media, shrinks 0.75x on standard/overridden
        wf_path = os.path.join(SCRIPTS_DIR, "foxswarm_workflow.py")
        wf_ast = ast.parse(self._get_wrapped_workflow_source(wf_path))
        sra_defs = [
            n for n in wf_ast.body[0].body
            if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))
            and n.name in ("_parse_partial_score", "_extract_judge_partial", "_estimate_payload_bytes", "safe_run_agent")
        ]
        sra_src = ast.unparse(ast.Module(body=sra_defs, type_ignores=[]))

        async def _run_recovery_case(studios_val, stall_ov=None, hard_ov=None):
            recorded = []
            seq = {"k": 0}

            class _FakeAgent:
                conversation_id = "conv-rec-t69"

                def __init__(self, prompt):
                    self.prompt = prompt

            async def _fake_watchdog(a_obj, _phase, _role, _tag, **kw):
                recorded.append({
                    "stall": kw["stall_timeout_s"],
                    "init": kw["initial_think_timeout_s"],
                    "hard": kw["hard_timeout_s"],
                    "prompt": a_obj.prompt,
                })
                if len(recorded) == 1:
                    raise arena_core.AgentStallError("stalled once", kind="stall", elapsed_s=kw["stall_timeout_s"], idle_s=kw["stall_timeout_s"])
                return {"summary": "recovered cleanly"}

            def _next_key(p):
                seq["k"] += 1
                return f"{p}_{seq['k']}"

            ns_sra = {
                "asyncio": asyncio,
                "time": time,
                "arena_core": arena_core,
                "active_studios": list(studios_val),
                "agent_stall_timeout_override": stall_ov,
                "agent_hard_timeout_override": hard_ov,
                "agent_watchdog_poll_override": None,
                "recover_on_stall": True,
                "model_tier": "inherit",
                "run_id": "run_t69_rec",
                "next_agent_key": _next_key,
                "emit_live": lambda *_a, **_kw: None,
                "log": lambda *_a, **_kw: None,
                "telemetry": arena_core.TelemetryTracker(),
                "agent": lambda prompt, **_kw: _FakeAgent(prompt),
                "await_with_stall_watchdog": _fake_watchdog,
                "_tokens_used_fn": None,
                "_is_quota_exc": lambda _e: False,
                "_build_quota_error_from_exc": lambda *_a, **_kw: (None, {"delay_s": 0, "resume_at_iso": "", "source": ""}, ""),
                "quota_wait_cycles_session": 0,
            }
            mod_sra = self._load_temp_module(f"_foxswarm_t69_sra_{len(studios_val)}_{stall_ov}", sra_src, initial_globals=ns_sra)
            out = await mod_sra.safe_run_agent("stage_3_r2_improve", "Render final deliverables.", {}, "R2 · Improver")
            return out, recorded

        async def _verify_all_recovery_cases():
            # 3a. Heavy media unoverridden (video_motion + ai_visuals_brand): 1.0x preserved + incremental/progress hint
            out_vm, rec_vm = await _run_recovery_case(["video_motion", "ai_visuals_brand"], stall_ov=None, hard_ov=None)
            self.assertTrue(out_vm["ok"] and out_vm["recovered_from_stall"])
            self.assertEqual(len(rec_vm), 2)
            self.assertEqual((rec_vm[0]["stall"], rec_vm[0]["init"], rec_vm[0]["hard"]), (600.0, 720.0, 2400.0))
            self.assertEqual((rec_vm[1]["stall"], rec_vm[1]["init"], rec_vm[1]["hard"]), (600.0, 720.0, 2400.0))
            rec_prompt_low = rec_vm[1]["prompt"].lower()
            self.assertTrue(rec_vm[1]["prompt"].startswith("Recovery Mode:"))
            self.assertIn("incrementally", rec_prompt_low)
            self.assertIn("per file", rec_prompt_low)
            self.assertIn("progress logs", rec_prompt_low)

            # 3b. Heavy media unoverridden (3d_webgl): 1.0x preserved
            out_3d, rec_3d = await _run_recovery_case(["3d_webgl"], stall_ov=None, hard_ov=None)
            self.assertTrue(out_3d["ok"] and out_3d["recovered_from_stall"])
            self.assertEqual((rec_3d[1]["stall"], rec_3d[1]["init"], rec_3d[1]["hard"]), (600.0, 720.0, 2400.0))

            # 3c. Non-heavy-media (code_strategy): 0.75x shrink preserved
            out_cs, rec_cs = await _run_recovery_case(["code_strategy"], stall_ov=None, hard_ov=None)
            self.assertTrue(out_cs["ok"] and out_cs["recovered_from_stall"])
            self.assertEqual((rec_cs[0]["stall"], rec_cs[0]["init"], rec_cs[0]["hard"]), (270.0, 360.0, 1200.0))
            self.assertEqual((rec_cs[1]["stall"], rec_cs[1]["init"], rec_cs[1]["hard"]), (202.5, 202.5, 900.0))

            # 3d. Heavy media with explicit stall override (e.g. fast tests): 0.75x shrink preserved
            out_ov, rec_ov = await _run_recovery_case(["video_motion"], stall_ov=0.4, hard_ov=1.0)
            self.assertTrue(out_ov["ok"] and out_ov["recovered_from_stall"])
            self.assertEqual((rec_ov[0]["stall"], rec_ov[0]["init"], rec_ov[0]["hard"]), (0.4, 0.4, 1.0))
            self.assertEqual((rec_ov[1]["stall"], rec_ov[1]["init"], rec_ov[1]["hard"]), (0.3, 0.3, 0.75))

        asyncio.run(_verify_all_recovery_cases())

        # 4. SKILL.md forbids manual post-failure Jury bypass while preserving < 95 lines, English, tool-call-first & hygiene
        skill_path = os.path.join(ARENA_ROOT, "SKILL.md")
        with open(skill_path, "rb") as f:
            sk_bytes = f.read()
        self.assertFalse(sk_bytes.startswith(b"\xef\xbb\xbf"))
        sk_raw = sk_bytes.decode("utf-8")
        sk_lines = sk_raw.splitlines()
        self.assertLess(len(sk_lines), 95, f"SKILL.md must stay < 95 lines, got {len(sk_lines)}")
        self.assertFalse(arena_core.detect_long_dashes(sk_raw)["found"])
        sk_low = sk_raw.lower()
        self.assertRegex(
            sk_low,
            r"never\b.{0,80}\b(?:hand[- ]fix|hand[- ]patch|export)\b.{0,90}\bbypass\b.{0,25}\bjury\b",
            "SKILL.md must forbid manual post-failure edits/exports bypassing the Jury",
        )
        self.assertRegex(
            sk_low,
            r"(?:unapproved|failed).{0,160}re-run\s+`?run_workflow`?.{0,80}focused mode",
            "SKILL.md must direct re-running run_workflow (Focused Mode) after unapproved/failed runs",
        )

        # 5. docs/ARCHITECTURE.md synced with sibling ../tasks/*.log monitoring and 600s/2400s heavy-media improve ceilings
        arch_path = os.path.join(PLUGIN_ROOT, "docs", "ARCHITECTURE.md")
        with open(arch_path, encoding="utf-8") as f:
            arch_txt = f.read()
        self.assertFalse(arena_core.detect_long_dashes(arch_txt)["found"])
        self.assertIn("../tasks/*.log", arch_txt)
        self.assertIn("| `improve` | `270s` | `1200s` | `600s` | `2400s` |", arch_txt)
        self.assertIn("1.0x", arch_txt)

    def test_77_lot_a_lot_b_engine_memory_safety_and_sync(self):
        la = self._load_sibling_module("foxswarm_lesson_attribution")
        tmp_root = tempfile.mkdtemp(prefix="foxswarm_t77_")
        orig_cwd = os.getcwd()
        orig_mem_path = arena_core.MEMORY_FILE_PATH
        orig_mem_env = os.environ.get("FOXSWARM_MEMORY_FILE")
        orig_la_mode = os.environ.get("LESSON_ATTRIBUTION_MODE")
        try:
            # 1. C1: Gate record_injection/record_outcome on save_memory or explicit args.memory_dir
            mem_default = os.path.join(tmp_root, "mem_default")
            os.makedirs(mem_default, exist_ok=True)
            os.environ["LESSON_ATTRIBUTION_MODE"] = "enforce"
            admitted = la.admit_lesson(
                mem_default,
                {
                    "domain": "code_strategy",
                    "studio_tags": ["code_strategy"],
                    "cue": "python parser",
                    "lesson": "validate parser edge inputs before commit",
                    "error_signature": "sig_c1_gate",
                },
                final_approved=True,
                run_id="seed_r0",
            )
            self.assertTrue(admitted["admitted"])
            ev_default_path = os.path.join(mem_default, la.EVENTS_FILENAME)
            with open(ev_default_path, encoding="utf-8") as _ef:
                before_lines = len(_ef.read().splitlines())
            os.environ["FOXSWARM_MEMORY_FILE"] = os.path.join(mem_default, "lessons_learned.md")
            arena_core.MEMORY_FILE_PATH = os.environ["FOXSWARM_MEMORY_FILE"]
            tmp_runs_c1 = os.path.join(tmp_root, "runs_c1")
            r_no_write = self._run_workflow_harness(
                {
                    **self._sharpened_fast_fields(),
                    "task": "Refactor python parser validation cleanly",
                    "studios": "code_strategy",
                    "apply_to_workspace": False,
                    "git_safety": False,
                    "save_memory": False,
                    "memory_dir": None,
                    "use_trajectory": False,
                    "judges_count": 1,
                    "max_rounds": 1,
                    "runs_dir": tmp_runs_c1,
                    "tracks": [
                        {"name": "ParserA", "strategy": "Check parser", "owned_scope": "a.py", "deliverable_contract": "Ship a.py."},
                        {"name": "ParserB", "strategy": "Check parser edge", "owned_scope": "b.py", "deliverable_contract": "Ship b.py."},
                    ],
                },
                stub_overrides={"judge_scores": [96]},
            )
            self.assertTrue(r_no_write["result"]["blind_audit"]["approved"])
            with open(ev_default_path, encoding="utf-8") as _ef:
                after_lines = len(_ef.read().splitlines())
            self.assertEqual(
                after_lines,
                before_lines,
                "save_memory=False without explicit memory_dir must not write to default lessons_events.jsonl",
            )
            # Explicit args.memory_dir allows isolated attribution writes even when save_memory=False
            r_explicit_mem = self._run_workflow_harness(
                {
                    **self._sharpened_fast_fields(),
                    "task": "Refactor python parser validation cleanly",
                    "studios": "code_strategy",
                    "apply_to_workspace": False,
                    "git_safety": False,
                    "save_memory": False,
                    "memory_dir": mem_default,
                    "use_trajectory": False,
                    "judges_count": 1,
                    "max_rounds": 1,
                    "runs_dir": tmp_runs_c1,
                    "tracks": [
                        {"name": "ParserA", "strategy": "Check parser", "owned_scope": "a.py", "deliverable_contract": "Ship a.py."},
                        {"name": "ParserB", "strategy": "Check parser edge", "owned_scope": "b.py", "deliverable_contract": "Ship b.py."},
                    ],
                },
                stub_overrides={"judge_scores": [96]},
            )
            self.assertTrue(r_explicit_mem["result"]["blind_audit"]["approved"])
            with open(ev_default_path, encoding="utf-8") as _ef:
                after_explicit = len(_ef.read().splitlines())
            self.assertGreater(after_explicit, before_lines, "Explicit args.memory_dir must record attribution events")

            # 2. C2: IDE install dir guard, work_dir inference, binary exclusion, 100 MB cap, simple glob normalization
            ide_dir = os.path.join(tmp_root, "fake_ide")
            os.makedirs(os.path.join(ide_dir, "resources"), exist_ok=True)
            with open(os.path.join(ide_dir, "resources", "app.asar"), "wb") as f:
                f.write(b"ASAR")
            self.assertTrue(arena_core.is_ide_or_app_install_dir(ide_dir))
            self.assertEqual(arena_core.snapshot_workspace_inventory(ide_dir, scopes=None), [])

            ide_dir2 = os.path.join(tmp_root, "fake_ide_uninst")
            os.makedirs(ide_dir2, exist_ok=True)
            with open(os.path.join(ide_dir2, "Uninstall SampleApp.exe"), "wb") as f:
                f.write(b"MZ")
            self.assertTrue(arena_core.is_ide_or_app_install_dir(ide_dir2))

            proj_dir = os.path.join(tmp_root, "real_project")
            os.makedirs(os.path.join(proj_dir, "src"), exist_ok=True)
            os.makedirs(os.path.join(proj_dir, "tests"), exist_ok=True)
            with open(os.path.join(proj_dir, "src", "app.ts"), "w", encoding="utf-8") as f:
                f.write("export const a = 1;\n")
            with open(os.path.join(proj_dir, "tests", "app.test.ts"), "w", encoding="utf-8") as f:
                f.write("export const t = 1;\n")
            self.assertFalse(arena_core.is_ide_or_app_install_dir(proj_dir))
            inferred = arena_core.resolve_effective_work_dir(
                explicit_work_dir=None,
                fallback_cwd=ide_dir,
                tracks=[
                    {"name": "Src", "owned_scope": os.path.join(proj_dir, "src", "app.ts")},
                    {"name": "Tests", "owned_scope": os.path.join(proj_dir, "tests", "*.test.ts")},
                ],
            )
            self.assertEqual(os.path.realpath(inferred), os.path.realpath(proj_dir))
            self.assertEqual(
                os.path.realpath(arena_core.resolve_effective_work_dir(proj_dir, fallback_cwd=ide_dir)),
                os.path.realpath(proj_dir),
            )

            # Simple file-extension glob normalization enables direct_disjoint_write safely
            glob_ok = arena_core.are_track_scopes_disjoint(
                [
                    {"name": "Src", "owned_scope": "src/app.ts"},
                    {"name": "Tests", "owned_scope": "tests/*.test.ts"},
                ],
                cwd=proj_dir,
            )
            self.assertTrue(glob_ok["disjoint"], f"Expected simple ext glob to be disjoint: {glob_ok}")
            self.assertIn("tests", glob_ok["resolved_paths"])
            glob_overlap = arena_core.are_track_scopes_disjoint(
                [
                    {"name": "T1", "owned_scope": "tests/*.test.ts"},
                    {"name": "T2", "owned_scope": "tests/helper.ts"},
                ],
                cwd=proj_dir,
            )
            self.assertFalse(glob_overlap["disjoint"])
            glob_root = arena_core.are_track_scopes_disjoint([{"name": "T1", "owned_scope": "*.test.ts"}], cwd=proj_dir)
            self.assertFalse(glob_root["disjoint"])

            # Binary/media exclusion and total backup cap in snapshot_workspace_files
            bak_src = os.path.join(tmp_root, "bak_src")
            os.makedirs(bak_src, exist_ok=True)
            kept_txt = os.path.join(bak_src, "keep.py")
            with open(kept_txt, "w", encoding="utf-8") as f:
                f.write("print('ok')\n")
            extra_txt = os.path.join(bak_src, "extra.py")
            with open(extra_txt, "w", encoding="utf-8") as f:
                f.write("x = '" + ("a" * 500) + "'\n")
            excluded_paths = []
            for bad_ext in (".pak", ".dll", ".exe", ".dat", ".asar", ".mp4", ".wav", ".mov"):
                bp = os.path.join(bak_src, f"skip{bad_ext}")
                with open(bp, "wb") as f:
                    f.write(b"\x00" * 32)
                excluded_paths.append(bp)
            saved_bak = arena_core.snapshot_workspace_files(
                bak_src,
                [kept_txt, extra_txt, *excluded_paths],
                os.path.join(tmp_root, "bak_out"),
                max_total_bytes=200,
            )
            saved_bases = {os.path.basename(e["src"]) for e in saved_bak}
            self.assertEqual(saved_bases, {"keep.py"})

            # 3. M4: Ignore localhost/127.0.0.1/workspace URLs & expand greenfield refactor_signals
            for local_task in (
                "Check http://localhost:3000/dashboard layout",
                "Verify http://127.0.0.1:8080/api/run and http://[::1]:5173",
                "Test http://workspace.local/preview and https://workspace/app",
            ):
                self.assertFalse(
                    arena_core.resolve_grounding_enabled(True, None, "auto", fast_start_enabled=True, raw_task=local_task),
                    f"Expected local/workspace URL to skip grounding: {local_task}",
                )
            self.assertTrue(
                arena_core.resolve_grounding_enabled(
                    True, None, "auto", fast_start_enabled=True, raw_task="Compare with https://linear.app/features"
                )
            )
            for verb in ("install", "setup", "upgrade", "resume", "finalize"):
                self.assertFalse(
                    arena_core.is_greenfield_visual_task(f"{verb} new landing page flow"),
                    f"Expected refactor signal '{verb}' to disable greenfield A/B",
                )

            # 4. Activity-aware +300s grace extension on await_with_stall_watchdog
            wf_path = os.path.join(SCRIPTS_DIR, "foxswarm_workflow.py")
            wf_ast = ast.parse(self._get_wrapped_workflow_source(wf_path))
            defs = [
                n for n in wf_ast.body[0].body
                if isinstance(n, (ast.ClassDef, ast.AsyncFunctionDef))
                and n.name in ("SharedTranscriptPoller", "await_with_stall_watchdog")
            ]
            ns_g = {
                "asyncio": asyncio,
                "time": time,
                "arena_core": arena_core,
                "active_studios": ["code_strategy"],
                "agent_stall_timeout_override": None,
                "agent_hard_timeout_override": None,
                "agent_watchdog_poll_override": None,
            }
            mod_g = self._load_temp_module(
                "_foxswarm_grace_unit",
                ast.unparse(ast.Module(body=defs, type_ignores=[])),
                initial_globals=ns_g,
            )
            sig_aw = inspect.signature(mod_g.await_with_stall_watchdog)
            self.assertEqual(sig_aw.parameters["hard_grace_extension_s"].default, 300.0)
            self.assertEqual(sig_aw.parameters["hard_grace_idle_s"].default, 60.0)

            tmp_brain = os.path.join(tmp_root, "brain_g")
            g_logs = os.path.join(tmp_brain, "c7711111-2222-3333-4444-555566667777", ".system_generated", "logs")
            os.makedirs(g_logs, exist_ok=True)
            g_tr = os.path.join(g_logs, "transcript.jsonl")
            with open(g_tr, "w", encoding="utf-8") as fh:
                fh.write(json.dumps({"type": "USER_INPUT", "content": "[ARENA_TAG run=run_t77 agent=a_grace]"}) + "\n")

            async def _check_grace():
                pol = mod_g.SharedTranscriptPoller(run_id="run_t77", brain_dir=tmp_brain)
                mod_g.transcript_poller = pol
                aw = mod_g.await_with_stall_watchdog

                async def _active_past_hard():
                    for step in range(9):
                        await asyncio.sleep(0.06)
                        with open(g_tr, "a", encoding="utf-8") as fh:
                            fh.write(json.dumps({"type": "PLANNER_RESPONSE", "content": f"hb_{step}"}) + "\n")
                    return "GRACE_OK"

                res_ok = await aw(
                    _active_past_hard(),
                    "stage_2_compete",
                    "GraceWorker",
                    "a_grace",
                    stall_timeout_s=0.45,
                    initial_think_timeout_s=0.45,
                    hard_timeout_s=0.35,
                    poll_interval_s=0.04,
                    poller=pol,
                    hard_grace_extension_s=0.50,
                    hard_grace_idle_s=60.0,
                )
                self.assertEqual(res_ok, "GRACE_OK")

                # Bounded: only ONE grace extension allowed even if still writing
                async def _active_forever():
                    step = 0
                    while True:
                        await asyncio.sleep(0.05)
                        step += 1
                        with open(g_tr, "a", encoding="utf-8") as fh:
                            fh.write(json.dumps({"type": "PLANNER_RESPONSE", "content": f"inf_{step}"}) + "\n")

                with self.assertRaises(arena_core.AgentStallError) as cm_bound:
                    await aw(
                        _active_forever(),
                        "stage_2_compete",
                        "BoundedWorker",
                        "a_grace",
                        stall_timeout_s=0.45,
                        initial_think_timeout_s=0.45,
                        hard_timeout_s=0.25,
                        poll_interval_s=0.04,
                        poller=pol,
                        hard_grace_extension_s=0.25,
                        hard_grace_idle_s=60.0,
                    )
                self.assertEqual(cm_bound.exception.kind, "hard_timeout")
                await pol.aclose()

            asyncio.run(_check_grace())

            # 5. H7: Real .py/.js > 512 KB still syntax-probed while generated .html bundle excluded
            h7_dir = os.path.join(tmp_root, "h7_ws")
            os.makedirs(h7_dir, exist_ok=True)
            big_py = os.path.join(h7_dir, "big_broken.py")
            with open(big_py, "w", encoding="utf-8") as f:
                f.write("# " + ("x" * (530 * 1024)) + "\ndef broken(:\n    pass\n")
            big_js = os.path.join(h7_dir, "big_broken.js")
            with open(big_js, "w", encoding="utf-8") as f:
                f.write("// " + ("y" * (530 * 1024)) + "\nfunction bad( {\n")
            big_html = os.path.join(h7_dir, "foxswarm.html")
            with open(big_html, "w", encoding="utf-8") as f:
                f.write("<html><!-- " + ("z" * (530 * 1024)) + " --></html>\n")
            pf_h7 = arena_core.run_local_preflight_probes(
                h7_dir,
                files_touched=["big_broken.py", "big_broken.js", "foxswarm.html"],
                active_studios=["code_strategy"],
                apply_to_workspace=True,
            )
            self.assertEqual(len(pf_h7["static_checks"]["py_syntax_errors"]), 1)
            if arena_core._resolve_stable_node_exe():
                self.assertEqual(len(pf_h7["static_checks"]["js_syntax_errors"]), 1)
            self.assertIn("foxswarm.html", pf_h7["probe_coverage"]["skipped_oversized"])

            # 6. H5-Python + H6 + H12-Python end-to-end workflow checks
            h5_ws = os.path.join(tmp_root, "h5_ws")
            h5_runs = os.path.join(tmp_root, "h5_runs")
            os.makedirs(h5_ws, exist_ok=True)
            h5_file = os.path.join(h5_ws, "edited.py")
            with open(h5_file, "w", encoding="utf-8") as f:
                f.write("VAL = 1\n")

            def _edit_h5(key, role, rid, rep):
                if key.startswith(("stage_2_synth", "stage_2_compete")):
                    with open(h5_file, "w", encoding="utf-8") as f:
                        f.write("VAL = 42  # valid edit preserved\n")
                    rep["files_touched"] = ["edited.py"]

            async def _fail_all_r1_judges(agent_obj):
                if "Judge" in (agent_obj.role or ""):
                    raise RuntimeError("Synthetic Judge 500 failure")

            r_h5 = self._run_workflow_harness(
                {
                    **self._sharpened_fast_fields(),
                    "task": "Update edited.py cleanly",
                    "studios": "code_strategy",
                    "work_dir": h5_ws,
                    "apply_to_workspace": True,
                    "git_safety": False,
                    "backup_safety": True,
                    "save_memory": False,
                    "use_trajectory": False,
                    "judges_count": 1,
                    "max_rounds": 1,
                    "runs_dir": h5_runs,
                    "tracks": [
                        {"name": "Solo", "strategy": "Edit edited.py", "owned_scope": "edited.py", "deliverable_contract": "Ship edited.py."},
                    ],
                },
                stub_overrides={"on_stage_reply": _edit_h5, "on_await": _fail_all_r1_judges},
            )
            self.assertEqual(r_h5["result"]["status"], "failed")
            self.assertEqual(r_h5["state"]["status"], "failed")
            self.assertEqual(r_h5["latest"]["status"], "failed")
            fin_h5 = next(e["data"] for e in r_h5["events"] if e["type"] == "run_finished")
            self.assertEqual(fin_h5["status"], "failed")
            with open(h5_file, encoding="utf-8") as h5_fh:
                h5_text = h5_fh.read()
            self.assertIn("VAL = 42", h5_text, "Round 1 all-judge failure must not roll back valid edits")

            # H6: stage_3_pre_jury_fix re-emits phase_started('stage_3_r1_judge') after completing
            h6_ws = os.path.join(tmp_root, "h6_ws")
            os.makedirs(h6_ws, exist_ok=True)
            h6_file = os.path.join(h6_ws, "dash_file.py")
            with open(h6_file, "w", encoding="utf-8") as f:
                f.write("MSG = 'ok'\n")

            def _h6_stage_reply(key, role, rid, rep):
                if key.startswith(("stage_2_compete", "stage_2_synth")):
                    with open(h6_file, "w", encoding="utf-8") as f:
                        f.write("MSG = 'bad \u2014 dash'\n")
                    rep["files_touched"] = ["dash_file.py"]
                elif key.startswith("stage_3_pre_jury_fix"):
                    with open(h6_file, "w", encoding="utf-8") as f:
                        f.write("MSG = 'clean - dash'\n")
                    rep["files_touched"] = ["dash_file.py"]

            r_h6 = self._run_workflow_harness(
                {
                    **self._sharpened_fast_fields(),
                    "task": "Update dash_file.py cleanly",
                    "studios": "code_strategy",
                    "work_dir": h6_ws,
                    "apply_to_workspace": True,
                    "git_safety": False,
                    "backup_safety": False,
                    "save_memory": False,
                    "use_trajectory": False,
                    "judges_count": 1,
                    "max_rounds": 1,
                    "runs_dir": h5_runs,
                    "tracks": [
                        {"name": "SoloH6", "strategy": "Edit dash_file.py", "owned_scope": "dash_file.py", "deliverable_contract": "Ship dash_file.py."},
                    ],
                },
                stub_overrides={"on_stage_reply": _h6_stage_reply, "judge_scores": [96]},
            )
            phase_ids_h6 = [e["data"]["stage_id"] for e in r_h6["events"] if e["type"] == "phase_started"]
            self.assertIn("stage_3_pre_jury_fix", phase_ids_h6)
            fix_idx = phase_ids_h6.index("stage_3_pre_jury_fix")
            self.assertIn(
                "stage_3_r1_judge",
                phase_ids_h6[fix_idx + 1 :],
                f"Expected stage_3_r1_judge re-emitted after stage_3_pre_jury_fix: {phase_ids_h6}",
            )

            # H12-Python: Post-director execution_mode persisted to arena_state.json and live_events.jsonl
            r_h12 = self._run_workflow_harness(
                {
                    "task": "Refactor two independent files",
                    "studios": "code_strategy",
                    "work_dir": h5_ws,
                    "apply_to_workspace": True,
                    "git_safety": False,
                    "backup_safety": False,
                    "save_memory": False,
                    "use_trajectory": False,
                    "enable_grounding": False,
                    "judges_count": 1,
                    "max_rounds": 1,
                    "runs_dir": h5_runs,
                },
                stub_overrides={
                    "director_execution_mode": "parallel_builders",
                    "director_angles": [
                        {"name": "Mod1", "strategy": "Build m1.py", "owned_scope": "m1.py"},
                        {"name": "Mod2", "strategy": "Build m2.py", "owned_scope": "m2.py"},
                    ],
                    "judge_scores": [96],
                },
            )
            self.assertEqual(r_h12["state"]["execution_mode"], "parallel_builders")
            self.assertEqual(r_h12["latest"]["execution_mode"], "parallel_builders")
            self.assertTrue(
                any(
                    e["type"] == "execution_mode_updated" and e["data"].get("execution_mode") == "parallel_builders"
                    for e in r_h12["events"]
                )
            )
            plan_h12 = next(e["data"] for e in r_h12["events"] if e["type"] == "plan_ready")
            self.assertEqual(plan_h12["execution_mode"], "parallel_builders")

            # 7. Sync script: --dry-run, real sync, --verify-only, drift detection & containment on canonical foxswarm layout
            sync_script = os.path.join(PLUGIN_ROOT, "scripts", "sync_live_plugin.mjs")
            git_marker = os.path.join(PLUGIN_ROOT, ".git")
            if os.path.isdir(git_marker) or os.path.isfile(git_marker):
                self.assertTrue(os.path.isfile(sync_script), f"Missing sync script at {sync_script}")
            if os.path.isfile(sync_script):
                node_exe = arena_core._resolve_stable_node_exe()
                if node_exe:
                    sync_dst = os.path.join(tmp_root, "live_plugin_target")
                    p_dry = arena_core.run_subprocess_bounded(
                        [node_exe, sync_script, "--dry-run", "--json", "--target", sync_dst],
                        timeout=15,
                        text=True,
                    )
                    self.assertEqual(p_dry.returncode, 0, p_dry.stderr)
                    dry_obj = json.loads(p_dry.stdout)
                    self.assertEqual(dry_obj["mode"], "dry_run")
                    self.assertEqual(dry_obj["layout"], "foxswarm")
                    self.assertGreater(dry_obj["copied"], 5)
                    self.assertFalse(os.path.exists(sync_dst))

                    p_sync = arena_core.run_subprocess_bounded(
                        [node_exe, sync_script, "--json", "--target", sync_dst],
                        timeout=20,
                        text=True,
                    )
                    self.assertEqual(p_sync.returncode, 0, p_sync.stderr)
                    sync_obj = json.loads(p_sync.stdout)
                    self.assertTrue(sync_obj["ok"])
                    self.assertEqual(sync_obj["layout"], "foxswarm")
                    self.assertEqual(sync_obj["verifiedSha256"], sync_obj["totalFiles"])
                    self.assertTrue(os.path.isfile(os.path.join(sync_dst, "sidecars", "foxswarm", "main.mjs")))

                    with open(os.path.join(sync_dst, "skills", "foxswarm", "SKILL.md"), encoding="utf-8") as fh:
                        synced_skill = fh.read()
                    self.assertIn("sidecar://foxswarm/foxswarm/", synced_skill)

                    p_ver = arena_core.run_subprocess_bounded(
                        [node_exe, sync_script, "--verify-only", "--json", "--target", sync_dst],
                        timeout=15,
                        text=True,
                    )
                    self.assertEqual(p_ver.returncode, 0, p_ver.stderr)
                    ver_obj = json.loads(p_ver.stdout)
                    self.assertTrue(ver_obj["ok"])
                    self.assertEqual(ver_obj["layout"], "foxswarm")
                    self.assertEqual(ver_obj["unchanged"], ver_obj["totalFiles"])

                    # 7b. SHA-256 drift detection must flag modified destination file
                    synced_pkg_path = os.path.join(sync_dst, "package.json")
                    with open(synced_pkg_path, encoding="utf-8") as fh:
                        raw_pkg = fh.read()
                    with open(synced_pkg_path, "w", encoding="utf-8") as fh:
                        fh.write(raw_pkg.replace("sidecars/foxswarm/main.mjs", "sidecars/drifted/main.mjs"))
                    p_drift = arena_core.run_subprocess_bounded(
                        [node_exe, sync_script, "--verify-only", "--json", "--target", sync_dst],
                        timeout=15,
                        text=True,
                    )
                    self.assertEqual(p_drift.returncode, 1)
                    drift_obj = json.loads(p_drift.stdout)
                    self.assertFalse(drift_obj["ok"])
                    self.assertEqual(drift_obj["mismatched"], 1)
                    self.assertEqual([c["path"] for c in drift_obj["changes"]], ["package.json"])

                    # 7c. Boundary/error checks: invalid --layout rejected + containment enforced on sidecars/foxswarm
                    p_bad_layout = arena_core.run_subprocess_bounded(
                        [node_exe, sync_script, "--layout", "bogus", "--dry-run", "--target", sync_dst],
                        timeout=15,
                        text=True,
                    )
                    self.assertNotEqual(p_bad_layout.returncode, 0)
                    self.assertIn("Invalid layout", p_bad_layout.stderr)

                    bad_containment_dst = os.path.join(tmp_root, "bad_foxswarm_ancestor")
                    os.makedirs(os.path.join(bad_containment_dst, "sidecars"), exist_ok=True)
                    with open(os.path.join(bad_containment_dst, "sidecars", "foxswarm"), "w", encoding="utf-8") as fh:
                        fh.write("not a directory\n")
                    p_bad_anc = arena_core.run_subprocess_bounded(
                        [node_exe, sync_script, "--layout", "foxswarm", "--dry-run", "--json", "--target", bad_containment_dst],
                        timeout=15,
                        text=True,
                    )
                    self.assertEqual(p_bad_anc.returncode, 1)
                    bad_anc_obj = json.loads(p_bad_anc.stdout)
                    self.assertFalse(bad_anc_obj["ok"])
                    self.assertTrue(
                        any("sidecars/foxswarm" in err for err in bad_anc_obj["errors"]),
                        f"Expected mapped destination containment error: {bad_anc_obj['errors']}",
                    )
        finally:
            os.chdir(orig_cwd)
            arena_core.MEMORY_FILE_PATH = orig_mem_path
            if orig_mem_env is None:
                os.environ.pop("FOXSWARM_MEMORY_FILE", None)
            else:
                os.environ["FOXSWARM_MEMORY_FILE"] = orig_mem_env
            if orig_la_mode is None:
                os.environ.pop("LESSON_ATTRIBUTION_MODE", None)
            else:
                os.environ["LESSON_ATTRIBUTION_MODE"] = orig_la_mode
            shutil.rmtree(tmp_root, ignore_errors=True)

    def test_79_media_loudness_intermediate_dirs_and_quiet_bypass(self):
        tmp_ws = tempfile.mkdtemp(prefix="foxswarm_t78_media_")
        try:
            # 1. Intermediate media path detection across all 7 working directories vs final deliverables
            for inter_rel in (
                "work/audio/mix.wav",
                "audio/raw/take1.wav",
                "stems/drums.wav",
                "assets/tmp/clip.mp4",
                "out/temp/pass1.mov",
                "scratch/preview.mp3",
                "cache/norm.m4a",
                "work/remotion-app/public/audio/sfx.wav",
            ):
                self.assertTrue(
                    arena_core.is_intermediate_media_path(inter_rel, work_dir=tmp_ws),
                    f"Expected intermediate path to be excluded: {inter_rel}",
                )
            for final_rel in (
                "outputs/final.mp4",
                "deliverables/stinger-alpha.mov",
                "final/raw_take_master.mp4",
                "promo.mp4",
            ):
                self.assertFalse(
                    arena_core.is_intermediate_media_path(final_rel, work_dir=tmp_ws),
                    f"Final deliverable path must not be falsely excluded: {final_rel}",
                )
            # Absolute path under a temp or antigravity/scratch workspace root must still classify by relative path
            scratch_ws = os.path.join(tmp_ws, ".gemini", "antigravity", "scratch", "demo-proj")
            os.makedirs(os.path.join(scratch_ws, "outputs"), exist_ok=True)
            final_under_scratch = os.path.join(scratch_ws, "outputs", "trailer.mp4")
            self.assertFalse(arena_core.is_intermediate_media_path(final_under_scratch, work_dir=scratch_ws))
            self.assertFalse(arena_core.is_intermediate_media_path(final_under_scratch, work_dir=None))

            # 2. Explicit quiet/lower-volume/ambient/negative-dB/silent bypass vs standard -14 LUFS tasks
            for bypass_task in (
                "Lower the audio volume of our completed transition by -6.0 dB",
                "Baisse le volume du son de 6 dB sur la sortie finale",
                "Build a quiet campfire ambient soundscape loop at -18.1 LUFS",
                "Start from seamless 12.000s campfire ambience audio in work/audio/loop.wav",
                "Create soft background music for a calm waiting screen",
                "Export a silent video output with no audio stream",
                "Master EBU R128 broadcast clip at -23 LUFS",
            ):
                self.assertTrue(
                    arena_core.should_bypass_media_loudness_cap(bypass_task),
                    f"Expected loudness cap bypass for task: {bypass_task!r}",
                )
            for strict_task in (
                "",
                "Create a 60fps SaaS launch promo video with upbeat music and voiceover",
                "Render a 3D scene with ambient lighting, ambient occlusion, soft shadows, and energetic soundtrack",
                "Render a promo video silently (silent QA, 0 visible windows) normalized to -14 LUFS with -1 dB true peak ceiling",
                "Produce a high-energy YouTube intro with punchy SFX",
            ):
                self.assertFalse(
                    arena_core.should_bypass_media_loudness_cap(strict_task),
                    f"Standard media task must keep strict -14 LUFS capping: {strict_task!r}",
                )

            # 3. Defense-in-depth in enforce_dual_caps: intermediate warnings never cap, corrupt media still caps at 75
            base_verdict = {
                "judge": "Judge",
                "score": 97,
                "concrete_proof_verified": True,
                "world_benchmark_passed": True,
                "anti_patterns_triggered": [],
                "blocking_issues": [],
            }
            v_inter = arena_core.enforce_dual_caps(
                [dict(base_verdict)],
                media_probe={
                    "status": "issues_found",
                    "errors": [],
                    "loudness_warnings": [
                        "work/audio/mix.wav: integrated loudness -20.0 LUFS deviates by 6.0 LU from -14.0 LUFS target (> 3.0 LU)",
                        "audio/raw/take1.wav: integrated loudness -26.0 LUFS deviates by 12.0 LU from -14.0 LUFS target (> 3.0 LU)",
                    ],
                },
                work_dir=tmp_ws,
            )[0]
            self.assertEqual(v_inter["score"], 97)
            self.assertNotIn("media_loudness_cap_80", v_inter["caps_applied"])

            v_bypass = arena_core.enforce_dual_caps(
                [dict(base_verdict)],
                media_probe={
                    "status": "ok",
                    "errors": [],
                    "loudness_warnings": [
                        "outputs/campfire.mp4: integrated loudness -18.1 LUFS deviates by 4.1 LU from -14.0 LUFS target (> 3.0 LU)"
                    ],
                    "loudness_cap_bypassed": True,
                },
                raw_task="Build quiet campfire ambient video",
                work_dir=tmp_ws,
            )[0]
            self.assertEqual(v_bypass["score"], 97)
            self.assertNotIn("media_loudness_cap_80", v_bypass["caps_applied"])

            v_corrupt = arena_core.enforce_dual_caps(
                [dict(base_verdict)],
                media_probe={
                    "status": "issues_found",
                    "errors": ["outputs/broken.mp4: ffprobe failed to read media stream"],
                    "loudness_warnings": ["outputs/broken.mp4: silent or unmeasurable audio (-inf LUFS vs -14.0 LUFS target)"],
                    "loudness_cap_bypassed": True,
                },
                raw_task="Lower audio volume by -6 dB",
                work_dir=tmp_ws,
            )[0]
            self.assertEqual(v_corrupt["score"], 75)
            self.assertIn("media_corrupt_cap_75", v_corrupt["caps_applied"])
            self.assertNotIn("media_loudness_cap_80", v_corrupt["caps_applied"])

            # 4. Real silent FFmpeg/FFprobe verification on intermediate vs final deliverables
            ffmpeg_exe = shutil.which("ffmpeg")
            ffprobe_exe = shutil.which("ffprobe")
            if ffmpeg_exe and ffprobe_exe:
                inter_work = os.path.join(tmp_ws, "work", "audio", "stem.wav")
                inter_raw = os.path.join(tmp_ws, "audio", "raw", "take.wav")
                final_out = os.path.join(tmp_ws, "outputs", "final_quiet.mp4")
                os.makedirs(os.path.dirname(inter_work), exist_ok=True)
                os.makedirs(os.path.dirname(inter_raw), exist_ok=True)
                os.makedirs(os.path.dirname(final_out), exist_ok=True)
                subprocess.run(
                    [
                        ffmpeg_exe, "-y",
                        "-f", "lavfi", "-i", "color=c=black:s=320x180:r=30:d=1",
                        "-f", "lavfi", "-i", "aevalsrc=0.04*sin(2*PI*1000*t):d=1:s=48000",
                        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
                        "-shortest", final_out,
                    ],
                    check=True,
                    capture_output=True,
                    timeout=20,
                    creationflags=arena_core.NO_WINDOW_FLAGS,
                )
                for wav_p in (inter_work, inter_raw):
                    subprocess.run(
                        [
                            ffmpeg_exe, "-y",
                            "-f", "lavfi", "-i", "aevalsrc=0.04*sin(2*PI*1000*t):d=1:s=48000",
                            wav_p,
                        ],
                        check=True,
                        capture_output=True,
                        timeout=20,
                        creationflags=arena_core.NO_WINDOW_FLAGS,
                    )

                # Intermediate-only files skip probing completely
                mp_only_inter = arena_core.probe_video_audio_ffmpeg(
                    tmp_ws, files_touched=["work/audio/stem.wav", "audio/raw/take.wav"]
                )
                self.assertEqual(mp_only_inter["status"], "skipped")
                self.assertEqual(mp_only_inter["loudness_warnings"], [])
                self.assertEqual(len(mp_only_inter["skipped_intermediate"]), 2)

                # Standard request caps final deliverable at 80 while skipping intermediate files
                mp_strict = arena_core.probe_video_audio_ffmpeg(
                    tmp_ws,
                    files_touched=["work/audio/stem.wav", "outputs/final_quiet.mp4"],
                    raw_task="Create a punchy 60fps product launch promo video with upbeat audio",
                )
                self.assertEqual(mp_strict["status"], "issues_found")
                self.assertFalse(mp_strict["loudness_cap_bypassed"])
                self.assertEqual([f["path"] for f in mp_strict["files"]], ["outputs/final_quiet.mp4"])
                self.assertTrue(mp_strict["loudness_warnings"])
                v_strict = arena_core.enforce_dual_caps([dict(base_verdict)], media_probe=mp_strict, work_dir=tmp_ws)[0]
                self.assertEqual(v_strict["score"], 80)
                self.assertIn("media_loudness_cap_80", v_strict["caps_applied"])

                # Explicit volume-reduction request keeps informational warning but bypasses 80 cap
                mp_lower = arena_core.probe_video_audio_ffmpeg(
                    tmp_ws,
                    files_touched=["work/audio/stem.wav", "audio/raw/take.wav", "outputs/final_quiet.mp4"],
                    raw_task="Lower the audio volume of our completed stinger by -6.0 dB",
                )
                self.assertEqual(mp_lower["status"], "ok")
                self.assertTrue(mp_lower["loudness_cap_bypassed"])
                self.assertEqual([f["path"] for f in mp_lower["files"]], ["outputs/final_quiet.mp4"])
                self.assertTrue(mp_lower["loudness_warnings"])
                md_lower = arena_core.format_preflight_markdown({"media_probe": mp_lower})
                self.assertIn("informational only", md_lower)
                self.assertIn("outputs/final_quiet.mp4", md_lower)
                self.assertFalse(arena_core.detect_long_dashes(md_lower)["found"])
                v_lower = arena_core.enforce_dual_caps(
                    [dict(base_verdict)],
                    media_probe=mp_lower,
                    raw_task="Lower the audio volume of our completed stinger by -6.0 dB",
                    work_dir=tmp_ws,
                )[0]
                self.assertEqual(v_lower["score"], 97)
                self.assertNotIn("media_loudness_cap_80", v_lower["caps_applied"])
        finally:
            shutil.rmtree(tmp_ws, ignore_errors=True)

    def test_80_launch_proof_exempts_pure_media_3d_and_remotion(self):
        tk = self._load_sibling_module("foxswarm_toolkit")
        tmp_ws = tempfile.mkdtemp(prefix="foxswarm_t79_launch_")
        tmp_runs = tempfile.mkdtemp(prefix="foxswarm_t79_runs_")
        try:
            def _write(rel, content="export const x = 1;\n"):
                full = os.path.join(tmp_ws, *rel.split("/"))
                os.makedirs(os.path.dirname(full), exist_ok=True)
                with open(full, "w", encoding="utf-8") as fh:
                    fh.write(content)
                return full

            # 1. Pure media/3D studio classification
            for pure_studios in (
                ["video_motion"],
                ["video_motion", "3d_webgl"],
                ["3d_webgl"],
                ["ai_visuals_brand"],
                ["video_motion", "ai_visuals_brand"],
                ["video_motion", "code_strategy"],
            ):
                self.assertTrue(arena_core.is_pure_media_or_3d_run(pure_studios), pure_studios)
            for app_studios in (
                ["apps_web_ui"],
                ["apps_web_ui", "3d_webgl"],
                ["apps_web_ui", "video_motion"],
                ["mobile_native"],
                ["mobile_native", "ai_visuals_brand"],
                ["mobile_native", "video_motion"],
                ["games"],
                ["games", "3d_webgl"],
                ["code_strategy"],
                [],
            ):
                self.assertFalse(arena_core.is_pure_media_or_3d_run(app_studios), app_studios)

            # 2. Target filtering: Remotion video project exempt; Vite, Next+@remotion/player, Expo, Electron, Godot enforced
            _write(
                "remotion-composer/package.json",
                json.dumps({
                    "dependencies": {"remotion": "^4.0.0", "@remotion/cli": "^4.0.0", "react": "^18.0.0", "react-dom": "^18.0.0"},
                    "scripts": {"dev": "remotion studio", "build": "remotion render src/index.tsx"},
                }),
            )
            _write("remotion-composer/src/Composition.tsx")
            _write(
                "web-app/package.json",
                json.dumps({
                    "dependencies": {"vite": "^5.0.0", "react": "^18.0.0", "react-dom": "^18.0.0"},
                    "scripts": {"dev": "vite", "build": "vite build"},
                }),
            )
            _write("web-app/src/App.tsx")
            _write(
                "saas-with-player/package.json",
                json.dumps({
                    "dependencies": {"next": "^15.0.0", "@remotion/player": "^4.0.0", "react": "^18.0.0", "react-dom": "^18.0.0"},
                    "scripts": {"dev": "next dev", "build": "next build"},
                }),
            )
            _write("saas-with-player/src/page.tsx")
            _write("mobile-app/package.json", json.dumps({"dependencies": {"expo": "^52.0.0"}}))
            _write("mobile-app/App.tsx")
            _write("desktop-app/package.json", json.dumps({"dependencies": {"electron": "^32.0.0"}}))
            _write("desktop-app/main.js")
            _write("game-app/project.godot", "[application]\n")
            _write("game-app/main.gd", "extends Node\n")

            raw_all = tk.find_runnable_targets(
                tmp_ws,
                [
                    "remotion-composer/src/Composition.tsx",
                    "web-app/src/App.tsx",
                    "saas-with-player/src/page.tsx",
                    "mobile-app/App.tsx",
                    "desktop-app/main.js",
                    "game-app/main.gd",
                ],
            )
            self.assertEqual(len(raw_all), 6)

            # Pure video/3D run exempts all targets by default
            self.assertEqual(
                arena_core.filter_runnable_targets_for_launch_proof(raw_all, active_studios=["video_motion", "3d_webgl"]),
                [],
            )

            # Hybrid apps_web_ui + video_motion drops ONLY remotion-composer and enforces all 5 real apps/games
            filtered_hybrid = arena_core.filter_runnable_targets_for_launch_proof(
                raw_all, active_studios=["apps_web_ui", "video_motion"]
            )
            kept_basenames = sorted(os.path.basename(t["root"]) for t in filtered_hybrid)
            self.assertEqual(
                kept_basenames,
                ["desktop-app", "game-app", "mobile-app", "saas-with-player", "web-app"],
            )

            # Hybrid mobile_native + ai_visuals_brand also preserves Expo/app launch proof enforcement
            filtered_mobile_brand = arena_core.filter_runnable_targets_for_launch_proof(
                raw_all, active_studios=["mobile_native", "ai_visuals_brand"]
            )
            self.assertEqual(
                sorted(os.path.basename(t["root"]) for t in filtered_mobile_brand),
                ["desktop-app", "game-app", "mobile-app", "saas-with-player", "web-app"],
            )

            # 3. enforce_dual_caps defense-in-depth on Remotion & pure media/3D vs genuine web app
            verdict = {
                "judge": "Judge",
                "score": 95,
                "concrete_proof_verified": True,
                "world_benchmark_passed": True,
                "anti_patterns_triggered": [],
                "blocking_issues": [],
            }
            remotion_missing = {
                "required": True,
                "ok": False,
                "kind": "web",
                "root": os.path.join(tmp_ws, "remotion-composer"),
                "reason": "nobody proved that this web app starts",
            }
            v_rem = arena_core.enforce_dual_caps([dict(verdict)], launch_proof=remotion_missing)[0]
            self.assertEqual(v_rem["score"], 95)
            self.assertNotIn("launch_proof_cap_80", v_rem["caps_applied"])

            web_missing = {
                "required": True,
                "ok": False,
                "kind": "web",
                "root": os.path.join(tmp_ws, "web-app"),
                "reason": "nobody proved that this web app starts",
            }
            v_web = arena_core.enforce_dual_caps([dict(verdict)], launch_proof=web_missing, active_studios=["apps_web_ui"])[0]
            self.assertEqual(v_web["score"], 80)
            self.assertIn("launch_proof_cap_80", v_web["caps_applied"])

            # 4. End-to-end workflow harness: pure video_motion+3d_webgl Remotion run passes 95/100 without launch_proof.json,
            # while genuine apps_web_ui Vite web app without launch_proof.json is strictly capped to 80/100
            remotion_png = _write("remotion-composer/keyframe_01.png", "\x89PNG\r\n\x1a\n" + ("0" * 64))
            web_png = _write("web-app/screen_01.png", "\x89PNG\r\n\x1a\n" + ("0" * 64))

            def _reply_remotion(_key, _role, rep):
                if _key.startswith(("stage_2_compete", "stage_2_synth")):
                    rep["files_touched"] = ["remotion-composer/src/Composition.tsx"]
                    rep["rendered_artifacts"] = [remotion_png]

            r_rem = self._run_workflow_harness(
                {
                    **self._sharpened_fast_fields(),
                    "task": "Prepare Remotion video pre-render keyframes",
                    "studios": "video_motion,3d_webgl",
                    "work_dir": tmp_ws,
                    "apply_to_workspace": True,
                    "git_safety": False,
                    "backup_safety": False,
                    "save_memory": False,
                    "use_trajectory": False,
                    "judges_count": 1,
                    "max_rounds": 1,
                    "runs_dir": tmp_runs,
                    "tracks": [
                        {
                            "name": "RemotionRender",
                            "strategy": "Render Remotion keyframes",
                            "owned_scope": "remotion-composer/src/Composition.tsx",
                            "deliverable_contract": "Ship keyframe preview.",
                        }
                    ],
                },
                stub_overrides={"judge_scores": [95], "on_reply": _reply_remotion},
            )
            self.assertEqual(r_rem["result"]["best_min_score"], 95)
            self.assertTrue(r_rem["result"]["blind_audit"]["approved"])
            self.assertNotIn("launch_proof_cap_80", r_rem["result"]["best_verdicts"][0]["caps_applied"])

            def _reply_web(_key, _role, rep):
                if _key.startswith(("stage_2_compete", "stage_2_synth")):
                    rep["files_touched"] = ["web-app/src/App.tsx"]
                    rep["rendered_artifacts"] = [web_png]

            r_web = self._run_workflow_harness(
                {
                    **self._sharpened_fast_fields(),
                    "task": "Update Vite web dashboard hero layout",
                    "studios": "apps_web_ui",
                    "work_dir": tmp_ws,
                    "apply_to_workspace": True,
                    "git_safety": False,
                    "backup_safety": False,
                    "save_memory": False,
                    "use_trajectory": False,
                    "judges_count": 1,
                    "max_rounds": 1,
                    "runs_dir": tmp_runs,
                    "tracks": [
                        {
                            "name": "WebHero",
                            "strategy": "Update App.tsx",
                            "owned_scope": "web-app/src/App.tsx",
                            "deliverable_contract": "Ship web hero update.",
                        }
                    ],
                },
                stub_overrides={"judge_scores": [95], "on_reply": _reply_web},
            )
            self.assertEqual(r_web["result"]["best_min_score"], 80)
            self.assertFalse(r_web["result"]["blind_audit"]["approved"])
            self.assertIn("launch_proof_cap_80", r_web["result"]["best_verdicts"][0]["caps_applied"])
        finally:
            shutil.rmtree(tmp_ws, ignore_errors=True)
            shutil.rmtree(tmp_runs, ignore_errors=True)

    def test_81_heavy_media_active_hard_timeout_extension_and_hint(self):
        wf_path = os.path.join(SCRIPTS_DIR, "foxswarm_workflow.py")
        wf_ast = ast.parse(self._get_wrapped_workflow_source(wf_path))
        poller_defs = [
            n for n in wf_ast.body[0].body
            if isinstance(n, (ast.ClassDef, ast.AsyncFunctionDef))
            and n.name in ("SharedTranscriptPoller", "await_with_stall_watchdog")
        ]
        poller_src = ast.unparse(ast.Module(body=poller_defs, type_ignores=[]))

        # 1. Signature defaults preserve existing grace contract + add +900s / 4500s / 120s heavy-media defaults
        logs_captured = []
        ns_hm = {
            "asyncio": asyncio,
            "time": time,
            "arena_core": arena_core,
            "active_studios": ["video_motion", "3d_webgl"],
            "agent_stall_timeout_override": None,
            "agent_hard_timeout_override": None,
            "agent_watchdog_poll_override": None,
            "log": logs_captured.append,
        }
        mod_hm = self._load_temp_module("_foxswarm_t80_hm_watchdog", poller_src, initial_globals=ns_hm)
        sig_aw = inspect.signature(mod_hm.await_with_stall_watchdog)
        self.assertEqual(sig_aw.parameters["hard_grace_extension_s"].default, 300.0)
        self.assertEqual(sig_aw.parameters["hard_grace_idle_s"].default, 60.0)
        self.assertEqual(sig_aw.parameters["heavy_media_hard_step_s"].default, 900.0)
        self.assertEqual(sig_aw.parameters["heavy_media_hard_ceiling_s"].default, 4500.0)
        self.assertEqual(sig_aw.parameters["heavy_media_active_idle_s"].default, 120.0)

        tmp_brain = tempfile.mkdtemp(prefix="foxswarm_t80_brain_")
        tmp_runs = tempfile.mkdtemp(prefix="foxswarm_t80_runs_")
        try:
            cid = "a8011111-2222-3333-4444-555566667777"
            sysgen = os.path.join(tmp_brain, cid, ".system_generated")
            logs_dir = os.path.join(sysgen, "logs")
            tasks_dir = os.path.join(sysgen, "tasks")
            os.makedirs(logs_dir, exist_ok=True)
            os.makedirs(tasks_dir, exist_ok=True)
            tr_p = os.path.join(logs_dir, "transcript.jsonl")
            with open(tr_p, "w", encoding="utf-8") as fh:
                fh.write(json.dumps({"type": "USER_INPUT", "content": "[ARENA_TAG run=run_t80 agent=a_blender]"}) + "\n")

            async def _exercise_heavy_media_watchdog():
                pol = mod_hm.SharedTranscriptPoller(run_id="run_t80", brain_dir=tmp_brain)
                mod_hm.transcript_poller = pol
                aw = mod_hm.await_with_stall_watchdog
                try:
                    # 2a. Active Blender render extends across 2 steps (0.18 -> 0.33 -> 0.48) and succeeds
                    logs_captured.clear()
                    task_log_ok = os.path.join(tasks_dir, "task-blender-ok.log")

                    async def _active_render_two_steps():
                        with open(task_log_ok, "w", encoding="utf-8") as fh:
                            for frame in range(15):
                                await asyncio.sleep(0.03)
                                fh.write(f"frame={frame} rendered\n")
                                fh.flush()
                        return "RENDER_4K_DONE"

                    res_ok = await aw(
                        _active_render_two_steps(),
                        "stage_2_compete",
                        "Focused · Blender 4K",
                        "a_blender",
                        is_focused=True,
                        stall_timeout_s=0.14,
                        initial_think_timeout_s=0.14,
                        hard_timeout_s=0.16,
                        hard_override_explicit=False,
                        heavy_media_hard_step_s=0.14,
                        heavy_media_hard_ceiling_s=0.60,
                        heavy_media_active_idle_s=120.0,
                        poll_interval_s=0.02,
                        poller=pol,
                    )
                    self.assertEqual(res_ok, "RENDER_4K_DONE")
                    hm_ext_logs = [m for m in logs_captured if "Heavy-media agent" in m and "extending hard limit" in m]
                    self.assertGreaterEqual(len(hm_ext_logs), 2, f"Expected >=2 step extensions, got: {logs_captured}")

                    # 2b. Absolute ceiling strictly stops runaway logger (no extra +300s grace leak past ceiling)
                    logs_captured.clear()
                    task_log_ceil = os.path.join(tasks_dir, "task-blender-ceil.log")

                    async def _runaway_render():
                        idx = 0
                        with open(task_log_ceil, "w", encoding="utf-8") as fh:
                            while True:
                                await asyncio.sleep(0.025)
                                idx += 1
                                fh.write(f"frame={idx}\n")
                                fh.flush()

                    with self.assertRaises(arena_core.AgentStallError) as ceil_ctx:
                        await aw(
                            _runaway_render(),
                            "stage_2_compete",
                            "Focused · Runaway Blender",
                            "a_blender",
                            is_focused=True,
                            stall_timeout_s=0.12,
                            initial_think_timeout_s=0.12,
                            hard_timeout_s=0.14,
                            hard_override_explicit=False,
                            heavy_media_hard_step_s=0.14,
                            heavy_media_hard_ceiling_s=0.28,
                            heavy_media_active_idle_s=120.0,
                            hard_grace_extension_s=5.0,
                            poll_interval_s=0.02,
                            poller=pol,
                        )
                    self.assertEqual(ceil_ctx.exception.kind, "hard_timeout")
                    self.assertLess(ceil_ctx.exception.elapsed_s, 1.0)
                    self.assertTrue(any("Heavy-media agent" in m for m in logs_captured))

                    # 2c. Explicit hard_override skips heavy-media extension cleanly
                    logs_captured.clear()
                    with self.assertRaises(arena_core.AgentStallError) as ov_ctx:
                        await aw(
                            _runaway_render(),
                            "stage_2_compete",
                            "Focused · Overridden Blender",
                            "a_blender",
                            is_focused=True,
                            stall_timeout_s=0.14,
                            initial_think_timeout_s=0.14,
                            hard_timeout_s=0.16,
                            hard_grace_extension_s=0.0,
                            heavy_media_hard_step_s=0.30,
                            heavy_media_hard_ceiling_s=1.0,
                            heavy_media_active_idle_s=120.0,
                            poll_interval_s=0.02,
                            poller=pol,
                        )
                    self.assertEqual(ov_ctx.exception.kind, "hard_timeout")
                    self.assertFalse(any("Heavy-media agent" in m for m in logs_captured))

                    # 2d. Idle >= heavy_media_active_idle_s does NOT extend
                    logs_captured.clear()
                    task_log_idle = os.path.join(tasks_dir, "task-blender-idle.log")

                    async def _quiet_after_start():
                        with open(task_log_idle, "w", encoding="utf-8") as fh:
                            await asyncio.sleep(0.03)
                            fh.write("initial frame=1\n")
                            fh.flush()
                        await asyncio.sleep(2.0)

                    with self.assertRaises(arena_core.AgentStallError) as idle_ctx:
                        await aw(
                            _quiet_after_start(),
                            "stage_2_compete",
                            "Focused · Idle Blender",
                            "a_blender",
                            is_focused=True,
                            stall_timeout_s=0.22,
                            initial_think_timeout_s=0.22,
                            hard_timeout_s=0.22,
                            hard_override_explicit=False,
                            heavy_media_hard_step_s=0.30,
                            heavy_media_hard_ceiling_s=1.0,
                            heavy_media_active_idle_s=0.07,
                            hard_grace_idle_s=0.05,
                            poll_interval_s=0.02,
                            poller=pol,
                        )
                    self.assertEqual(idle_ctx.exception.kind, "hard_timeout")
                    self.assertFalse(any("Heavy-media agent" in m for m in logs_captured))
                finally:
                    await pol.aclose()

            asyncio.run(_exercise_heavy_media_watchdog())

            # 3. Unbuffered-output render hint helper & workflow prompt injection
            hint_3d = arena_core.format_heavy_media_render_hint(["3d_webgl"])
            hint_vm = arena_core.format_heavy_media_render_hint(["video_motion"])
            self.assertIn("python -u", hint_3d)
            self.assertIn("flush=True", hint_3d)
            self.assertIn("tasks/*.log", hint_3d)
            self.assertEqual(hint_3d, hint_vm)
            self.assertFalse(arena_core.detect_long_dashes(hint_3d)["found"])
            self.assertEqual(arena_core.format_heavy_media_render_hint(["code_strategy"]), "")
            self.assertEqual(arena_core.format_heavy_media_render_hint(["apps_web_ui"]), "")

            seen_prompts_3d = []
            seen_prompts_code = []

            async def _cap_3d(a_obj):
                seen_prompts_3d.append((a_obj.role, a_obj.prompt))

            async def _cap_code(a_obj):
                seen_prompts_code.append((a_obj.role, a_obj.prompt))

            self._run_workflow_harness(
                {
                    **self._sharpened_fast_fields(),
                    "task": "Render 3D Blender scene frames",
                    "studios": "3d_webgl",
                    "apply_to_workspace": False,
                    "git_safety": False,
                    "save_memory": False,
                    "use_trajectory": False,
                    "judges_count": 1,
                    "max_rounds": 1,
                    "runs_dir": tmp_runs,
                    "tracks": [
                        {"name": "BlenderRender", "strategy": "Render frames", "owned_scope": "render.py", "deliverable_contract": "Ship render."}
                    ],
                },
                stub_overrides={"judge_scores": [96], "on_await": _cap_3d},
            )
            s2_3d_prompts = [p for r, p in seen_prompts_3d if "BlenderRender" in (r or "")]
            self.assertTrue(s2_3d_prompts and "python -u" in s2_3d_prompts[0] and "flush=True" in s2_3d_prompts[0])

            self._run_workflow_harness(
                {
                    **self._sharpened_fast_fields(),
                    "task": "Refactor Python utility module",
                    "studios": "code_strategy",
                    "apply_to_workspace": False,
                    "git_safety": False,
                    "save_memory": False,
                    "use_trajectory": False,
                    "judges_count": 1,
                    "max_rounds": 1,
                    "runs_dir": tmp_runs,
                    "tracks": [
                        {"name": "Refactor", "strategy": "Clean util.py", "owned_scope": "util.py", "deliverable_contract": "Ship util.py."}
                    ],
                },
                stub_overrides={"judge_scores": [96], "on_await": _cap_code},
            )
            s2_code_prompts = [p for r, p in seen_prompts_code if "Refactor" in (r or "")]
            self.assertTrue(s2_code_prompts and "python -u" not in s2_code_prompts[0])
        finally:
            shutil.rmtree(tmp_brain, ignore_errors=True)
            shutil.rmtree(tmp_runs, ignore_errors=True)

    def test_82_wave_429_short_circuit_and_paused_quota_run_finished(self):
        # 1. ResourceExhausted classified as long quota (0 transient retries), while bare HTTP 429 stays transient for isolated calls
        self.assertTrue(arena_core.is_transient_transport_error(RuntimeError("HTTP 429 Too Many Requests")))
        self.assertFalse(
            arena_core.is_transient_transport_error(
                RuntimeError("generating and executing: transport error (ResourceExhausted, HTTP 429): Resource has been exhausted")
            )
        )
        self.assertFalse(arena_core.is_transient_transport_error(RuntimeError("RESOURCE_EXHAUSTED (code 429)")))

        # 2. Wave quota state helpers: threshold trip + immediate wakeup of waiting sibling
        async def _verify_wave_helpers():
            ws = arena_core.create_wave_quota_state()
            self.assertFalse(arena_core.record_wave_rate_limit_hit(ws, threshold=2))
            self.assertFalse(ws["hit"])
            waiter_task = asyncio.create_task(arena_core.wait_backoff_or_wave_quota(30.0, ws))
            await asyncio.sleep(0.02)
            t0 = time.monotonic()
            self.assertTrue(arena_core.record_wave_rate_limit_hit(ws, RuntimeError("HTTP 429"), threshold=2))
            tripped = await asyncio.wait_for(waiter_task, timeout=1.0)
            self.assertTrue(tripped)
            self.assertLess(time.monotonic() - t0, 0.5)

        asyncio.run(_verify_wave_helpers())

        # 3. End-to-end 3-worker parallel wave hitting bare HTTP 429 Too Many Requests:
        #    MUST short-circuit via shared wave quota flag (<=3 calls, NEVER 9) and emit run_finished(status='paused_quota')
        tmp_runs = tempfile.mkdtemp(prefix="foxswarm_t81_quota_")
        try:
            three_tracks = [
                {"name": "WorkerA", "strategy": "Build A", "owned_scope": "a.py", "deliverable_contract": "Ship a.py."},
                {"name": "WorkerB", "strategy": "Build B", "owned_scope": "b.py", "deliverable_contract": "Ship b.py."},
                {"name": "WorkerC", "strategy": "Build C", "owned_scope": "c.py", "deliverable_contract": "Ship c.py."},
            ]
            bare_429_calls = {"n": 0}

            async def _all_bare_429(agent_obj):
                if any(tok in (agent_obj.role or "") for tok in ("WorkerA", "WorkerB", "WorkerC")):
                    bare_429_calls["n"] += 1
                    await asyncio.sleep(0.01)
                    raise RuntimeError("HTTP 429 Too Many Requests")

            t_start = time.monotonic()
            r_bare = self._run_workflow_harness(
                {
                    **self._sharpened_fast_fields(),
                    "task": "Build 3 parallel modules cleanly",
                    "studios": "code_strategy",
                    "apply_to_workspace": False,
                    "git_safety": False,
                    "save_memory": False,
                    "use_trajectory": False,
                    "judges_count": 1,
                    "max_rounds": 1,
                    "quota_auto_resume": False,
                    "quota_default_wait_seconds": 120,
                    "runs_dir": tmp_runs,
                    "tracks": three_tracks,
                },
                stub_overrides={"on_await": _all_bare_429},
            )
            elapsed_bare = time.monotonic() - t_start
            self.assertLessEqual(
                bare_429_calls["n"],
                3,
                f"Expected wave-wide 429 short-circuit (<=3 calls, not 9), got {bare_429_calls['n']}",
            )
            self.assertLess(elapsed_bare, 4.0, f"Expected immediate wakeup on wave quota trip, took {elapsed_bare:.2f}s")
            self.assertEqual(r_bare["result"]["status"], "paused_quota")
            self.assertEqual(r_bare["state"]["status"], "paused_quota")
            fin_bare = [e["data"] for e in r_bare["events"] if e.get("type") == "run_finished"]
            self.assertEqual(len(fin_bare), 1, f"Expected exactly 1 run_finished on paused_quota exit: {fin_bare}")
            self.assertEqual(fin_bare[0]["status"], "paused_quota")
            self.assertIs(fin_bare[0]["approved"], False)
            self.assertEqual(fin_bare[0]["paused_stage"], "stage_2_compete")
            self.assertEqual(fin_bare[0]["pending_tracks_count"], 3)

            # 4. End-to-end 3-worker wave hitting ResourceExhausted (HTTP 429): 0 retries burned + clean run_finished
            re_429_calls = {"n": 0}

            async def _all_resource_exhausted(agent_obj):
                if any(tok in (agent_obj.role or "") for tok in ("WorkerA", "WorkerB", "WorkerC")):
                    re_429_calls["n"] += 1
                    raise RuntimeError("generating and executing: transport error (ResourceExhausted, HTTP 429)")

            r_re = self._run_workflow_harness(
                {
                    **self._sharpened_fast_fields(),
                    "task": "Build 3 parallel modules cleanly",
                    "studios": "code_strategy",
                    "apply_to_workspace": False,
                    "git_safety": False,
                    "save_memory": False,
                    "use_trajectory": False,
                    "judges_count": 1,
                    "max_rounds": 1,
                    "quota_auto_resume": False,
                    "quota_default_wait_seconds": 120,
                    "runs_dir": tmp_runs,
                    "tracks": three_tracks,
                },
                stub_overrides={"on_await": _all_resource_exhausted},
            )
            self.assertLessEqual(re_429_calls["n"], 3)
            self.assertEqual(r_re["result"]["status"], "paused_quota")
            fin_re = [e["data"] for e in r_re["events"] if e.get("type") == "run_finished"]
            self.assertEqual(len(fin_re), 1)
            self.assertEqual(fin_re[0]["status"], "paused_quota")

            # 5. Isolated single-worker bare HTTP 429 blip recovers cleanly on its 1 bounded retry (no false pause)
            wf_path = os.path.join(SCRIPTS_DIR, "foxswarm_workflow.py")
            wf_ast = ast.parse(self._get_wrapped_workflow_source(wf_path))
            sra_defs = [
                n for n in wf_ast.body[0].body
                if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))
                and n.name in ("_parse_partial_score", "_extract_judge_partial", "_estimate_payload_bytes", "safe_run_agent")
            ]
            sra_src = ast.unparse(ast.Module(body=sra_defs, type_ignores=[]))

            async def _verify_single_blip_recovery():
                attempts = {"n": 0}

                class _FakeA:
                    conversation_id = "conv-blip"

                async def _fake_aw(_a, *_args, **_kw):
                    attempts["n"] += 1
                    if attempts["n"] == 1:
                        raise RuntimeError("HTTP 429 Too Many Requests")
                    return {"summary": "recovered_after_single_blip"}

                orig_wait = arena_core.wait_backoff_or_wave_quota

                async def _instant_wait(_backoff, ws=None):
                    return bool(ws.get("hit")) if isinstance(ws, dict) else False

                arena_core.wait_backoff_or_wave_quota = _instant_wait
                try:
                    seq = {"k": 0}
                    ns = {
                        "asyncio": asyncio,
                        "time": time,
                        "arena_core": arena_core,
                        "active_studios": ["code_strategy"],
                        "agent_stall_timeout_override": None,
                        "agent_hard_timeout_override": None,
                        "agent_watchdog_poll_override": None,
                        "recover_on_stall": True,
                        "model_tier": "inherit",
                        "run_id": "run_t81_blip",
                        "next_agent_key": lambda p: f"{p}_{seq.__setitem__('k', seq['k'] + 1) or seq['k']}",
                        "emit_live": lambda *_a, **_kw: None,
                        "log": lambda *_a, **_kw: None,
                        "telemetry": arena_core.TelemetryTracker(),
                        "agent": lambda *_a, **_kw: _FakeA(),
                        "await_with_stall_watchdog": _fake_aw,
                        "_tokens_used_fn": None,
                        "_is_quota_exc": lambda _e: False,
                        "_build_quota_error_from_exc": lambda exc, stg, rl, attempt=0: (
                            arena_core.QuotaExhaustedError(str(exc), stage_id=stg, role=rl, retry_after_s=60),
                            {"delay_s": 60, "resume_at_iso": "2026-12-27T20:00:00Z", "source": "default"},
                            str(exc),
                        ),
                        "quota_wait_cycles_session": 0,
                    }
                    mod_sra = self._load_temp_module("_foxswarm_t81_sra_blip", sra_src, initial_globals=ns)
                    ws_single = arena_core.create_wave_quota_state()
                    res_ok = await mod_sra.safe_run_agent(
                        "stage_2_compete", "Work", {}, "SoloWorker", wave_quota_state=ws_single
                    )
                    self.assertTrue(res_ok["ok"])
                    self.assertEqual(attempts["n"], 2)
                    self.assertFalse(ws_single["hit"])
                finally:
                    arena_core.wait_backoff_or_wave_quota = orig_wait

            asyncio.run(_verify_single_blip_recovery())

            # 6. Non-user external interruption during inline paused_quota wait still emits run_finished(status='paused_quota')
            fq_mod = self._load_sibling_module("foxswarm_quota")
            orig_wait_async = fq_mod.wait_for_quota_reset_async

            async def _interrupt_during_wait(*_a, **_kw):
                raise asyncio.CancelledError("host wall timeout")

            async def _always_quota(agent_obj):
                if "SoloTrack" in (agent_obj.role or ""):
                    raise RuntimeError("HTTP 429 RESOURCE_EXHAUSTED: quota exceeded")

            fq_mod.wait_for_quota_reset_async = _interrupt_during_wait
            try:
                with self.assertRaises(asyncio.CancelledError):
                    self._run_workflow_harness(
                        {
                            **self._sharpened_fast_fields(),
                            "task": "Verify paused_quota run_finished on external interruption",
                            "studios": "code_strategy",
                            "apply_to_workspace": False,
                            "git_safety": False,
                            "save_memory": False,
                            "use_trajectory": False,
                            "judges_count": 1,
                            "max_rounds": 1,
                            "quota_auto_resume": True,
                            "quota_max_wait_cycles": 3,
                            "quota_max_wait_minutes": 10,
                            "quota_default_wait_seconds": 30,
                            "runs_dir": tmp_runs,
                            "tracks": [
                                {"name": "SoloTrack", "strategy": "Run task", "owned_scope": "s.py", "deliverable_contract": "Ship s.py."}
                            ],
                        },
                        stub_overrides={"on_await": _always_quota},
                    )
                latest_p = os.path.join(tmp_runs, "latest_run.json")
                with open(latest_p, encoding="utf-8") as fh:
                    latest_data = json.load(fh)
                self.assertEqual(latest_data["status"], "paused_quota")
                ev_p = os.path.join(tmp_runs, latest_data["run_id"], "live_events.jsonl")
                with open(ev_p, encoding="utf-8") as fh:
                    ev_list = [json.loads(ln) for ln in fh if ln.strip()]
                fin_intr = [e["data"] for e in ev_list if e.get("type") == "run_finished"]
                self.assertEqual(len(fin_intr), 1, f"Expected run_finished on interrupted paused_quota run: {ev_list}")
                self.assertEqual(fin_intr[0]["status"], "paused_quota")
                self.assertIs(fin_intr[0]["approved"], False)
            finally:
                fq_mod.wait_for_quota_reset_async = orig_wait_async
        finally:
            shutil.rmtree(tmp_runs, ignore_errors=True)

    def test_83_games_heavy_media_timeouts_watchdog_and_launch_proof_preservation(self):
        # 1. HEAVY_MEDIA_STUDIOS includes games alongside video_motion and 3d_webgl, leaving non-heavy studios untouched
        for heavy_s in (["games"], ["games", "apps_web_ui"], ["video_motion"], ["3d_webgl"]):
            self.assertTrue(arena_core.is_heavy_media_studios(heavy_s), heavy_s)
        for std_s in (["code_strategy"], ["apps_web_ui"], ["mobile_native"], ["ai_visuals_brand"], ["documents_research"], ["general"], []):
            self.assertFalse(arena_core.is_heavy_media_studios(std_s), std_s)
        # Games remain runnable apps requiring launch_proof (NOT pure media/3D exempt)
        self.assertFalse(arena_core.is_pure_media_or_3d_run(["games"]))

        # 2. resolve_agent_timeouts gives games full heavy-media ceilings across compete, focused, synth, improve, judge, pre_jury
        expected_games = [
            ("stage_2_compete", False, (600.0, 720.0, 2400.0)),
            ("stage_2_compete", True, (660.0, 780.0, 2700.0)),
            ("stage_2_synth", False, (660.0, 780.0, 2700.0)),
            ("stage_3_r1_improve", False, (600.0, 720.0, 2400.0)),
            ("stage_3_r1_judge", False, (330.0, 420.0, 900.0)),
            ("stage_3_pre_jury_fix", False, (300.0, 360.0, 900.0)),
        ]
        for phase, focused, exp_tuple in expected_games:
            got = arena_core.resolve_agent_timeouts(phase, ["games"], is_focused=focused)
            self.assertEqual(
                (got["stall_timeout_s"], got["initial_think_timeout_s"], got["hard_timeout_s"]),
                exp_tuple,
                f"games timeout mismatch on {phase} (focused={focused}): {got}",
            )
        # Non-heavy studios and explicit test overrides stay untouched
        for std_studio in (["code_strategy"], ["apps_web_ui"], ["mobile_native"]):
            got_std = arena_core.resolve_agent_timeouts("stage_3_r1_improve", std_studio)
            self.assertEqual(
                (got_std["stall_timeout_s"], got_std["initial_think_timeout_s"], got_std["hard_timeout_s"]),
                (270.0, 360.0, 1200.0),
                std_studio,
            )
        got_ov = arena_core.resolve_agent_timeouts("stage_2_compete", ["games"], stall_override=0.5, hard_override=2.0)
        self.assertEqual((got_ov["stall_timeout_s"], got_ov["initial_think_timeout_s"], got_ov["hard_timeout_s"]), (0.5, 0.5, 2.0))

        # 3. format_heavy_media_render_hint includes games and excludes non-heavy studios (zero long dashes)
        hint_games = arena_core.format_heavy_media_render_hint(["games"])
        self.assertIn("python -u", hint_games)
        self.assertIn("flush=True", hint_games)
        self.assertIn("tasks/*.log", hint_games)
        self.assertEqual(hint_games, arena_core.format_heavy_media_render_hint(["3d_webgl"]))
        self.assertEqual(hint_games, arena_core.format_heavy_media_render_hint(["video_motion"]))
        self.assertFalse(arena_core.detect_long_dashes(hint_games)["found"])
        for std_studio in (["code_strategy"], ["apps_web_ui"], ["mobile_native"]):
            self.assertEqual(arena_core.format_heavy_media_render_hint(std_studio), "", std_studio)

        # 4. safe_run_agent stall recovery keeps 1.0x for unoverridden games and shrinks 0.75x for overridden or non-heavy
        wf_path = os.path.join(SCRIPTS_DIR, "foxswarm_workflow.py")
        wf_ast = ast.parse(self._get_wrapped_workflow_source(wf_path))
        sra_defs = [
            n for n in wf_ast.body[0].body
            if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))
            and n.name in ("_parse_partial_score", "_extract_judge_partial", "_estimate_payload_bytes", "safe_run_agent")
        ]
        sra_src = ast.unparse(ast.Module(body=sra_defs, type_ignores=[]))

        async def _run_games_recovery(studios_val, stall_ov=None, hard_ov=None):
            rec = []
            seq = {"k": 0}

            class _FakeA:
                conversation_id = "conv-games-t83"

                def __init__(self, prompt):
                    self.prompt = prompt

            async def _fake_aw(_a, _p, _r, _t, **kw):
                rec.append((kw["stall_timeout_s"], kw["initial_think_timeout_s"], kw["hard_timeout_s"]))
                if len(rec) == 1:
                    raise arena_core.AgentStallError("stalled", kind="stall", elapsed_s=kw["stall_timeout_s"], idle_s=kw["stall_timeout_s"])
                return {"summary": "ok"}

            ns = {
                "asyncio": asyncio,
                "time": time,
                "arena_core": arena_core,
                "active_studios": list(studios_val),
                "agent_stall_timeout_override": stall_ov,
                "agent_hard_timeout_override": hard_ov,
                "agent_watchdog_poll_override": None,
                "recover_on_stall": True,
                "model_tier": "inherit",
                "run_id": "run_t83_rec",
                "next_agent_key": lambda p: f"{p}_{seq.__setitem__('k', seq['k'] + 1) or seq['k']}",
                "emit_live": lambda *_a, **_kw: None,
                "log": lambda *_a, **_kw: None,
                "telemetry": arena_core.TelemetryTracker(),
                "agent": lambda prompt, **_kw: _FakeA(prompt),
                "await_with_stall_watchdog": _fake_aw,
                "_tokens_used_fn": None,
                "_is_quota_exc": lambda _e: False,
                "_build_quota_error_from_exc": lambda *_a, **_kw: (None, {"delay_s": 0, "resume_at_iso": "", "source": ""}, ""),
                "quota_wait_cycles_session": 0,
            }
            mod_sra = self._load_temp_module(f"_foxswarm_t83_sra_{studios_val[0]}_{stall_ov}", sra_src, initial_globals=ns)
            out = await mod_sra.safe_run_agent("stage_3_r1_improve", "Build Godot 3D scene.", {}, "R2 · Improver")
            return out, rec

        async def _check_recovery():
            out_g, rec_g = await _run_games_recovery(["games"])
            self.assertTrue(out_g["ok"] and out_g["recovered_from_stall"])
            self.assertEqual(rec_g, [(600.0, 720.0, 2400.0), (600.0, 720.0, 2400.0)])
            out_gov, rec_gov = await _run_games_recovery(["games"], stall_ov=0.4, hard_ov=1.0)
            self.assertTrue(out_gov["ok"] and out_gov["recovered_from_stall"])
            self.assertEqual(rec_gov, [(0.4, 0.4, 1.0), (0.3, 0.3, 0.75)])
            out_mob, rec_mob = await _run_games_recovery(["mobile_native"])
            self.assertTrue(out_mob["ok"] and out_mob["recovered_from_stall"])
            self.assertEqual(rec_mob, [(270.0, 360.0, 1200.0), (202.5, 202.5, 900.0)])

        asyncio.run(_check_recovery())

        # 5. await_with_stall_watchdog extends active games worker across steps up to ceiling, skips explicit hard_override
        poller_defs = [
            n for n in wf_ast.body[0].body
            if isinstance(n, (ast.ClassDef, ast.AsyncFunctionDef))
            and n.name in ("SharedTranscriptPoller", "await_with_stall_watchdog")
        ]
        poller_src = ast.unparse(ast.Module(body=poller_defs, type_ignores=[]))
        tmp_brain = tempfile.mkdtemp(prefix="foxswarm_t83_brain_")
        tmp_ws = tempfile.mkdtemp(prefix="foxswarm_t83_ws_")
        tmp_runs = tempfile.mkdtemp(prefix="foxswarm_t83_runs_")
        try:
            logs_games = []
            ns_g = {
                "asyncio": asyncio,
                "time": time,
                "arena_core": arena_core,
                "active_studios": ["games"],
                "agent_stall_timeout_override": None,
                "agent_hard_timeout_override": None,
                "agent_watchdog_poll_override": None,
                "log": logs_games.append,
            }
            mod_g = self._load_temp_module("_foxswarm_t83_games_wd", poller_src, initial_globals=ns_g)
            cid = "a8311111-2222-3333-4444-555566667777"
            logs_dir = os.path.join(tmp_brain, cid, ".system_generated", "logs")
            tasks_dir = os.path.join(tmp_brain, cid, ".system_generated", "tasks")
            os.makedirs(logs_dir, exist_ok=True)
            os.makedirs(tasks_dir, exist_ok=True)
            with open(os.path.join(logs_dir, "transcript.jsonl"), "w", encoding="utf-8") as fh:
                fh.write(json.dumps({"type": "USER_INPUT", "content": "[ARENA_TAG run=run_t83 agent=a_godot]"}) + "\n")

            async def _check_games_watchdog():
                pol = mod_g.SharedTranscriptPoller(run_id="run_t83", brain_dir=tmp_brain)
                mod_g.transcript_poller = pol
                aw = mod_g.await_with_stall_watchdog
                try:
                    task_log = os.path.join(tasks_dir, "task-godot-bake.log")

                    async def _active_godot_build():
                        with open(task_log, "w", encoding="utf-8") as fh:
                            for step in range(14):
                                await asyncio.sleep(0.03)
                                fh.write(f"godot bake step={step}\n")
                                fh.flush()
                        return "GODOT_BUILD_OK"

                    res = await aw(
                        _active_godot_build(),
                        "stage_2_compete",
                        "Focused · Godot 3D",
                        "a_godot",
                        is_focused=True,
                        stall_timeout_s=0.14,
                        initial_think_timeout_s=0.14,
                        hard_timeout_s=0.16,
                        hard_override_explicit=False,
                        heavy_media_hard_step_s=0.14,
                        heavy_media_hard_ceiling_s=0.60,
                        heavy_media_active_idle_s=120.0,
                        poll_interval_s=0.02,
                        poller=pol,
                    )
                    self.assertEqual(res, "GODOT_BUILD_OK")
                    self.assertGreaterEqual(
                        sum(1 for m in logs_games if "Heavy-media agent" in m and "extending hard limit" in m),
                        2,
                        logs_games,
                    )

                    # Explicit hard_override skips heavy-media extension on games too
                    logs_games.clear()

                    async def _runaway_godot():
                        i = 0
                        with open(task_log, "w", encoding="utf-8") as fh:
                            while True:
                                await asyncio.sleep(0.025)
                                i += 1
                                fh.write(f"tick={i}\n")
                                fh.flush()

                    with self.assertRaises(arena_core.AgentStallError) as ov_ctx:
                        await aw(
                            _runaway_godot(),
                            "stage_2_compete",
                            "Focused · Godot Override",
                            "a_godot",
                            is_focused=True,
                            stall_timeout_s=0.14,
                            initial_think_timeout_s=0.14,
                            hard_timeout_s=0.16,
                            hard_grace_extension_s=0.0,
                            heavy_media_hard_step_s=0.30,
                            heavy_media_hard_ceiling_s=1.0,
                            heavy_media_active_idle_s=120.0,
                            poll_interval_s=0.02,
                            poller=pol,
                        )
                    self.assertEqual(ov_ctx.exception.kind, "hard_timeout")
                    self.assertFalse(any("Heavy-media agent" in m for m in logs_games))
                finally:
                    await pol.aclose()

            asyncio.run(_check_games_watchdog())

            # 6. End-to-end Godot workflow: prompt injects render hint + run-dir screenshot rule;
            #    cleaned project screenshot recovers via surviving run_dir rendered_artifact, while missing screenshot still caps at 80
            with open(os.path.join(tmp_ws, "project.godot"), "w", encoding="utf-8") as fh:
                fh.write("[application]\n")
            with open(os.path.join(tmp_ws, "main.gd"), "w", encoding="utf-8") as fh:
                fh.write("extends Node3D\n")

            seen_godot_prompts = []

            async def _cap_godot(a_obj):
                seen_godot_prompts.append((a_obj.role, a_obj.prompt))

            def _reply_godot_surviving(_key, _role, rep):
                if _key.startswith(("stage_2_compete", "stage_2_synth")):
                    latest_p = os.path.join(tmp_runs, "latest_run.json")
                    with open(latest_p, encoding="utf-8") as fh:
                        cur_rid = json.load(fh)["run_id"]
                    cur_rdir = os.path.join(tmp_runs, cur_rid)
                    surviving_png = os.path.join(cur_rdir, "godot_launch.png")
                    with open(surviving_png, "wb") as fh:
                        fh.write(b"\x89PNG\r\n\x1a\n" + b"0" * 64)
                    # Launch proof points to a project path deleted by pre-finish cleanup; surviving copy is in run_dir
                    with open(os.path.join(cur_rdir, "launch_proof.json"), "w", encoding="utf-8") as fh:
                        json.dump(
                            {
                                "kind": "godot",
                                "command": "godot_console --headless --quit",
                                "exit_code": 0,
                                "opened": True,
                                "screenshot": "qa/godot_launch.png",
                                "errors": [],
                                "limits": "",
                            },
                            fh,
                        )
                    rep["files_touched"] = ["main.gd"]
                    rep["rendered_artifacts"] = [surviving_png]

            r_ok = self._run_workflow_harness(
                {
                    **self._sharpened_fast_fields(),
                    "task": "Build Godot 3D platformer scene and verify launch",
                    "studios": "games",
                    "work_dir": tmp_ws,
                    "apply_to_workspace": True,
                    "git_safety": False,
                    "backup_safety": False,
                    "save_memory": False,
                    "use_trajectory": False,
                    "judges_count": 1,
                    "max_rounds": 1,
                    "runs_dir": tmp_runs,
                    "tracks": [
                        {
                            "name": "GodotWorld",
                            "strategy": "Update main.gd and capture launch frame",
                            "owned_scope": "main.gd",
                            "deliverable_contract": "Ship Godot 3D scene.",
                        }
                    ],
                },
                stub_overrides={"judge_scores": [95], "on_await": _cap_godot, "on_reply": _reply_godot_surviving},
            )
            s2_prompts = [p for r, p in seen_godot_prompts if "GodotWorld" in (r or "")]
            self.assertTrue(s2_prompts)
            self.assertIn("python -u", s2_prompts[0])
            self.assertIn("flush=True", s2_prompts[0])
            self.assertIn("launch_proof.png", s2_prompts[0])
            self.assertIn("outside the Git project tree", s2_prompts[0])
            self.assertEqual(r_ok["result"]["best_min_score"], 95)
            self.assertTrue(r_ok["result"]["blind_audit"]["approved"])
            self.assertNotIn("launch_proof_cap_80", r_ok["result"]["best_verdicts"][0]["caps_applied"])
            self.assertTrue(
                os.path.isfile(os.path.join(tmp_runs, r_ok["result"]["run_id"], "launch_proof_screenshot.png"))
            )

            # Strict negative case: no real screenshot ever produced -> still capped at 80/100
            def _reply_godot_missing_shot(_key, _role, rep):
                if _key.startswith(("stage_2_compete", "stage_2_synth")):
                    latest_p = os.path.join(tmp_runs, "latest_run.json")
                    with open(latest_p, encoding="utf-8") as fh:
                        cur_rid = json.load(fh)["run_id"]
                    cur_rdir = os.path.join(tmp_runs, cur_rid)
                    with open(os.path.join(cur_rdir, "launch_proof.json"), "w", encoding="utf-8") as fh:
                        json.dump(
                            {
                                "kind": "godot",
                                "command": "godot_console --headless --quit",
                                "exit_code": 0,
                                "opened": True,
                                "screenshot": "qa/never_created.png",
                                "errors": [],
                                "limits": "",
                            },
                            fh,
                        )
                    rep["files_touched"] = ["main.gd"]
                    rep["rendered_artifacts"] = []

            r_fail = self._run_workflow_harness(
                {
                    **self._sharpened_fast_fields(),
                    "task": "Build Godot 3D platformer scene without screenshot",
                    "studios": "games",
                    "work_dir": tmp_ws,
                    "apply_to_workspace": True,
                    "git_safety": False,
                    "backup_safety": False,
                    "save_memory": False,
                    "use_trajectory": False,
                    "judges_count": 1,
                    "max_rounds": 1,
                    "runs_dir": tmp_runs,
                    "tracks": [
                        {
                            "name": "GodotMissingShot",
                            "strategy": "Update main.gd without capturing screenshot",
                            "owned_scope": "main.gd",
                            "deliverable_contract": "Ship Godot 3D scene.",
                        }
                    ],
                },
                stub_overrides={"judge_scores": [95], "on_reply": _reply_godot_missing_shot},
            )
            self.assertEqual(r_fail["result"]["best_min_score"], 80)
            self.assertFalse(r_fail["result"]["blind_audit"]["approved"])
            self.assertIn("launch_proof_cap_80", r_fail["result"]["best_verdicts"][0]["caps_applied"])
        finally:
            shutil.rmtree(tmp_brain, ignore_errors=True)
            shutil.rmtree(tmp_ws, ignore_errors=True)
            shutil.rmtree(tmp_runs, ignore_errors=True)


if __name__ == "__main__":
    unittest.main(verbosity=2)
