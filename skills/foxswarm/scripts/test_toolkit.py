import json
import os
import sys
import tempfile
import time
import unittest

SCRIPTS_DIR = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, SCRIPTS_DIR)

import foxswarm_core as core  # noqa: E402
import foxswarm_toolkit as tk  # noqa: E402

SKILLS = {
    "impeccable": "Polish a web interface: layout, spacing, typography, website, landing page",
    "taste-copywriting": "Write copy for a landing page or website",
    "elevenlabs": "Voice over, music and sound effects",
    "ffmpeg-skill": "Cut, convert and check audio and video files",
    "animate-expo": "Animate an Expo React Native mobile app",
    "react-native-tv-best-practices": "Review React Native TV apps: focus, remote, crash",
    "docx": "Create and edit Word documents",
    "plain-writing": "Write clear text",
    "systematic-debugging": "Find the root cause of a bug before fixing it",
    "test-driven-development": "Write a failing test first",
    "gemini-live-api-dev": "Build with the Gemini Live API, audio, video, auth and rate limits",
    "foxswarm": "Swarm orchestrator",
}


def _install(root, skills=SKILLS):
    found = {}
    for name, desc in skills.items():
        folder = os.path.join(root, name)
        os.makedirs(folder)
        path = os.path.join(folder, "SKILL.md")
        with open(path, "w", encoding="utf-8") as f:
            f.write(f"---\nname: {name}\ndescription: {desc}\n---\n# {name}\n")
        found[name] = {"name": name, "folder": name, "description": desc, "path": path}
    return found


def _names(kit, key="assigned"):
    return [d["name"] for d in kit[key]]


