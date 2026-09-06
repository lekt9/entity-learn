#!/usr/bin/env python3
"""Prepare causal agent inputs. Stdlib only; never executes downloaded code or calls models."""
import argparse
import ast
import csv
from datetime import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import time
import urllib.request
import uuid

ROOT = Path(__file__).resolve().parents[2]
CACHE = ROOT / "benchmarks/.cache/agent"
LME_REV = "98d7416c24c778c2fee6e6f3006e7a073259d48f"
PM_REV = "0622e56d1cc6f1bc990a5100a6ec4022a60e66a6"
LME_URL = f"https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/{LME_REV}/"
PM_URL = f"https://huggingface.co/datasets/bowen-upenn/PersonaMem-v2/resolve/{PM_REV}/"
FILES = {
    "longmemeval-s": ("longmemeval_s_cleaned.json", LME_URL + "longmemeval_s_cleaned.json", 277383467, "d6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442"),
    "personamem-v2-text-32k": ("personamem-v2-text.csv", PM_URL + "benchmark/text/benchmark.csv", 42426457, "95f2a8a324aab7baf2af937feae12731369e2abf7cad5ab3e170594cb25a3e52"),
}


def digest(value):
    return hashlib.sha256(value if isinstance(value, bytes) else value.encode()).hexdigest()


