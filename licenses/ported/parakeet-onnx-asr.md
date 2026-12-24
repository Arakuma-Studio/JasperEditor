# Ported code: Parakeet TDT greedy decoding (speech)

- **Upstream:** https://github.com/istupakov/onnx-asr (commit `6febc4401ccc0a3adeb22b022b75e0d509a1f3f2`)
- **Licence:** MIT
- **Copyright:** Copyright (c) 2025 Ilya Stupakov
- **Ported by:** speech workstream, 2026-12-22

| Upstream path | Our path | What |
|---|---|---|
| `src/onnx_asr/asr.py` (`_AsrWithTransducerDecoding._decoding`) | `apps/engine/src/speech/worker/parakeet.ts` (`decodeTdt`) | Greedy transducer loop: the state advances with emitted tokens only, at most 10 tokens per frame |
| `src/onnx_asr/models/nemo.py` (`NemoConformerTdt`) | `apps/engine/src/speech/worker/parakeet.ts` (`ParakeetModel`) | Session inputs and outputs, the duration logits after the vocabulary, the initial state |

Notes: Python/NumPy → TypeScript; several recordings decode side by side, where upstream decodes a batch one after
another. Token durations also give the word ends here. Pieces,
word building, settling words onto their voice, confidences and language detection are ours. No weights are included:
the model (NVIDIA Parakeet TDT 0.6B v3, CC BY 4.0) downloads on demand from
`apps/engine/src/processing/models.json`, with its attribution shown before the download.
