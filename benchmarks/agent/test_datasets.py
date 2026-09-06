import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch
from datasets import chunks, digest, lme_case, messages, obtain, pm_case, select, serialized


class DatasetTests(unittest.TestCase):
    def test_lme_whitelist_and_chronology(self):
        row = {"question_id": "case_abs", "question_type": "knowledge-update", "question": "FUTURE_QUESTION",
               "question_date": "2024/02/03 (Sat) 00:00", "answer": "GOLD_ONLY", "answer_session_ids": ["GOLD_ID"],
               "haystack_session_ids": ["answer_GOLD_ID", "OTHER_ID"],
               "haystack_dates": ["2024/02/02 (Fri) 00:00", "2024/02/01 (Thu) 00:00"],
               "haystack_sessions": [[{"role": "user", "content": "new", "has_answer": True}],
                                     [{"role": "assistant", "content": "old", "summary": "ORACLE"}]]}
        case = lme_case(row)
        self.assertTrue(case["abstention"])
        self.assertEqual([s["messages"][0]["content"] for s in case["sessions"]], ["old", "new"])
        source = serialized(chunks(case["sessions"]))
        for secret in ["GOLD_ONLY", "GOLD_ID", "FUTURE_QUESTION", "ORACLE", "has_answer"]:
            self.assertNotIn(secret, source)

    def test_personamem_only_dialogue_and_query_options(self):
        row = {"user_query": repr({"role": "user", "content": "QUESTION_ONLY"}), "persona_id": "123",
               "correct_answer": "CORRECT_OPTION", "incorrect_answers": '["wrong1", "wrong2", "wrong3"]',
               "pref_type": "anti_stereotypical_pref", "expanded_persona": "ORACLE", "preference": "GOLD_PREF"}
        history = {"chat_history": [{"role": "system", "content": "PROFILE_ONLY"},
                                    {"role": "user", "content": "real conversation", "has_answer": True}]}
        case = pm_case(row, 17, history, "seed")
        source = serialized(case["sessions"])
        for secret in ["QUESTION_ONLY", "CORRECT_OPTION", "PROFILE_ONLY", "ORACLE", "GOLD_PREF", "has_answer"]:
            self.assertNotIn(secret, source)
        self.assertIn("QUESTION_ONLY", case["question"])
        self.assertIn(f"({case['reference']}) CORRECT_OPTION", case["question"])
        self.assertEqual(case, pm_case(row, 17, history, "seed"))
        with self.assertRaises((ValueError, SyntaxError)):
            pm_case({**row, "user_query": "__import__('os').system('false')"}, 17, history, "seed")

    def test_chunking_never_loses_or_reorders_characters(self):
        text = "a😀\n\"" * 10001
        sessions = [{"date": "date", "messages": [{"role": "user", "content": text}, {"role": "assistant", "content": ""}]}]
        result = chunks(sessions)
        restored = "".join(m["content"] for c in result for m in c["messages"] if m["turn"] == 0)
        self.assertEqual(restored, text)
        self.assertTrue(all(c["session"] == 0 and c["date"] == "date" for c in result))
        self.assertEqual(result[-1]["messages"][-1]["content"], "")

    def test_unsupported_content_is_not_silently_dropped(self):
        for raw in [[], [{"role": "tool", "content": "x"}], [{"role": "user", "content": [{"type": "image"}]}]]:
            with self.assertRaises(ValueError):
                messages(raw)
        with self.assertRaises(ValueError):
            messages([{"role": "system", "content": "profile"}], drop_profile=True)

    def test_cache_validates_before_publication_and_refuses_tampering(self):
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            source = root / "source.json"
            source.write_bytes(b'{"ok":true}')
            with patch("datasets.CACHE", root / "cache"):
                data, _ = obtain("good.json", source.as_uri(), 100, digest(source.read_bytes()), True)
                self.assertEqual(data, source.read_bytes())
                with self.assertRaises(ValueError):
                    obtain("bad.json", source.as_uri(), 100, "0" * 64, True)
                self.assertFalse((root / "cache/bad.json").exists())
                (root / "cache/good.json").write_bytes(b"tampered")
                with self.assertRaises(ValueError):
                    obtain("good.json", source.as_uri(), 100, digest(source.read_bytes()), False)

    def test_partition_is_group_disjoint_and_selection_is_stable(self):
        rows = [{"id": str(i), "group": str(i // 3)} for i in range(120)]
        key, group = lambda r: r["id"], lambda r: r["group"]
        pilot, _ = select(rows, 6, "seed", "pilot", key, group)
        heldout, _ = select(rows, 6, "seed", "heldout", key, group)
        self.assertFalse({r["group"] for r in pilot} & {r["group"] for r in heldout})
        self.assertEqual(pilot, select(list(reversed(rows)), 6, "seed", "pilot", key, group)[0])
        with self.assertRaises(ValueError):
            select(rows, 10000, "seed", "all", key, group)


if __name__ == "__main__":
    unittest.main()
