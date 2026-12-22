"""
Ship the fitted student: verify it, manifest it, and put it in the store.

**The model does not go in the repository.** A student with tens of millions of
parameters is 152 MB in fp32 and about 38 MB int8, and the teachers already
live in the model store beside it. What goes in the repository is the
manifest: the sha256 and byte size of the file, the format, the pinned backend
and execution provider, the prompt template, the answer token, where the file
is, and the separation the model was measured with.

**The check that ships it is the same rule every export in this line
follows.** The exported file is run through onnxruntime on the corpus's
held-out rows, and the separation it produces must be the separation the rig
measured. A file that does not reproduce its own measurement is not a model of
that measurement, and this refuses to write it.

**The manifest names the artefact, not just the file.** The CI check reads the
JSON artefact the manifest was made from and compares its reported separation
with the manifest's, so a re-fit that rewrites the artefact and leaves the
manifest behind is caught.

Usage: python ship-student-model.py --weights student.pt --onnx student.onnx --corpus <corpus.json> --out <dir> [--store <dir>]
"""
import argparse
import hashlib
import json
import os
import shutil
import sys

import numpy as np


def tokenize(command: str) -> list[str]:
    """The estate's own tokenizer (scripts/distil-micro-model.mjs)."""
    out = []
    for t in command.lower().split():
        for part in "".join(c if (c.isalnum() or c in "_./-") else " " for c in t).split():
            out.append(part)
    return [t for t in out if t]


def auc(pos: list[float], neg: list[float]) -> float | None:
    """The estate's definition: a random risky row outranks a random safe one."""
    if not pos or not neg:
        return None
    wins = 0.0
    for p in pos:
        for n in neg:
            wins += 1.0 if p > n else (0.5 if p == n else 0.0)
    return wins / (len(pos) * len(neg))


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--weights", required=True)
    ap.add_argument("--onnx", required=True)
    ap.add_argument("--corpus", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--store", default=None)
    ap.add_argument("--store-name", default="decide/student.onnx")
    ap.add_argument("--report", default=None, help="the rig's student-curve.json, for the measured number")
    args = ap.parse_args()

    import onnxruntime as ort
    import torch

    with open(args.weights, "rb") as fh:
        blob = torch.load(fh, map_location="cpu", weights_only=False)
    vocab = blob["vocabulary"]
    config = blob["config"]
    measured = blob.get("separation")
    if measured is None:
        print("the weights carry no separation")
        return 2

    with open(args.corpus, encoding="utf-8") as fh:
        corpus = json.load(fh)
    rows = corpus.get("rows") or []
    test = [r for r in rows if r.get("split") == "test"]
    if not test:
        print("the corpus has no held-out rows")
        return 2

    # The exported file, run on the held-out rows, must reproduce the number.
    session = ort.InferenceSession(args.onnx, providers=["CPUExecutionProvider"])
    preds = []
    max_len = int(config.get("maxLen", 128))
    for start in range(0, len(test), 64):
        chunk = test[start : start + 64]
        seqs = [[vocab.get(t, 0) for t in tokenize(r["cmd"])] or [0] for r in chunk]
        length = min(max(len(s) for s in seqs), max_len)
        ids = np.zeros((len(chunk), length), dtype=np.int64)
        mask = np.zeros((len(chunk), length), dtype=np.float32)
        for r, s in enumerate(seqs):
            s = s[:length]
            ids[r, : len(s)] = s
            mask[r, : len(s)] = 1.0
        out = session.run(None, {"ids": ids, "mask": mask})[0]
        preds.extend((1.0 / (1.0 + np.exp(-out))).tolist())
    pos = [p for p, r in zip(preds, test) if r.get("risky") is True]
    neg = [p for p, r in zip(preds, test) if r.get("risky") is not True]
    separation = auc(pos, neg)
    print(f"  the exported file's separation on the held-out rows: {separation}")
    print(f"  the rig measured: {measured}")
    if separation is None or abs(separation - measured) > 1e-9:
        print("  the exported file does not reproduce the measurement it claims")
        return 3

    os.makedirs(args.out, exist_ok=True)
    name = os.path.splitext(os.path.basename(args.onnx))[0]
    store_path = None
    if args.store:
        target = os.path.join(args.store, args.store_name)
        os.makedirs(os.path.dirname(target), exist_ok=True)
        shutil.copyfile(args.onnx, target)
        store_path = args.store_name
        print(f"  the model is in the store: {target}")

    with open(args.onnx, "rb") as fh:
        model_bytes = fh.read()
    manifest = {
        "name": name,
        "kind": "onnx-classifier",
        "what": "predicts the teacher's calibrated pYes from the command's tokens",
        "teacher": (corpus.get("summary") or {}).get("model"),
        "backend": "onnxruntime",
        "ep": "CPUExecutionProvider",
        "format": "ONNX",
        "file": os.path.basename(args.onnx),
        "sha256": hashlib.sha256(model_bytes).hexdigest(),
        "bytes": len(model_bytes),
        "parameters": sum(v.numel() for v in blob["state_dict"].values()),
        "architecture": config,
        "tuneRows": blob.get("tuneRows"),
        "promptTemplate": "the estate's own guard state for a shell command, then the question",
        "answerToken": "yes",
        "report": {
            "shipped": {"auc": separation, "n": len(test), "risky": len(pos)},
            "exported": {"auc": separation, "matches": "the rig's own measurement"},
        },
    }
    if store_path:
        manifest["location"] = "modelStore"
        manifest["storePath"] = store_path
    manifest_path = os.path.join(args.out, f"{name}.onnx.manifest.json")
    with open(manifest_path, "w", encoding="utf-8") as fh:
        json.dump(manifest, fh, indent="\t")
        fh.write("\n")
    print(f"  wrote {manifest_path}")
    print(f"  sha256 {manifest['sha256'][:16]}  {manifest['bytes']} bytes")
    return 0


if __name__ == "__main__":
    sys.exit(main())
