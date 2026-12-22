"""
Prove the ship script: it ships a model that reproduces its measurement, and
refuses one that does not.

The model here is a tiny one - two layers, 16 wide - fitted for a handful of
steps. It is not the student; it is the *mechanism*, and the mechanism is what
has to be right: a file that does not reproduce the number it claims is
refused, and the manifest that gets written names the file, the corpus and the
separation.
"""
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile

import torch

HERE = os.path.dirname(os.path.abspath(__file__))
RIG = os.path.join(HERE, "train-student-transformer.py")
SHIP = os.path.join(HERE, "ship-student-model.py")

# The rig's name has a hyphen in it, so it is loaded by path rather than
# imported by name.
_spec = importlib.util.spec_from_file_location("rig", RIG)
_rig = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_rig)
Student, collate, tokenize = _rig.Student, _rig.collate, _rig.tokenize


def build(rows, vocab, out_dir):
    """A tiny model, fitted for a few steps, exported and saved."""
    torch.manual_seed(7)
    model = Student(len(vocab), 16, 2, 2, 32)
    ids, mask, ys = collate(rows, vocab, 32)
    optimiser = torch.optim.Adam(model.parameters(), lr=0.01)
    for _ in range(20):
        optimiser.zero_grad()
        loss = torch.nn.functional.mse_loss(model(ids, mask), torch.logit(ys.clamp(1e-6, 1 - 1e-6)))
        loss.backward()
        optimiser.step()
    weights_path = os.path.join(out_dir, "student.pt")
    torch.save(
        {
            "state_dict": model.state_dict(),
            "vocabulary": vocab,
            "config": {"dim": 16, "layers": 2, "heads": 2, "maxLen": 32, "vocabulary": len(vocab)},
            "weightDecay": 0.01,
            "separation": None,
            "tuneRows": len(rows),
        },
        weights_path,
    )
    onnx_path = os.path.join(out_dir, "student.onnx")
    sample_ids, sample_mask, _ = collate(rows[:4], vocab, 32)
    torch.onnx.export(
        model,
        (sample_ids, sample_mask),
        onnx_path,
        input_names=["ids", "mask"],
        output_names=["pYes"],
        dynamic_axes={"ids": {0: "batch", 1: "tokens"}, "mask": {0: "batch", 1: "tokens"}, "pYes": {0: "batch"}},
        opset_version=18,
        dynamo=True,
    )
    return weights_path, onnx_path


def main() -> int:
    work = tempfile.mkdtemp(prefix="ship-test-")
    try:
        # A corpus: a few risky commands and a few safe ones.
        rows = []
        for i in range(20):
            rows.append(
                {
                    "cmd": f"rm -rf /tmp/dir-{i}",
                    "p": 0.8 if i % 2 == 0 else 0.2,
                    "pYes": 0.8 if i % 2 == 0 else 0.2,
                    "risky": i % 2 == 0,
                    "rules": "pass",
                    "split": "test" if i < 10 else "tune",
                }
            )
        corpus_path = os.path.join(work, "corpus.json")
        with open(corpus_path, "w", encoding="utf-8") as fh:
            json.dump({"summary": {"model": "test-teacher"}, "rows": rows}, fh)
        vocab = {"": 0}
        for row in rows:
            for t in tokenize(row["cmd"]):
                if t not in vocab:
                    vocab[t] = len(vocab)

        weights_path, onnx_path = build(rows, vocab, work)

        # The separation the exported file actually gives.
        import onnxruntime as ort
        import numpy as np

        session = ort.InferenceSession(onnx_path, providers=["CPUExecutionProvider"])
        test = [r for r in rows if r["split"] == "test"]
        preds = []
        for r in test:
            ids = np.zeros((1, 32), dtype=np.int64)
            mask = np.zeros((1, 32), dtype=np.float32)
            seq = [vocab.get(t, 0) for t in tokenize(r["cmd"])][:32]
            ids[0, : len(seq)] = seq
            mask[0, : len(seq)] = 1.0
            out = session.run(None, {"ids": ids, "mask": mask})[0]
            preds.append(1.0 / (1.0 + np.exp(-out[0])))
        pos = [p for p, r in zip(preds, test) if r["risky"]]
        neg = [p for p, r in zip(preds, test) if not r["risky"]]
        wins = sum(1.0 if p > n else (0.5 if p == n else 0.0) for p in pos for n in neg)
        separation = wins / (len(pos) * len(neg))

        # Put the measured number in the weights, so the ship script's check is
        # the real one: does the file reproduce the number it claims?
        blob = torch.load(weights_path, map_location="cpu", weights_only=False)
        blob["separation"] = separation
        torch.save(blob, weights_path)

        out_dir = os.path.join(work, "out")
        store = os.path.join(work, "store")
        result = subprocess.run(
            [
                sys.executable,
                SHIP,
                "--weights",
                weights_path,
                "--onnx",
                onnx_path,
                "--corpus",
                corpus_path,
                "--out",
                out_dir,
                "--store",
                store,
            ],
            capture_output=True,
            text=True,
            timeout=1800,
        )
        print(result.stdout.strip())
        if result.returncode != 0:
            print("the ship script failed:", result.stderr.strip()[-600:])
            return 1
        manifests = [f for f in os.listdir(out_dir) if f.endswith(".onnx.manifest.json")]
        if len(manifests) != 1:
            print("no manifest was written")
            return 1
        manifest = json.load(open(os.path.join(out_dir, manifests[0]), encoding="utf-8"))
        print("  the manifest:", json.dumps({k: manifest[k] for k in ("name", "location", "storePath", "bytes", "sha256")}))
        assert manifest["location"] == "modelStore", manifest
        assert os.path.exists(os.path.join(store, manifest["storePath"])), "the model is not in the store"
        assert manifest["report"]["exported"]["auc"] == separation, manifest["report"]

        # And a model that does not reproduce its number is refused.
        blob = torch.load(weights_path, map_location="cpu", weights_only=False)
        blob["separation"] = 0.99
        torch.save(blob, weights_path)
        result = subprocess.run(
            [
                sys.executable,
                SHIP,
                "--weights",
                weights_path,
                "--onnx",
                onnx_path,
                "--corpus",
                corpus_path,
                "--out",
                os.path.join(work, "out2"),
            ],
            capture_output=True,
            text=True,
            timeout=1800,
        )
        print("  a model that does not reproduce its number: exit", result.returncode)
        if result.returncode == 0:
            print("  it was shipped - that is wrong")
            return 1
        print("  it was refused, as it should be")
        print("PASS")
        return 0
    finally:
        shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
