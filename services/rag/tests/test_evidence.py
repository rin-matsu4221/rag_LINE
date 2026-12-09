import json

import pytest
from rag_service.evidence import evidence_content, evidence_hash
from rag_service.spec import ROOT

CASES = json.loads((ROOT / "tests/fixtures/evidence.json").read_text("utf-8"))


def test_image_hashes_have_canonical_order_and_do_not_change_old_answers():
    refs = [
        {"id": "fig-b", "sha256": "a" * 64, "display_sha256": "b" * 64},
        {"id": "fig-a", "sha256": "c" * 64, "display_sha256": "d" * 64},
    ]
    expected = json.dumps(
        {"property_name": "物件", "source_text": "本文", "images": [refs[1], refs[0]]},
        ensure_ascii=False,
        separators=(",", ":"),
    )
    assert evidence_content("本文", "物件", "rag-answer-v8", refs) == expected
    assert evidence_hash("本文", "物件", "rag-answer-v7", refs) == evidence_hash(
        "本文", "物件", "rag-answer-v7"
    )
    changed = [{**refs[0], "display_sha256": "e" * 64}, refs[1]]
    assert evidence_hash("本文", "物件", "rag-answer-v8", refs) != evidence_hash(
        "本文", "物件", "rag-answer-v8", changed
    )


@pytest.mark.parametrize("case", CASES)
def test_property_labels_use_the_same_canonical_content_as_typescript(case):
    text, name = case["source_text"], case["property_name"]
    for version in ["rag-answer-v5", "rag-answer-v6"]:
        assert evidence_content(text, name, version) == case["labeled_content"]
        assert evidence_hash(text, name, version) == case["labeled_hash"]
        assert evidence_hash(text, "別物件", version) != case["labeled_hash"]
        assert evidence_hash(text + "変更", name, version) != case["labeled_hash"]
    for version in ["rag-answer-v1", "rag-answer-v2", "rag-answer-v3", "rag-answer-v4"]:
        assert evidence_content(text, name, version) == text
        assert evidence_hash(text, name, version) == case["legacy_hash"]
