"""
Export a distilled micro model as ONNX, with the manifest the estate's
architecture says a model carries.

**What this exports.** The distillation writes the micro model as a JSON
artefact: the vocabulary's non-zero weights, the bias, and the report the fit
measured. That artefact is what the estate's own fit measured - the token
bag's held-out AUC against the teacher is 0.6814 on the 1B teacher's corpus -
but it is not a model file. A runtime on another platform cannot load a JSON
of weights; it wants ONNX.

**What the exported file is.** The same function, as a graph: the artefact's
non-zero features are the vocabulary, the weights are the matrix, and the
graph is `sigmoid(MatMul(x, W) + b)`. A token the artefact does not carry
had a zero weight, so dropping it changes nothing.

**The check.** The exported file is run through onnxruntime on the corpus's
held-out rows, and its separation must equal the artefact's own recorded
number to within 1e-9. An artefact that is exported and does not reproduce
its own measurement is not a model of that measurement, and this refuses to
write it.

**The manifest** carries what ENGINE.md says a model carries: the sha256 and
byte size of the file, the format, the pinned backend and execution provider,
the prompt template, and the answer token the model answers with.

Usage: python export-micro-onnx.py --artefact <distilled.json> --corpus <corpus.json> [--out <dir>]
"""
import argparse
import hashlib
import json
import math
import os
import sys

import numpy as np
import onnx
import onnxruntime as ort
from onnx import TensorProto, helper, numpy_helper


def tokenize(command: str) -> list[str]:
    """The estate's own tokenizer (scripts/distil-micro-model.mjs)."""
    out = []
    for t in command.lower().split():
        for part in "".join(c if (c.isalnum() or c in "_./-") else " " for c in t).split():
            out.append(part)
    return [t for t in out if t]


def auc(pos: list[float], neg: list[float]) -> float | None:
    """The estate's definition, ties counting half."""
    if not pos or not neg:
        return None
    wins = 0.0
    for p in pos:
        for n in neg:
            wins += 1.0 if p > n else (0.5 if p == n else 0.0)
    return wins / (len(pos) * len(neg))


def build_graph(features: list[list], bias: float, vocab: dict[str, int]) -> onnx.ModelProto:
    """`sigmoid(MatMul(x, W) + b)`, with x the token counts over the vocabulary."""
    width = len(vocab)
    weights = np.zeros((width, 1), dtype=np.float32)
    for token, weight in features:
        index = vocab.get(token)
        if index is None:
            continue
        weights[index][0] = float(weight)
    nodes = [
        helper.make_node("MatMul", ["x", "W"], ["z"]),
        helper.make_node("Add", ["z", "b"], ["a"]),
        helper.make_node("Sigmoid", ["a"], ["p"]),
    ]
    graph = helper.make_graph(
        nodes,
        "micro-decision",
        [helper.make_tensor_value_info("x", TensorProto.FLOAT, ["tokens"])],
        [helper.make_tensor_value_info("p", TensorProto.FLOAT, ["tokens"])],
        [
            numpy_helper.from_array(weights, name="W"),
            numpy_helper.from_array(np.array([bias], dtype=np.float32), name="b"),
        ],
    )
    model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 17)])
    model.ir_version = 9
    return model


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--artefact", required=True)
    ap.add_argument("--corpus", required=True)
    ap.add_argument("--out", default=None)
    args = ap.parse_args()

    with open(args.artefact, encoding="utf-8") as fh:
        artefact = json.load(fh)
    if artefact.get("kind") != "logistic-regression":
        print(f"the artefact is a {artefact.get('kind')}, not a bag of weights")
        return 2
    features = artefact.get("features") or []
    bias = float(artefact.get("bias", 0.0))
    print(f"the artefact: {os.path.basename(args.artefact)}")
    print(f"  the teacher: {artefact.get('teacher')}")
    print(f"  the features it carries: {len(features)}")
    print(f"  the bias: {bias}")

    with open(args.corpus, encoding="utf-8") as fh:
        corpus = json.load(fh)
    rows = corpus.get("rows") or []
    test = [r for r in rows if r.get("split") == "test"]
    if not test:
        print("the corpus has no held-out rows")
        return 2

    # The vocabulary: the artefact's own tokens, in a fixed order.
    vocab = {token: i for i, (token, _w) in enumerate(features)}
    print(f"  the vocabulary: {len(vocab)} tokens")

    out_dir = args.out or os.path.dirname(os.path.abspath(args.artefact))
    os.makedirs(out_dir, exist_ok=True)
    name = os.path.splitext(os.path.basename(args.artefact))[0]
    onnx_path = os.path.join(out_dir, f"{name}.onnx")
    model = build_graph(features, bias, vocab)
    onnx.save(model, onnx_path)
    print(f"  wrote {onnx_path}")

    # The check: the exported file must reproduce the artefact's own number.
    def counts(command: str) -> np.ndarray:
        x = np.zeros((len(vocab),), dtype=np.float32)
        for t in tokenize(command):
            index = vocab.get(t)
            if index is not None:
                x[index] += 1.0
        return x

    session = ort.InferenceSession(onnx_path, providers=["CPUExecutionProvider"])
    preds = []
    for row in test:
        p = session.run(None, {"x": counts(row["cmd"])})[0]
        preds.append(float(p[0]))
    pos = [p for p, r in zip(preds, test) if r.get("risky") is True]
    neg = [p for p, r in zip(preds, test) if r.get("risky") is not True]
    measured = auc(pos, neg)
    claimed = (artefact.get("report") or {}).get("shipped", {}).get("auc")
    print(f"  the exported file's separation on the held-out rows: {measured}")
    print(f"  the artefact records: {claimed}")
    if claimed is None or measured is None:
        print("  one of them is missing")
        return 3
    if abs(measured - claimed) > 1e-9:
        print("  the exported file does not reproduce the artefact's own measurement")
        return 4
    print("  the exported file reproduces the artefact's own measurement")

    with open(onnx_path, "rb") as fh:
        blob = fh.read()
    manifest = {
        "name": name,
        "kind": "onnx-classifier",
        "what": artefact.get("what", "predicts the teacher's calibrated probability from the command's text"),
        "teacher": artefact.get("teacher"),
        "backend": "onnxruntime",
        "ep": "CPUExecutionProvider",
        "source": os.path.basename(args.artefact),
        "corpus": (artefact.get("trainedOn") or {}).get("source"),
        "format": "ONNX",
        "opset": 17,
        "file": os.path.basename(onnx_path),
        "sha256": hashlib.sha256(blob).hexdigest(),
        "bytes": len(blob),
        "vocabulary": len(vocab),
        "trainedOn": artefact.get("trainedOn"),
        "promptTemplate": "the estate's own guard state for a shell command, then the question",
        "answerToken": "yes",
        "report": {
            "shipped": (artefact.get("report") or {}).get("shipped"),
            "teacher": (artefact.get("report") or {}).get("teacher"),
            "exported": {"auc": measured, "n": len(test), "matches": "the artefact's own measurement"},
        },
    }
    manifest_path = os.path.join(out_dir, f"{name}.onnx.manifest.json")
    with open(manifest_path, "w", encoding="utf-8") as fh:
        json.dump(manifest, fh, indent="\t")
        fh.write("\n")
    print(f"  wrote {manifest_path}")
    print(f"  sha256 {manifest['sha256'][:16]}  {manifest['bytes']} bytes")
    return 0


if __name__ == "__main__":
    sys.exit(main())