class TestToolkitMatching(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = self._tmp.name
        self.index = tk.build_skill_index(_install(self.root), self.root)

    def tearDown(self):
        self._tmp.cleanup()

    def test_each_track_gets_its_own_skills(self):
        angles = [
            {"name": "Hero", "strategy": "Mise en page du site web", "owned_scope": "index.html"},
            {"name": "Son", "strategy": "Bruitages et musique", "owned_scope": "audio/"},
        ]
        hero, sound = tk.assign_toolkits(angles, self.index, None, "Un site pour un restaurant")
        self.assertIn("impeccable", _names(hero))
        self.assertNotIn("elevenlabs", _names(hero))
        self.assertEqual(_names(sound)[0], "elevenlabs")
        self.assertNotIn("impeccable", _names(sound))
        self.assertNotIn("foxswarm", _names(hero) + _names(sound) + _names(hero, "extra"))

    def test_requested_skills_are_never_capped(self):
        wanted = [n for n in SKILLS if n != "foxswarm"]
        kit = tk.match_skills(self.index, {"name": "All", "strategy": "x", "skills": wanted + ["not-installed"]})
        self.assertEqual(_names(kit)[: len(wanted)], wanted)
        self.assertEqual(kit["unknown"], ["not-installed"])
        text = tk.format_toolkit_block(kit, self.root, "toolkit.md")
        for name in wanted:
            self.assertIn(name, text)
        self.assertIn("No ceiling", text)

    def test_stack_skills_need_their_stack(self):
        track = {"name": "Motion", "strategy": "Animate the buttons"}
        self.assertNotIn("animate-expo", _names(tk.match_skills(self.index, track, "Website")))
        self.assertIn("animate-expo", _names(tk.match_skills(self.index, track, "", "expo react native mobile")))
        crash = tk.match_skills(self.index, {"name": "Crash", "strategy": "Root cause of the crash in Expo Go"}, "", "expo react native mobile")
        self.assertEqual(_names(crash)[0], "systematic-debugging")
        self.assertNotIn("react-native-tv-best-practices", _names(crash))
        api = tk.match_skills(self.index, {"name": "API", "strategy": "REST API with auth and rate limits"})
        self.assertNotIn("gemini-live-api-dev", _names(api))

    def test_studio_craft_completes_a_thin_match(self):
        blend = {"mandatory_local_skills": ["test-driven-development", "systematic-debugging"]}
        kit = tk.match_skills(self.index, {"name": "Refactor", "strategy": "Split the module"}, studio_blend=blend)
        self.assertEqual(set(_names(kit)), {"test-driven-development", "systematic-debugging"})

    def test_empty_machine_adds_nothing(self):
        empty = tk.build_skill_index({}, self.root)
        self.assertEqual(tk.format_toolkit_block(tk.match_skills(empty, {"name": "A"})), "")

    def test_tools_match_by_server_and_tool_names(self):
        mcps = {
            "sound-server": {"tool_map": {"make_music": "make_music", "list_voices": "list_voices"}, "about": "Generate music"},
            "browser": {"tool_map": {"open_page": "browser__open_page"}},
        }
        index = tk.build_tool_index(mcps)
        tools = tk.match_tools(index, {"name": "Son", "strategy": "Musique", "tools": ["browser"]})
        self.assertEqual([t["server"] for t in tools], ["browser", "sound-server"])
        self.assertEqual(tools[1]["tools"], ["make_music", "list_voices"][: len(tools[1]["tools"])])

    def test_tracks_keep_skills_and_tools(self):
        tracks = core.normalize_preplanned_tracks([{"name": "A", "strategy": "B", "skills": ["x", "y"], "tools": "z"}])
        self.assertEqual(tracks[0]["skills"], ["x", "y"])
        self.assertEqual(tracks[0]["tools"], ["z"])
        plain = core.normalize_preplanned_tracks([{"name": "A", "strategy": "B"}])
        self.assertNotIn("skills", plain[0])


class TestLaunchProof(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = self._tmp.name
        self.proof = os.path.join(self.root, "launch_proof.json")

    def tearDown(self):
        self._tmp.cleanup()

    def _write(self, rel, text="x"):
        path = os.path.join(self.root, *rel.split("/"))
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as f:
            f.write(text)
        return path

    def _prove(self, **fields):
        data = {"kind": "web", "command": "open index.html", "exit_code": 0, "opened": True, "errors": [], "limits": ""}
        data.update(fields)
        self._write("launch_proof.json", json.dumps(data))

    def test_target_kinds_and_exemptions(self):
        self._write("app/package.json", json.dumps({"dependencies": {"expo": "1"}}))
        self._write("app/src/Home.tsx")
        self._write("site/index.html")
        self._write("game/project.godot")
        self._write("ext/manifest.json", json.dumps({"manifest_version": 3}))
        kind = lambda *files: (tk.find_runnable_target(self.root, list(files)) or {}).get("kind")  # noqa: E731
        self.assertEqual(kind("app/src/Home.tsx"), "expo")
        self.assertEqual(kind("site/index.html"), "web")
        self.assertEqual(kind("game/scenes/main.tscn"), "godot")
        self.assertEqual(kind("ext/background.js"), "extension")
        self.assertIsNone(kind("app/README.md", "app/tests/home.test.ts", "tools/build.py"))
        self.assertIsNone(tk.find_runnable_target(self.root, []))

    def test_missing_failed_stale_and_valid_proof(self):
        page = self._write("index.html")
        target = tk.find_runnable_target(self.root, ["index.html"])
        self.assertFalse(tk.check_launch_proof(self.proof, target)["ok"])
        self._prove()
        self.assertTrue(tk.check_launch_proof(self.proof, target)["ok"])
        for bad in ({"exit_code": 1}, {"errors": ["Unable to resolve module"]}, {"opened": False}, {"command": ""}, {"screenshot": "none.png"}):
            self._prove(**bad)
            self.assertFalse(tk.check_launch_proof(self.proof, target)["ok"], bad)
        self._prove()
        later = time.time() + 60
        os.utime(page, (later, later))
        self.assertIn("code changed", tk.check_launch_proof(self.proof, target)["reason"])
        self.assertTrue(tk.check_launch_proof(self.proof, None)["ok"])

    def test_expo_must_be_seen_opening(self):
        self._write("package.json", json.dumps({"dependencies": {"expo": "1"}}))
        self._write("App.tsx")
        target = tk.find_runnable_target(self.root, ["App.tsx"])
        self._prove(kind="expo", command="npx expo export", opened=False, limits="Not opened on a real phone.")
        result = tk.check_launch_proof(self.proof, target)
        self.assertFalse(result["ok"])
        self.assertIn("tested on a phone", tk.format_launch_line(result))
        self._prove(kind="expo", command="npx expo start --web", opened=True)
        result = tk.check_launch_proof(self.proof, target)
        self.assertTrue(result["ok"])
        self.assertIn("real phone", tk.format_launch_line(result))

    def test_each_changed_app_needs_its_own_proof(self):
        self._write("site/index.html")
        self._write("mobile/package.json", json.dumps({"dependencies": {"expo": "1"}}))
        self._write("mobile/App.tsx")
        targets = tk.find_runnable_targets(self.root, ["site/index.html", "mobile/App.tsx"])
        self.assertEqual([t["kind"] for t in targets], ["web", "expo"])
        one = {"command": "run", "exit_code": 0, "opened": True, "errors": []}
        self._prove()
        self.assertFalse(tk.check_launch_proofs(self.proof, targets)["ok"])
        self._write("launch_proof.json", json.dumps({"proofs": [{**one, "root": "site"}]}))
        self.assertIn("mobile", tk.check_launch_proofs(self.proof, targets)["reason"])
        self._write("launch_proof.json", json.dumps({"proofs": [{**one, "root": "site"}, {**one, "root": "mobile"}]}))
        result = tk.check_launch_proofs(self.proof, targets)
        self.assertTrue(result["ok"], result)
        self.assertEqual(tk.format_launch_line(result).count("seen running"), 2)

    def test_exemptions_and_folders(self):
        client = os.path.join(self.root, "docs", "client")
        self._write("docs/client/package.json", json.dumps({"dependencies": {"next": "1"}, "scripts": {"dev": "next dev"}}))
        page = self._write("docs/client/src/App.tsx")
        self._write("docs/client/server/migrate.mjs")
        self._write("docs/client/tests/a.ts")
        self.assertTrue(tk.find_runnable_target(client, [page]))
        self.assertIsNone(tk.find_runnable_target(client, ["server/migrate.mjs"]))
        self.assertIsNone(tk.find_runnable_target(client, ["tests/"]))
        target = tk.find_runnable_target(client, ["src/"])
        self._prove()
        self.assertTrue(tk.check_launch_proof(self.proof, target)["ok"])
        later = os.path.getmtime(self.proof) + 1
        os.utime(page, (later, later))
        self.assertIn("code changed", tk.check_launch_proof(self.proof, target)["reason"])
        self._write("docs/client/package.json", json.dumps({"dependencies": {"next": "1"}, "scripts": {"dev": "node server/index.js"}}))
        self.assertTrue(tk.find_runnable_target(client, ["server/index.js"]))

    def test_applied_skills_survive_resume(self):
        self.assertEqual(core.read_track_output_candidate("", meta={"name": "A", "skills_applied": ["docx"]})["skills_applied"], ["docx"])

    def test_cap_80_blocks_approval(self):
        verdict = {"judge": "J", "score": 97, "concrete_proof_verified": True, "world_benchmark_passed": True, "blocking_issues": []}
        missing = {"required": True, "ok": False, "reason": "nobody proved that this web app starts"}
        capped = core.enforce_dual_caps([dict(verdict)], launch_proof=missing)[0]
        self.assertEqual(capped["score"], 80)
        self.assertTrue(capped["blocking_issues"])
        self.assertIn("launch_proof_cap_80", capped["caps_applied"])
        clean = core.enforce_dual_caps([dict(verdict)], launch_proof={"required": True, "ok": True})[0]
        self.assertEqual(clean["score"], 97)


class TestStudioDetection(unittest.TestCase):
    def test_everyday_requests_reach_the_right_studio(self):
        profiles = core.load_studio_profiles()
        profiles = profiles[0] if isinstance(profiles, tuple) else profiles
        cases = {
            "Cr\u00e9e une page d\u2019accueil pour un restaurant": "apps_web_ui",
            "Mon application plante au d\u00e9marrage": "code_strategy",
            "Optimise cette requ\u00eate SQL": "code_strategy",
            "Fais une transition Twitch avec du son": "video_motion",
            "Compare les meilleurs PC portables": "documents_research",
            "Write a Word report with a table of contents": "documents_research",
            "Le logiciel ne s\u2019ouvre pas": "code_strategy",
            "Fais-moi un CV sur Word": "documents_research",
            "Build an Excel workbook with formulas": "documents_research",
        }
        for task, studio in cases.items():
            blend = core.detect_and_blend_studios(
                task, "", profiles, installed_skill_names=[], enabled_mcp_names=[], workspace_facts={"exists": False}
            )
            self.assertIn(studio, blend["active_studios"], task)
        blend = core.detect_and_blend_studios(
            "Fix word wrap in the React editor", "", profiles, installed_skill_names=[], enabled_mcp_names=[], workspace_facts={"exists": False}
        )
        self.assertNotIn("documents_research", blend["active_studios"])


if __name__ == "__main__":
    unittest.main()