def serialized(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def obtain(name, url, limit, sha256, fetch, git_oid=None, request_body=None):
    path = CACHE / name

    def verify(data):
        if len(data) > limit or (sha256 and digest(data) != sha256):
            raise ValueError(f"Dataset size/SHA-256 mismatch: {name}")
        if git_oid and hashlib.sha1(f"blob {len(data)}\0".encode() + data).hexdigest() != git_oid:
            raise ValueError(f"Dataset Git blob mismatch: {name}")

    if not path.exists():
        if not fetch:
            raise ValueError(f"Missing cached {name}; use --fetch for public dataset downloads")
        path.parent.mkdir(parents=True, exist_ok=True)
        temporary = path.with_suffix(path.suffix + ".part-" + uuid.uuid4().hex)
        deadline = time.monotonic() + 300
        try:
            request = urllib.request.Request(url, data=request_body, headers={"Content-Type": "application/json"})
            with temporary.open("xb") as out, urllib.request.urlopen(request, timeout=90) as response:
                size = 0
                while block := response.read1(1024 * 1024):
                    size += len(block)
                    if size > limit or time.monotonic() >= deadline:
                        raise ValueError("Download exceeds declared byte/time limit")
                    out.write(block)
            verify(temporary.read_bytes())
            try:
                os.link(temporary, path)  # Publish atomically without replacing another downloader's cache.
            except FileExistsError:
                pass
        finally:
            temporary.unlink(missing_ok=True)
    if path.is_symlink() or not path.is_file() or path.stat().st_size > limit:
        raise ValueError(f"Invalid cached file: {name}")
    data = path.read_bytes()
    verify(data)
    receipt = {"file": name, "url": url, "method": "POST" if request_body else "GET", "bytes": len(data), "sha256": digest(data)}
    if request_body:
        receipt["requestSha256"] = digest(request_body)
    return data, receipt


def messages(raw, drop_profile=False):
    if not isinstance(raw, list) or not raw:
        raise ValueError("Missing conversation messages")
    output = []
    for i, message in enumerate(raw):
        # Supplied oracle persona/profile is not an observed conversation turn.
        if drop_profile and i == 0 and message.get("role") == "system":
            continue
        role, content = message.get("role"), message.get("content")
        if role not in ("user", "assistant") or not isinstance(content, str):
            raise ValueError("Only textual user/assistant history is supported; no silent multimodal omission")
        output.append({"role": role, "content": content})
    if not output:
        raise ValueError("Empty source conversation")
    return output


def lme_case(row):
    raw, dates = row["haystack_sessions"], row["haystack_dates"]
    if not raw or len(raw) != len(dates) or len(raw) != len(row["haystack_session_ids"]):
        raise ValueError("Unaligned LongMemEval sessions")
    # 211/500 published haystacks are not chronological. Stable timestamp sorting is an
    # explicit online-ingestion adaptation; IDs/answer positions do not influence it.
    ordered = sorted(zip(dates, raw), key=lambda pair: datetime.strptime(pair[0], "%Y/%m/%d (%a) %H:%M"))
    # In particular, do NOT expose answer_session_ids or session IDs containing 'answer_'.
    sessions = [{"date": date, "messages": messages(session)} for date, session in ordered]
    return {"id": row["question_id"], "group": row["question_id"].split("_abs")[0],
            "category": row["question_type"], "abstention": "_abs" in row["question_id"],
            "question": f"Current date: {row['question_date']}\n\n{row['question']}",
            "judgeQuestion": row["question"], "reference": str(row["answer"]), "sessions": sessions}


def pm_case(row, index, history, seed):
    query = ast.literal_eval(row["user_query"])
    if not isinstance(query, dict) or query.get("role") != "user" or not isinstance(query.get("content"), str):
        raise ValueError("Invalid PersonaMem query")
    correct = row["correct_answer"]
    options = [correct, *json.loads(row["incorrect_answers"])]
    if len(options) != 4 or any(not isinstance(x, str) for x in options) or len(set(options)) != 4:
        raise ValueError("Expected four distinct textual MCQ options")
    # Stable public permutation, not Python's process-randomized hash used upstream.
    options.sort(key=lambda option: digest(f"{seed}:{index}:{option}"))
    labels = "ABCD"
    prompt = "\n".join(f"({labels[i]}) {option}" for i, option in enumerate(options))
    return {"id": f"row-{index}", "group": row["persona_id"], "category": row["pref_type"],
            "abstention": False, "question": query["content"] + "\n\n" + prompt +
            "\n\nChoose the most personalized response. Reply with exactly one letter: A, B, C, or D.",
            "reference": labels[options.index(correct)],
            "sessions": [{"date": None, "messages": messages(history["chat_history"], drop_profile=True)}]}


def select(rows, limit, seed, split, key, group, category=None):
    eligible = [row for row in rows if split == "all" or
                (int(digest("partition-v1:" + group(row))[:8], 16) % 5 == 0) == (split == "pilot")]
    eligible.sort(key=lambda row: digest(seed + ":" + key(row)))
    if category is not None:
        strata = {}
        for row in eligible:
            strata.setdefault(category(row), []).append(row)
        # Round-robin by public task category, never by answers or observed outcomes.
        names = sorted(strata)
        eligible = [strata[name][i] for i in range(max(map(len, strata.values()), default=0))
                    for name in names if i < len(strata[name])]
    if limit > len(eligible):
        raise ValueError(f"Requested {limit} cases but partition has {len(eligible)}")
    return eligible[:limit], len(eligible)


def chunks(sessions, max_chars=10000):
    """Preserve every source character, role, order and date; split oversized turns explicitly."""
    output = []
    for session_index, session in enumerate(sessions):
        pending = []
        size = 0
        for turn, message in enumerate(session["messages"]):
            text = message["content"]
            parts = [text[i:i + max_chars] for i in range(0, len(text), max_chars)] or [""]
            for part, content in enumerate(parts):
                item = {"turn": turn, "part": part, "parts": len(parts), "role": message["role"], "content": content}
                length = len(serialized(item))
                if pending and size + length > max_chars:
                    output.append({"session": session_index, "date": session["date"], "messages": pending})
                    pending, size = [], 0
                pending.append(item)
                size += length
        if pending:
            output.append({"session": session_index, "date": session["date"], "messages": pending})
    return output


def prepare(args):
    if args.out.exists():
        raise ValueError("Output directory exists; refusing to overwrite a plan")
    name, url, size, checksum = FILES[args.dataset]
    raw, receipt = obtain(name, url, size, checksum, args.fetch)
    receipts = [receipt]
    if args.dataset == "longmemeval-s":
        all_rows = json.loads(raw)
        selected, eligible = select(all_rows, args.limit, args.seed, args.split,
                                    lambda r: r["question_id"], lambda r: r["question_id"].split("_abs")[0],
                                    (lambda r: "abstention" if "_abs" in r["question_id"] else r["question_type"]) if args.sampling == "stratified" else None)
        cases = [lme_case(row) for row in selected]
    else:
        csv.field_size_limit(2 * 1024 * 1024)
        all_rows = list(enumerate(csv.DictReader(raw.decode().splitlines(keepends=True))))
        selected, eligible = select(all_rows, args.limit, args.seed, args.split,
                                    lambda r: str(r[0]), lambda r: r[1]["persona_id"],
                                    (lambda r: r[1]["pref_type"]) if args.sampling == "stratified" else None)
        histories = {}
        cases = []
        for index, row in selected:
            path = row["chat_history_32k_link"]
            if not re.fullmatch(r"data/chat_history_32k/chat_history_[0-9_]+persona[0-9]+\.json", path):
                raise ValueError("Invalid history path")
            if path not in histories:
                # The tree is paginated and contains multiple timestamped versions per persona.
                # Resolve the EXACT CSV path, never a guessed similarly named history.
                metadata, metadata_receipt = obtain("meta/" + Path(path).name,
                    f"https://huggingface.co/api/datasets/bowen-upenn/PersonaMem-v2/paths-info/{PM_REV}",
                    10000, None, args.fetch, request_body=serialized({"paths": [path]}).encode())
                entries = json.loads(metadata)
                if len(entries) != 1 or entries[0]["path"] != path:
                    raise ValueError("History metadata does not match exact CSV path")
                entry = entries[0]
                receipts.append(metadata_receipt)
                history, history_receipt = obtain(path, PM_URL + path, entry["size"],
                                                  entry.get("lfs", {}).get("oid"), args.fetch,
                                                  None if "lfs" in entry else entry["oid"])
                histories[path] = json.loads(history)
                receipts.append(history_receipt)
            cases.append(pm_case(row, index, histories[path], args.seed))
    if len({case["id"] for case in cases}) != len(cases):
        raise ValueError("Duplicate case IDs")
    for case in cases:
        case["chunks"] = chunks(case.pop("sessions"))
    payload = serialized(cases)
    manifest = {"protocol": "tardigrade-personal-memory/v1", "dataset": args.dataset, "split": args.split,
                "seed": args.seed, "sampling": args.sampling, "totalDatasetCases": len(all_rows), "partitionCases": eligible,
                "selected": [{"id": c["id"], "category": c["category"], "abstention": c["abstention"],
                              "chunks": len(c["chunks"])} for c in cases],
                "sourceReceipts": receipts, "inputSha256": digest(payload),
                "ingestionChunks": sum(len(c["chunks"]) for c in cases),
                "historyBytes": sum(len(serialized(c["chunks"]).encode()) for c in cases),
                "suppliedProfilesIncluded": False, "modelsCalled": 0,
                "preparerSha256": digest(Path(__file__).read_bytes())}
    args.out.mkdir(parents=True, exist_ok=False)
    (args.out / "inputs.json").write_text(payload)
    (args.out / "plan.json").write_text(json.dumps(manifest, indent=2) + "\n")
    print(json.dumps({k: v for k, v in manifest.items() if k not in ("sourceReceipts", "selected")}, indent=2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dataset", choices=FILES, required=True)
    parser.add_argument("--limit", type=int, required=True)
    parser.add_argument("--seed", default="personal-memory-v1")
    parser.add_argument("--sampling", choices=("stratified", "hash"), default="stratified")
    parser.add_argument("--split", choices=("pilot", "heldout", "all"), default="pilot")
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--fetch", action="store_true")
    args = parser.parse_args()
    if args.limit < 1:
        parser.error("--limit must be positive")
    prepare(args)
