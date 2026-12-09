import asyncio
import hashlib
import re
import unicodedata
from time import monotonic
from typing import NamedTuple

import httpx

from rag_service.cloud import CloudError

CANDIDATE_LIMIT = 15
RESULT_LIMIT = 5
PROPERTY_ALIASES = ("久万川", "鷹匠")


def explicit_property(original: str, rewritten: str) -> int | None:
    detected = []
    for query in (original, rewritten):
        query = unicodedata.normalize("NFKC", query)
        if re.search(
            r"両物件|各物件|両方|両者|比較|ではなく|じゃなく|の代わり|よりも|以外|除く|比べ", query
        ):
            return None
        matches = [i for i, alias in enumerate(PROPERTY_ALIASES) if alias in query]
        detected.extend(matches)
    return detected[0] if len(set(detected)) == 1 else None


class Candidate(NamedTuple):
    id: str
    text: str
    metadata: dict
    distance: float


FIELDS = ("ids", "documents", "metadatas", "distances")


async def collect_candidates(reader, model_id, vectors, names, query, *, scoped):
    limit = 8 if len(names) == 2 else CANDIDATE_LIMIT
    results = await asyncio.gather(
        *(
            reader.query(model_id, vector, [name], top_k=limit)
            for name, vector in zip(names, vectors, strict=True)
        )
    )
    groups = [
        [
            Candidate(*row)
            for row in zip(*(result[field][0] for field in FIELDS), strict=True)
            if row[2].get("property_name") == name
        ]
        for name, result in zip(names, results, strict=True)
    ]
    if sum(len(group) for group in groups) > CANDIDATE_LIMIT:
        if scoped:
            normalized = " ".join(unicodedata.normalize("NFKC", query).casefold().split())
            extra = hashlib.sha256(normalized.encode()).digest()[0] % 2
        else:
            extra = min(range(2), key=lambda i: groups[i][7].distance)
        groups[1 - extra] = groups[1 - extra][:7]
    return groups


def choose_ranked(ranked, names):
    first = [
        next((row for row in ranked if row.metadata["property_name"] == name), None)
        for name in names
    ]
    required = {row.id for row in first if row is not None}
    remaining = [row.id for row in ranked if row.id not in required]
    selected = required.union(remaining[: RESULT_LIMIT - len(required)])
    return [row for row in ranked if row.id in selected]


async def select_evidence(reader, groups, names, query):
    pool = list({row.id: row for group in groups for row in group}.values())
    duration = 0.0
    reason = "few_candidates"
    status = "skipped"
    if len(pool) > RESULT_LIMIT:
        start = monotonic()
        status = "fallback"
        try:
            async with asyncio.timeout(1):
                order = await reader.rerank(query, [row.text for row in pool])
            ranked = choose_ranked([pool[index] for index in order], names)
            status, reason = "success", None
        except (TimeoutError, httpx.TimeoutException):
            reason = "timeout"
        except CloudError as error:
            reason = {
                "RERANK_RATE_LIMITED": "rate_limited",
                "RERANK_INVALID_RESPONSE": "invalid_response",
            }.get(str(error), "api_error")
        except httpx.HTTPError:
            reason = "api_error"
        duration = (monotonic() - start) * 1000
    if status != "success":
        ranked = []
        seen = set()
        for i in range(max(map(len, groups), default=0)):
            for group in groups:
                if i < len(group) and group[i].id not in seen:
                    ranked.append(group[i])
                    seen.add(group[i].id)
        ranked = ranked[:RESULT_LIMIT]
    return {field: [[row[i] for row in ranked]] for i, field in enumerate(FIELDS)}, {
        "status": status,
        "reason": reason,
        "duration_ms": duration,
        "candidates_by_property": dict(zip(names, map(len, groups), strict=True)),
    }
