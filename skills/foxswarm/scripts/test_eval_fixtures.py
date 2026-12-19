"""Unittest wrapper for deterministic 0-token foxswarm_eval_fixtures."""

import os
import sys
import unittest

SCRIPTS_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, SCRIPTS_DIR)

import foxswarm_eval_fixtures as ef  # noqa: E402


class TestEvalFixtures(unittest.TestCase):
    def test_eval_gates_exit_clean(self):
        rows = ef.run_eval_gates()
        self.assertGreaterEqual(len(rows), 6)
        failures = [r for r in rows if r[1] == "FAIL"]
        self.assertEqual(failures, [])


if __name__ == "__main__":
    unittest.main()
