import importlib.util
import pathlib
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("api_youtube", ROOT / "app.py")
api = importlib.util.module_from_spec(spec)
spec.loader.exec_module(api)


class CaptionParserTests(unittest.TestCase):
    def test_json3(self):
        raw = '{"events":[{"tStartMs":1200,"dDurationMs":1800,"segs":[{"utf8":"Hello "},{"utf8":"world"}]}]}'
        self.assertEqual(api.parse_caption_text(raw), [
            {"start": 1.2, "end": 3.0, "text": "Hello world"}
        ])

    def test_ttml(self):
        raw = '<tt><body><p begin="00:00:01.250" end="00:00:02.500">Hello <span>world</span></p></body></tt>'
        result = api.parse_caption_text(raw)
        self.assertEqual(len(result), 1)
        self.assertAlmostEqual(result[0]["start"], 1.25)
        self.assertAlmostEqual(result[0]["end"], 2.5)
        self.assertEqual(result[0]["text"], "Hello world")

    def test_srv3(self):
        raw = '<transcript><p t="1000" d="2000">Hello &amp; goodbye</p></transcript>'
        self.assertEqual(api.parse_caption_text(raw), [
            {"start": 1.0, "end": 3.0, "text": "Hello & goodbye"}
        ])

    def test_webvtt(self):
        raw = 'WEBVTT\n\n00:00:01.000 --> 00:00:02.500\nHello world'
        result = api.parse_caption_text(raw)
        self.assertEqual(len(result), 1)
        self.assertEqual(result[0]["text"], "Hello world")


if __name__ == "__main__":
    unittest.main()
