// Whisper ONNX models used by the transcription worker.
// *_timestamped repos are exported with output_attentions=True (cross attentions), which
// transformers.js needs to derive word-level timestamps.
export const MODELS = {
  'tiny.en': { repo: 'onnx-community/whisper-tiny.en_timestamped', label: 'tiny.en — fastest' },
  'base.en': { repo: 'onnx-community/whisper-base.en_timestamped', label: 'base.en — balanced' },
  'small.en': { repo: 'onnx-community/whisper-small.en_timestamped', label: 'small.en — best (slow on CPU)' },
  'tiny': { repo: 'onnx-community/whisper-tiny_timestamped', label: 'tiny — multilingual' },
  'base': { repo: 'onnx-community/whisper-base_timestamped', label: 'base — multilingual' },
  'small': { repo: 'onnx-community/whisper-small_timestamped', label: 'small — multilingual' },
};
