import unittest

from nodes import NODES


class TextStepTest(unittest.TestCase):
    def test_prefix(self):
        result = NODES["python-process/step"]["run"]({"inputs": {"in": "Ada"}, "config": {"prefix": "Hi "}}, None)
        self.assertEqual(result, {"outputs": {"out": "Hi Ada"}})


if __name__ == "__main__":
    unittest.main()
