#!/usr/bin/env python3
"""
dsh-npu 轻量 ONNX/DirectML TTS 服务端（零 PyTorch，冷热分层 + 音色缓存 + 双引擎 + 真·流式输出）。

自动识别模型家族：
  1. CosyVoice3-0.5B ONNX（检测到 llm_backbone_initial_fp16.onnx）—— 支持真·分块流式输出
  2. IndexTTS-2.5 ONNX —— 整句合成（兼容 stream:true 统一 NDJSON 协议）

暴露与 OpenAI 兼容的接口：
  - GET  /health
  - POST /v1/audio/speech
      { input, voice?, speed?, n_timesteps?, chunk_tokens?, stream?, response_format?, ref_audio?, ref_text?, language? }
      * stream=false（默认）: 返回 audio/wav 完整字节
      * stream=true:         返回 application/x-ndjson，每行 {"index":i,"sr":24000,"wav":"<base64>"}，结尾 {"done":true}
"""
import argparse
import base64
import binascii
import collections
import hashlib
import io
import ipaddress
import json
import os
import queue
import sys
import tempfile
import threading
import time
import traceback
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ENGINE = None
ENGINE_KIND = "unknown"  # "cosyvoice3" | "indextts2"
ENGINE_INFO = {}
ENGINE_LOCK = threading.Lock()
ASR_RECOGNIZER = None
ASR_DIR = ""
ASR_INFO = {}
ASR_LOCK = threading.Lock()
SPEAKER_CACHE: "collections.OrderedDict[str, object]" = collections.OrderedDict()
SPEAKER_CACHE_MAX = 8

# IndexTTS-2.5 冷模型（常驻 CPU，省 ~2.22 GB 显存）
INDEXTTS_COLD_CPU_MODELS = ("semantic_model.onnx", "emo_vec.onnx", "campplus.onnx")


def make_silence_ref_wav(path: str, duration_s: float = 2.0, sr: int = 22050) -> str:
    n = int(duration_s * sr)
    with wave.open(path, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(b"\x00\x00" * n)
    return path


def float_pcm_to_wav_bytes(audio_f32, sample_rate: int) -> bytes:
    import numpy as np

    arr = np.asarray(audio_f32, dtype=np.float32).reshape(-1)
    arr = np.nan_to_num(arr, nan=0.0, posinf=0.99, neginf=-0.99)
    arr = np.clip(arr, -0.99, 0.99)
    pcm_i16 = (arr * 32767.0).astype(np.int16)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(int(sample_rate))
        wf.writeframes(pcm_i16.tobytes())
    return buf.getvalue()


def int16_pcm_to_wav_bytes(pcm, sample_rate: int) -> bytes:
    import numpy as np

    pcm_i16 = np.asarray(pcm, dtype=np.int16).reshape(-1)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(int(sample_rate))
        wf.writeframes(pcm_i16.tobytes())
    return buf.getvalue()


def apply_edge_fade(audio_f32, sample_rate: int, fade_ms: float = 12.0):
    import numpy as np

    arr = np.asarray(audio_f32, dtype=np.float32).reshape(-1).copy()
    n = min(int(sample_rate * fade_ms / 1000.0), len(arr) // 4)
    if n > 1:
        ramp = 0.5 * (1.0 - np.cos(np.linspace(0.0, np.pi, n, dtype=np.float32)))
        arr[:n] *= ramp
        arr[-n:] *= ramp[::-1]
    return arr


def _softmax(x):
    import numpy as np

    e = np.exp(x - np.max(x))
    return e / (np.sum(e) + 1e-12)


def _log_softmax(x):
    import numpy as np

    m = np.max(x)
    return x - m - np.log(np.sum(np.exp(x - m)) + 1e-12)


def _resolve_gpu_providers(provider: str, device_id: int | None, avail: list[str]):
    gpu_providers = []
    if provider == "dml" and "DmlExecutionProvider" in avail:
        opts = {"device_id": int(device_id)} if device_id is not None else {}
        gpu_providers.append(("DmlExecutionProvider", opts) if opts else "DmlExecutionProvider")
    elif provider == "cuda" and "CUDAExecutionProvider" in avail:
        opts = {"device_id": int(device_id)} if device_id is not None else {}
        gpu_providers.append(("CUDAExecutionProvider", opts) if opts else "CUDAExecutionProvider")
    gpu_providers.append("CPUExecutionProvider")
    return gpu_providers


class CosyVoice3OnnxEngine:
    """零 PyTorch 纯 ONNX CosyVoice3-0.5B 引擎（冷/热分层 + 音色缓存 + 分块流式）。"""

    def __init__(self, model_dir: str, provider: str, device_id: int | None, threads: int):
        import onnxruntime as ort
        from transformers import AutoTokenizer

        self.model_dir = model_dir
        self.onnx_dir = model_dir if os.path.exists(os.path.join(model_dir, "llm_backbone_initial_fp16.onnx")) else os.path.join(model_dir, "onnx")
        self.sample_rate = 24000
        self.hidden_dim = 896
        self.speech_token_size = 6561
        self.sos = self.speech_token_size + 0
        self.eos_token = self.speech_token_size + 1
        self.task_id = self.speech_token_size + 2

        self.default_prompt = os.path.join(model_dir, "prompts", "en_female_nova_greeting.wav")
        self.default_prompt_text = (
            "Hello, my name is Sarah. I'm excited to help you with your project today. "
            "Let me know if you have any questions."
        )
        if not os.path.exists(self.default_prompt):
            self.default_prompt = None
            self.default_prompt_text = ""

        self.tokenizer = AutoTokenizer.from_pretrained(self.onnx_dir, trust_remote_code=False)

        avail = ort.get_available_providers()
        gpu_providers = _resolve_gpu_providers(provider, device_id, avail)
        cpu_providers = ["CPUExecutionProvider"]

        def make_sess(filename: str, on_cpu: bool = False):
            path = os.path.join(self.onnx_dir, filename)
            if not os.path.exists(path):
                path = os.path.join(self.model_dir, filename)
            so = ort.SessionOptions()
            so.log_severity_level = 3
            so.intra_op_num_threads = max(1, threads)
            so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
            tag = "CPU" if on_cpu else "GPU"
            sys.stderr.write(f"[tts-server] [{tag}]  {filename}\n")
            sys.stderr.flush()
            return ort.InferenceSession(path, sess_options=so, providers=cpu_providers if on_cpu else gpu_providers)

        # 冷模型常驻 CPU（省 ~1.54 GB 显存）
        self.text_embedding = make_sess("text_embedding_fp32.onnx", on_cpu=True)
        self.campplus = make_sess("campplus.onnx", on_cpu=True)
        self.speech_tokenizer = make_sess("speech_tokenizer_v3.onnx", on_cpu=True)

        # 热模型走 DirectML/CUDA（合计 ~2.4 GB 显存）
        self.llm_backbone_initial = make_sess("llm_backbone_initial_fp16.onnx", on_cpu=False)
        self.llm_backbone_decode = make_sess("llm_backbone_decode_fp16.onnx", on_cpu=False)
        self.llm_decoder = make_sess("llm_decoder_fp16.onnx", on_cpu=False)
        self.llm_speech_embedding = make_sess("llm_speech_embedding_fp16.onnx", on_cpu=False)

        self.flow_token_embedding = make_sess("flow_token_embedding_fp16.onnx", on_cpu=False)
        self.flow_speaker_projection = make_sess("flow_speaker_projection_fp16.onnx", on_cpu=False)
        self.flow_pre_lookahead = make_sess("flow_pre_lookahead_fp16.onnx", on_cpu=False)
        self.flow_estimator = make_sess("flow.decoder.estimator.fp16.onnx", on_cpu=False)

        self.hift_f0_predictor = make_sess("hift_f0_predictor_fp32.onnx", on_cpu=False)
        self.hift_source_generator = make_sess("hift_source_generator_fp32.onnx", on_cpu=False)
        self.hift_decoder = make_sess("hift_decoder_fp32.onnx", on_cpu=False)

        self.active_providers = [p[0] if isinstance(p, tuple) else p for p in gpu_providers]
        self.ort_providers = avail

    def _extract_prompt_features(self, audio_path: str):
        import librosa
        import numpy as np

        audio16, _ = librosa.load(audio_path, sr=16000)
        audio16 = audio16.astype(np.float32)
        if len(audio16) > int(16000 * 4.5):
            audio16 = audio16[: int(16000 * 4.5)]

        # Campplus speaker embedding (80-mel log fbank)
        mel80 = librosa.feature.melspectrogram(y=audio16, sr=16000, n_fft=400, hop_length=160, n_mels=80, fmin=20, fmax=7600)
        log_mel80 = np.log(np.maximum(mel80, 1e-10)).T
        log_mel80 = log_mel80 - log_mel80.mean(axis=0, keepdims=True)
        feat80 = log_mel80[np.newaxis, :, :].astype(np.float32)
        emb_in = self.campplus.get_inputs()[0].name
        embedding = self.campplus.run(None, {emb_in: feat80})[0].flatten()[np.newaxis, :].astype(np.float32)

        # Speech tokenizer v3 (128-mel Whisper style)
        mel128 = librosa.feature.melspectrogram(y=audio16, sr=16000, n_fft=400, hop_length=160, n_mels=128, fmin=0, fmax=8000)
        log_mel128 = np.log10(np.maximum(mel128, 1e-10))
        log_mel128 = np.maximum(log_mel128, log_mel128.max() - 8.0)
        log_mel128 = (log_mel128 + 4.0) / 4.0
        feat128 = log_mel128[np.newaxis, :, :].astype(np.float32)
        feat_len = np.array([feat128.shape[2]], dtype=np.int32)
        in_names = [inp.name for inp in self.speech_tokenizer.get_inputs()]
        prompt_tokens = self.speech_tokenizer.run(None, {in_names[0]: feat128, in_names[1]: feat_len})[0].flatten()[np.newaxis, :].astype(np.int64)

        # Flow prompt mel (24kHz, 80 mels)
        audio24, _ = librosa.load(audio_path, sr=24000)
        audio24 = audio24.astype(np.float32)
        if len(audio24) > int(24000 * 4.5):
            audio24 = audio24[: int(24000 * 4.5)]
        mel24 = librosa.feature.melspectrogram(y=audio24, sr=24000, n_fft=1024, hop_length=256, n_mels=80, fmin=0, fmax=12000)
        log_mel24 = np.log(np.maximum(mel24, 1e-10)).T[np.newaxis, :, :].astype(np.float32)

        return {"embedding": embedding, "prompt_tokens": prompt_tokens, "prompt_mel": log_mel24}

    def get_or_build_speaker(self, ref_wav_path: str | None, tmp_dir: str):
        if ref_wav_path and os.path.exists(ref_wav_path):
            with open(ref_wav_path, "rb") as f:
                key = "cv3:" + hashlib.sha1(f.read()).hexdigest()
            target_path = ref_wav_path
        elif self.default_prompt:
            key = "cv3:__default_prompt__"
            target_path = self.default_prompt
        else:
            key = "cv3:__silence__"
            target_path = make_silence_ref_wav(os.path.join(tmp_dir, "ref.wav"), 2.0, 24000)

        if key in SPEAKER_CACHE:
            SPEAKER_CACHE.move_to_end(key)
            return SPEAKER_CACHE[key]

        ctx = self._extract_prompt_features(target_path)
        SPEAKER_CACHE[key] = ctx
        if len(SPEAKER_CACHE) > SPEAKER_CACHE_MAX:
            SPEAKER_CACHE.popitem(last=False)
        return ctx

    def _stft_vec(self, x, n_fft: int = 16, hop_len: int = 4):
        import numpy as np
        from scipy.signal import get_window

        window = get_window("hann", n_fft, fftbins=True).astype(np.float32)
        arr = np.asarray(x, dtype=np.float32).reshape(-1)
        pad = n_fft // 2
        arr = np.pad(arr, (pad, pad), mode="reflect")
        frames = np.lib.stride_tricks.sliding_window_view(arr, n_fft)[::hop_len]
        spec = np.fft.rfft(frames * window, axis=-1)  # [n_frames, n_freqs]
        return np.real(spec).T.astype(np.float32), np.imag(spec).T.astype(np.float32)

    def _istft_vec(self, magnitude, phase, n_fft: int = 16, hop_len: int = 4):
        import numpy as np
        from scipy.signal import get_window

        window = get_window("hann", n_fft, fftbins=True).astype(np.float32)
        mag = np.clip(np.asarray(magnitude, dtype=np.float32), a_min=None, a_max=100.0)
        ph = np.asarray(phase, dtype=np.float32)
        complex_spec = mag * np.exp(1j * ph)  # [n_freqs, n_frames]
        frames = np.fft.irfft(complex_spec.T, n=n_fft, axis=-1).astype(np.float32) * window
        n_frames = frames.shape[0]
        out_len = n_fft + (n_frames - 1) * hop_len
        audio = np.zeros(out_len, dtype=np.float32)
        wsum = np.zeros(out_len, dtype=np.float32)
        w2 = window ** 2
        for offset in range(0, n_fft, hop_len):
            idx = np.arange(n_frames) * hop_len + offset
            end = min(offset + hop_len, n_fft)
            for k in range(offset, end):
                np.add.at(audio, np.arange(n_frames) * hop_len + k, frames[:, k])
                np.add.at(wsum, np.arange(n_frames) * hop_len + k, w2[k])
        return (audio / np.maximum(wsum, 1e-8)).astype(np.float32)

    def _flow_and_hift(self, speech_tokens, ctx, n_timesteps: int = 8):
        import numpy as np
        from scipy.ndimage import zoom

        embedding = ctx["embedding"]
        prompt_tokens = ctx["prompt_tokens"]
        prompt_mel = ctx["prompt_mel"]

        emb_norm = embedding / (np.linalg.norm(embedding, axis=1, keepdims=True) + 1e-8)
        spks = self.flow_speaker_projection.run(None, {"embedding": emb_norm.astype(np.float32)})[0]

        if prompt_tokens is not None and prompt_tokens.shape[1] > 0:
            # _extract_prompt_features 已统一截取至 4.5s，直接对齐使用不破坏音画对应
            all_tokens = np.concatenate([prompt_tokens, speech_tokens], axis=1)
            prompt_token_len = prompt_tokens.shape[1]
        else:
            all_tokens = speech_tokens
            prompt_token_len = 0

        token_embedded = self.flow_token_embedding.run(None, {"token": all_tokens.astype(np.int64)})[0]
        h = self.flow_pre_lookahead.run(None, {"token_embedded": token_embedded.astype(np.float32)})[0]

        token_mel_ratio = 2
        mel_len = h.shape[1]
        mel_len1 = prompt_token_len * token_mel_ratio if prompt_token_len > 0 else 0

        conds = np.zeros((1, 80, mel_len), dtype=np.float32)
        if prompt_mel is not None and prompt_mel.shape[1] > 0 and mel_len1 > 0:
            prompt_mel_t = prompt_mel.transpose(0, 2, 1)
            src_len = prompt_mel_t.shape[2]
            if src_len != mel_len1:
                resized = zoom(prompt_mel_t, (1, 1, mel_len1 / src_len), order=1)
                conds[:, :, :mel_len1] = resized[:, :, :mel_len1]
            else:
                conds[:, :, :mel_len1] = prompt_mel_t[:, :, :mel_len1]

        mu = h.transpose(0, 2, 1)
        mask = np.ones((1, 1, mel_len), dtype=np.float32)
        x = np.random.randn(1, 80, mel_len).astype(np.float32)

        x_b = np.concatenate([x, x], axis=0)
        mask_b = np.concatenate([mask, mask], axis=0)
        mu_b = np.concatenate([mu, mu], axis=0)
        spks_b = np.concatenate([spks, spks], axis=0)
        conds_b = np.concatenate([conds, conds], axis=0)

        dt = 1.0 / n_timesteps
        for step in range(n_timesteps):
            t = np.array([step * dt, step * dt], dtype=np.float32)
            vel = self.flow_estimator.run(None, {
                "x": x_b, "mask": mask_b, "mu": mu_b, "t": t, "spks": spks_b, "cond": conds_b,
            })[0]
            x_b = x_b + vel * dt

        mel = x_b[:1]
        if mel_len1 > 0:
            mel = mel[:, :, mel_len1:]

        f0 = self.hift_f0_predictor.run(None, {"mel": mel.astype(np.float32)})[0]
        source = self.hift_source_generator.run(None, {"f0": f0[:, np.newaxis, :].astype(np.float32)})[0]
        stft_r, stft_i = self._stft_vec(source.squeeze(), n_fft=16, hop_len=4)
        source_stft = np.concatenate([stft_r, stft_i], axis=0)[np.newaxis, :, :]
        mag, phase = self.hift_decoder.run(None, {
            "mel": mel.astype(np.float32),
            "source_stft": source_stft.astype(np.float32),
        })
        audio = self._istft_vec(mag.squeeze(0), phase.squeeze(0), n_fft=16, hop_len=4)
        return np.clip(audio, -0.99, 0.99)

    def synthesize_stream(
        self,
        text: str,
        ref_wav_path: str | None,
        ref_text: str = "",
        speed: float = 1.0,
        n_timesteps: int = 8,
        chunk_tokens: int = 25,
        sampling_k: int = 25,
    ):
        import numpy as np

        safe_steps = max(4, min(20, int(n_timesteps or 8)))
        safe_chunk = max(12, min(80, int(chunk_tokens or 25)))
        safe_speed = max(0.5, min(2.0, float(speed or 1.0)))

        def _apply_speed(audio_arr):
            if abs(safe_speed - 1.0) <= 1e-3 or len(audio_arr) < 1024:
                return audio_arr
            try:
                import librosa
                stretched = librosa.effects.time_stretch(audio_arr.astype(np.float32), rate=safe_speed)
                return np.clip(stretched, -0.99, 0.99)
            except Exception:
                return audio_arr

        with tempfile.TemporaryDirectory(prefix="dsh-cv3-") as tmp:
            ctx = self.get_or_build_speaker(ref_wav_path, tmp)

        # 未传自定义参考音频且未传参考文本时，使用内置示例音频官方配对文本
        eff_ref_text = ref_text.strip() if (ref_text and ref_text.strip()) else ""
        if not eff_ref_text and (not ref_wav_path or not os.path.exists(ref_wav_path)) and self.default_prompt_text:
            eff_ref_text = self.default_prompt_text

        tts_tokens = np.array([self.tokenizer.encode(text, add_special_tokens=False)], dtype=np.int64)
        tts_len = max(1, tts_tokens.shape[1])

        if eff_ref_text:
            prompt_text_tokens = np.array([self.tokenizer.encode(eff_ref_text, add_special_tokens=False)], dtype=np.int64)
            combined = np.concatenate([prompt_text_tokens, tts_tokens], axis=1)
            llm_prompt_speech = ctx["prompt_tokens"]
        else:
            # 跨语种无参考文本模式：LLM 仅喂目标文本（避免复读原声），Flow 仍保留音色条件
            combined = tts_tokens
            llm_prompt_speech = None

        text_emb = self.text_embedding.run(None, {"input_ids": combined})[0]
        sos_emb = self.llm_speech_embedding.run(None, {"token": np.array([[self.sos]], dtype=np.int64)})[0]
        task_emb = self.llm_speech_embedding.run(None, {"token": np.array([[self.task_id]], dtype=np.int64)})[0]
        if llm_prompt_speech is not None and llm_prompt_speech.shape[1] > 0:
            ps_emb = self.llm_speech_embedding.run(None, {"token": llm_prompt_speech})[0]
        else:
            ps_emb = np.zeros((1, 0, self.hidden_dim), dtype=np.float32)

        lm_input = np.concatenate([sos_emb, text_emb, task_emb, ps_emb], axis=1).astype(np.float32)
        seq_len = lm_input.shape[1]
        attn = np.ones((1, seq_len), dtype=np.float32)
        init_out = self.llm_backbone_initial.run(None, {"inputs_embeds": lm_input, "attention_mask": attn})
        hidden = init_out[0]
        past_kv = init_out[1] if len(init_out) > 1 else np.zeros((48, 1, 2, seq_len, 64), dtype=np.float32)
        logits = self.llm_decoder.run(None, {"hidden_state": hidden[:, -1:, :]})[0]

        min_len = max(8, int(tts_len * 2))
        max_len = min(400, int(tts_len * 16))

        pending = []
        total_generated = 0
        chunk_idx = 0

        for i in range(max_len):
            raw_logits = np.asarray(logits.squeeze(), dtype=np.float32)
            # 仅允许有效语音 token (0..6560) 与 EOS (6562)，屏蔽 SOS (6561) 及越界保留 token
            valid_logits = raw_logits[: self.eos_token + 1].copy()
            valid_logits[self.sos] = -1e9
            if i < min_len:
                valid_logits[self.eos_token] = -1e9
            logp = _log_softmax(valid_logits)
            top_idx = np.argsort(logp)[-sampling_k:]
            probs = _softmax(logp[top_idx])
            tok = int(top_idx[np.random.choice(len(top_idx), p=probs)])

            if tok == self.eos_token and i >= min_len:
                break

            pending.append(tok)
            total_generated += 1

            # 达到分块阈值立刻跑 Flow + HiFT 吐出首包/后续包
            if len(pending) >= safe_chunk:
                arr_tok = np.array([pending], dtype=np.int64)
                audio = _apply_speed(self._flow_and_hift(arr_tok, ctx, n_timesteps=safe_steps))
                audio = apply_edge_fade(audio, self.sample_rate, 12.0)
                yield chunk_idx, self.sample_rate, float_pcm_to_wav_bytes(audio, self.sample_rate)
                chunk_idx += 1
                pending = []

            next_emb = self.llm_speech_embedding.run(None, {"token": np.array([[tok]], dtype=np.int64)})[0]
            attn = np.ones((1, seq_len + total_generated), dtype=np.float32)
            out = self.llm_backbone_decode.run(None, {
                "inputs_embeds": next_emb.astype(np.float32),
                "attention_mask": attn,
                "past_key_values": past_kv,
            })
            hidden = out[0]
            past_kv = out[1]
            logits = self.llm_decoder.run(None, {"hidden_state": hidden})[0]

        if pending:
            arr_tok = np.array([pending], dtype=np.int64)
            audio = _apply_speed(self._flow_and_hift(arr_tok, ctx, n_timesteps=safe_steps))
            audio = apply_edge_fade(audio, self.sample_rate, 12.0)
            yield chunk_idx, self.sample_rate, float_pcm_to_wav_bytes(audio, self.sample_rate)


def load_engine(model_dir: str, provider: str, device_id: int | None):
    global ENGINE, ENGINE_KIND, ENGINE_INFO
    threads = max(4, (os.cpu_count() or 8) // 2)

    is_cosy3 = (
        os.path.exists(os.path.join(model_dir, "llm_backbone_initial_fp16.onnx"))
        or os.path.exists(os.path.join(model_dir, "onnx", "llm_backbone_initial_fp16.onnx"))
    )
    if is_cosy3:
        sys.stderr.write(f"[tts-server] loading CosyVoice3-0.5B ONNX (streaming, hybrid CPU/GPU) from {model_dir}...\n")
        sys.stderr.flush()
        ENGINE = CosyVoice3OnnxEngine(model_dir, provider, device_id, threads)
        ENGINE_KIND = "cosyvoice3"
        ENGINE_INFO = {
            "family": "cosyvoice3",
            "streaming": True,
            "model_dir": model_dir,
            "provider": provider,
            "device_id": device_id,
            "ort_providers": ENGINE.ort_providers,
            "active_providers": ENGINE.active_providers,
            "cold_on_cpu": True,
            "sample_rate": ENGINE.sample_rate,
            "threads": threads,
        }
        sys.stderr.write("[tts-server] CosyVoice3-0.5B ONNX loaded and ready (streaming=True).\n")
        sys.stderr.flush()
        return

    # IndexTTS-2.5 ONNX
    import onnxruntime as ort
    import index_tts_2_5_onnx as pkg  # type: ignore
    import index_tts_2_5_onnx.engine as eng_mod  # type: ignore

    avail = ort.get_available_providers()
    gpu_providers = _resolve_gpu_providers(provider, device_id, avail)

    orig_sess = eng_mod._sess
    eng_mod._resolve_providers = lambda _dev: gpu_providers

    def hybrid_sess(model_path, th, providers):
        base = os.path.basename(str(model_path)).lower()
        if base in INDEXTTS_COLD_CPU_MODELS:
            sys.stderr.write(f"[tts-server] [CPU]  {base}\n")
            sys.stderr.flush()
            return orig_sess(model_path, th, ["CPUExecutionProvider"])
        sys.stderr.write(f"[tts-server] [GPU]  {base}\n")
        sys.stderr.flush()
        return orig_sess(model_path, th, providers)

    eng_mod._sess = hybrid_sess

    ENGINE_KIND = "indextts2"
    ENGINE_INFO = {
        "family": "indextts2",
        "streaming": False,
        "model_dir": model_dir,
        "provider": provider,
        "device_id": device_id,
        "ort_providers": avail,
        "active_providers": [p[0] if isinstance(p, tuple) else p for p in gpu_providers],
        "cold_on_cpu": True,
        "sample_rate": 22050,
        "threads": threads,
        "package": getattr(pkg, "__version__", "0.1.0"),
    }
    sys.stderr.write(f"[tts-server] loading IndexTTS-2.5 (hybrid CPU/GPU) from {model_dir}...\n")
    sys.stderr.flush()
    ENGINE = pkg.IndexTTS(model_dir=model_dir, device="auto", threads=threads)
    sys.stderr.write("[tts-server] IndexTTS-2.5 loaded and ready.\n")
    sys.stderr.flush()


def _indextts_get_speaker(ref_wav_path: str | None, tmp_dir: str):
    if ref_wav_path and os.path.exists(ref_wav_path):
        with open(ref_wav_path, "rb") as f:
            key = "idx:" + hashlib.sha1(f.read()).hexdigest()
        target_path = ref_wav_path
    else:
        key = "idx:__default__"
        target_path = make_silence_ref_wav(os.path.join(tmp_dir, "ref.wav"))

    if key in SPEAKER_CACHE:
        SPEAKER_CACHE.move_to_end(key)
        return SPEAKER_CACHE[key]

    spk = ENGINE.build_speaker(target_path)
    SPEAKER_CACHE[key] = spk
    if len(SPEAKER_CACHE) > SPEAKER_CACHE_MAX:
        SPEAKER_CACHE.popitem(last=False)
    return spk


def synth_stream(
    text: str,
    ref_wav_path: str | None,
    ref_text: str = "",
    speed: float = 1.0,
    lang: str = "zh",
    n_timesteps: int = 8,
    chunk_tokens: int = 25,
):
    if ENGINE is None:
        raise RuntimeError("TTS 引擎尚未加载")
    with ENGINE_LOCK:
        if ENGINE_KIND == "cosyvoice3":
            for idx, sr, wav_bytes in ENGINE.synthesize_stream(
                text,
                ref_wav_path=ref_wav_path,
                ref_text=ref_text,
                speed=speed,
                n_timesteps=n_timesteps,
                chunk_tokens=chunk_tokens,
            ):
                yield idx, sr, wav_bytes
            return

        # IndexTTS-2.5 fallback: single chunk
        safe_speed = max(0.5, min(2.0, float(speed or 1.0)))
        duration_factor = round(1.0 / safe_speed, 3)
        safe_lang = lang if lang in ("zh", "en", "ja", "yue") else "zh"
        safe_steps = max(6, min(32, int(n_timesteps or 10)))
        sample_rate = int(getattr(ENGINE, "sample_rate", 22050))
        with tempfile.TemporaryDirectory(prefix="dsh-tts-") as tmp:
            spk = _indextts_get_speaker(ref_wav_path, tmp)
            pcm = ENGINE.synthesize(
                text,
                lang=safe_lang,
                spk=spk,
                duration_factor=duration_factor,
                n_timesteps=safe_steps,
            )
            yield 0, sample_rate, int16_pcm_to_wav_bytes(pcm, sample_rate)


def load_asr_engine(asr_dir: str):
    """懒加载 SenseVoice-Small ONNX（CPU 推理，零显存占用）。"""
    global ASR_RECOGNIZER, ASR_INFO
    if ASR_RECOGNIZER is not None:
        return ASR_RECOGNIZER
    model_path = os.path.join(asr_dir, "model.int8.onnx")
    if not os.path.exists(model_path):
        model_path = os.path.join(asr_dir, "model.onnx")
    tokens_path = os.path.join(asr_dir, "tokens.txt")
    if not (os.path.exists(model_path) and os.path.exists(tokens_path)):
        raise FileNotFoundError(f"ASR 模型文件缺失：{asr_dir}")
    import sherpa_onnx  # type: ignore

    threads = max(4, (os.cpu_count() or 8) // 2)
    t0 = time.perf_counter()
    sys.stderr.write(f"[tts-server] [CPU]  loading SenseVoice-Small ONNX from {asr_dir}...\n")
    sys.stderr.flush()
    rec = sherpa_onnx.OfflineRecognizer.from_sense_voice(
        model=model_path,
        tokens=tokens_path,
        num_threads=threads,
        use_itn=True,
        provider="cpu",
    )
    load_ms = int((time.perf_counter() - t0) * 1000)
    ASR_RECOGNIZER = rec
    ASR_INFO = {
        "asr_ready": True,
        "asr_model": "sensevoice-small",
        "asr_dir": asr_dir,
        "asr_provider": "cpu",
        "asr_threads": threads,
        "asr_load_ms": load_ms,
    }
    sys.stderr.write(f"[tts-server] SenseVoice-Small ONNX loaded in {load_ms} ms.\n")
    sys.stderr.flush()
    return rec


def transcribe_wav_bytes(wav_bytes: bytes) -> dict:
    import numpy as np

    if not ASR_DIR:
        raise RuntimeError("未配置 ASR 模型目录（--asr-dir）")
    with ASR_LOCK:
        rec = load_asr_engine(ASR_DIR)
        with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
            sr = wf.getframerate()
            channels = wf.getnchannels()
            sampwidth = wf.getsampwidth()
            frames = wf.readframes(wf.getnframes())
        if sampwidth == 2:
            pcm = np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0
        elif sampwidth == 4:
            pcm = np.frombuffer(frames, dtype=np.int32).astype(np.float32) / 2147483648.0
        else:
            raise ValueError(f"不支持的 WAV 位深: {sampwidth * 8}-bit")
        if channels > 1:
            pcm = pcm.reshape(-1, channels).mean(axis=1)
        duration_ms = int(len(pcm) * 1000 / max(1, sr))
        t0 = time.perf_counter()
        stream = rec.create_stream()
        stream.accept_waveform(sr, pcm)
        rec.decode_stream(stream)
        text = str(stream.result.text or "").strip()
        elapsed_ms = int((time.perf_counter() - t0) * 1000)
        return {
            "text": text,
            "elapsed_ms": elapsed_ms,
            "duration_ms": duration_ms,
            "model": "sensevoice-small",
        }


def synth_wav_bytes(
    text: str,
    ref_wav_path: str | None,
    speed: float = 1.0,
    lang: str = "zh",
    n_timesteps: int = 10,
    ref_text: str = "",
) -> bytes:
    chunks = list(synth_stream(text, ref_wav_path, ref_text=ref_text, speed=speed, lang=lang, n_timesteps=n_timesteps, chunk_tokens=80))
    if not chunks:
        raise RuntimeError("合成结果为空")
    if len(chunks) == 1:
        return chunks[0][2]
    # 合并多段 WAV 的 PCM
    sr = chunks[0][1]
    frames = []
    for _idx, _sr, b in chunks:
        with wave.open(io.BytesIO(b), "rb") as wf:
            frames.append(wf.readframes(wf.getnframes()))
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(b"".join(frames))
    return buf.getvalue()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        sys.stderr.write(f"[tts-server] {fmt % args}\n")
        sys.stderr.flush()

    def _send_json(self, code: int, obj: dict):
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("content-type", "application/json; charset=utf-8")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path.split("?")[0] == "/health":
            self._send_json(200, {
                "status": "ok",
                "cached_speakers": len(SPEAKER_CACHE),
                "asr_available": bool(ASR_DIR),
                "asr_ready": ASR_RECOGNIZER is not None,
                **ENGINE_INFO,
                **ASR_INFO,
            })
            return
        self._send_json(404, {"error": "not found"})

    MAX_BODY_BYTES = 32 * 1024 * 1024
    MAX_REF_AUDIO_BYTES = 20 * 1024 * 1024
    ALLOWED_AUDIO_EXTS = (".wav", ".mp3", ".flac", ".ogg", ".m4a")

    def _resolve_safe_ref_file(self, ra: str):
        model_dir = str(ENGINE_INFO.get("model_dir") or "").strip()
        if not model_dir:
            return None
        try:
            real_base = os.path.realpath(model_dir)
            real_target = os.path.realpath(ra)
            if os.path.normcase(os.path.commonpath([real_base, real_target])) != os.path.normcase(real_base):
                return None
        except (ValueError, OSError):
            return None
        if not real_target.lower().endswith(self.ALLOWED_AUDIO_EXTS):
            return None
        if not os.path.isfile(real_target):
            return None
        if os.path.getsize(real_target) > self.MAX_REF_AUDIO_BYTES:
            return None
        return real_target

    def setup(self):
        self.connection.settimeout(30.0)
        super().setup()

    def _reject_cross_origin(self):
        if self.headers.get("origin"):
            self._send_json(403, {"error": "cross-origin requests are not allowed"})
            return True
        return False

    def _read_json_object(self):
        ctype = (self.headers.get("content-type") or "").split(";", 1)[0].strip().lower()
        if ctype != "application/json":
            self._send_json(415, {"error": "content-type must be application/json"})
            return None
        raw_len = (self.headers.get("content-length") or "").strip()
        if not raw_len:
            length = 0
        elif not (raw_len.isascii() and raw_len.isdigit()):
            self._send_json(400, {"error": "invalid Content-Length"})
            return None
        else:
            length = int(raw_len)
        if length < 0 or length > self.MAX_BODY_BYTES:
            self._send_json(413, {"error": "request body too large"})
            return None
        raw = self.rfile.read(length) if length > 0 else b"{}"
        try:
            body = json.loads(raw.decode("utf-8"))
        except Exception:
            self._send_json(400, {"error": "invalid JSON"})
            return None
        if not isinstance(body, dict):
            self._send_json(400, {"error": "invalid JSON object"})
            return None
        return body

    def do_POST(self):
        if self._reject_cross_origin():
            return
        route = self.path.split("?")[0]
        if route == "/v1/audio/transcriptions":
            body = self._read_json_object()
            if body is None:
                return
            audio_b64 = str(body.get("audio_base64") or body.get("audio") or "").strip()
            if not audio_b64:
                self._send_json(400, {"error": "missing audio_base64"})
                return
            if not ASR_DIR:
                self._send_json(503, {"error": "ASR 模型尚未配置"})
                return
            try:
                wav_bytes = base64.b64decode(audio_b64.split(",", 1)[-1])
                result = transcribe_wav_bytes(wav_bytes)
                self._send_json(200, result)
            except (wave.Error, ValueError) as exc:
                self._send_json(400, {"error": f"音频格式不支持或已损坏（当前仅支持 16/32-bit PCM WAV）：{exc}"})
            except Exception as exc:
                sys.stderr.write(traceback.format_exc() + "\n")
                sys.stderr.flush()
                self._send_json(500, {"error": str(exc)})
            return

        if route != "/v1/audio/speech":
            self._send_json(404, {"error": "not found"})
            return
        body = self._read_json_object()
        if body is None:
            return

        text = str(body.get("input") or "").strip()
        if not text:
            self._send_json(400, {"error": "missing input"})
            return

        ref_tmp = None
        headers_sent = False
        try:
            ref_audio = body.get("ref_audio")
            if isinstance(ref_audio, str) and ref_audio.strip():
                ra = ref_audio.strip()
                if ra.startswith(("\\\\", "//")):
                    self._send_json(400, {"error": "ref_audio must not be a UNC path"})
                    return
                safe_local = None
                if not ra.startswith("data:") and len(ra) < 4096:
                    safe_local = self._resolve_safe_ref_file(ra)
                is_win_abs = len(ra) >= 3 and ra[0].isalpha() and ra[1] == ":" and ra[2] in ("\\", "/")
                if safe_local:
                    ref_path = safe_local
                elif ra.startswith("data:") or (not is_win_abs and ":\\" not in ra and ":/" not in ra and not ra.startswith("/")):
                    b64 = ra.split(",", 1)[-1]
                    try:
                        decoded = base64.b64decode(b64, validate=True)
                    except (ValueError, binascii.Error):
                        self._send_json(400, {"error": "invalid ref_audio base64"})
                        return
                    if len(decoded) > self.MAX_REF_AUDIO_BYTES:
                        self._send_json(413, {"error": "ref_audio payload too large"})
                        return
                    ref_tmp = tempfile.NamedTemporaryFile(suffix=".wav", delete=False)
                    ref_tmp.write(decoded)
                    ref_tmp.close()
                    ref_path = ref_tmp.name
                else:
                    self._send_json(400, {"error": "ref_audio path must be inside model_dir or base64"})
                    return
            else:
                ref_path = None

            lang = str(body.get("language") or "zh").strip().lower()
            ref_text = str(body.get("ref_text") or "")
            try:
                speed = float(body.get("speed") or 1.0)
                steps = int(body.get("n_timesteps") or (8 if ENGINE_KIND == "cosyvoice3" else 10))
                chunk_tokens = int(body.get("chunk_tokens") or 25)
            except (ValueError, TypeError):
                self._send_json(400, {"error": "invalid numeric synthesis parameter"})
                return
            want_stream = bool(body.get("stream", False))

            if ENGINE is None:
                self._send_json(503, {"error": "TTS 引擎尚未加载"})
                return
            if want_stream:
                self.send_response(200)
                self.send_header("content-type", "application/x-ndjson; charset=utf-8")
                self.send_header("cache-control", "no-cache")
                self.end_headers()
                headers_sent = True
                t0 = time.perf_counter()
                q: "queue.Queue[object]" = queue.Queue(maxsize=4)
                stop_evt = threading.Event()
                sentinel = object()

                def _put(item):
                    while not stop_evt.is_set():
                        try:
                            q.put(item, timeout=0.2)
                            return True
                        except queue.Full:
                            continue
                    return False

                def _producer():
                    try:
                        for chunk in synth_stream(
                            text,
                            ref_path,
                            ref_text=ref_text,
                            speed=speed,
                            lang=lang,
                            n_timesteps=steps,
                            chunk_tokens=chunk_tokens,
                        ):
                            if stop_evt.is_set():
                                break
                            if not _put(("chunk", chunk)):
                                break
                        _put(("end", sentinel))
                    except Exception as pexc:
                        _put(("err", pexc))

                worker = threading.Thread(target=_producer, daemon=True)
                worker.start()
                try:
                    while True:
                        kind, payload = q.get()
                        if kind == "end":
                            break
                        if kind == "err":
                            raise payload
                        idx, sr, wav_bytes = payload
                        line = json.dumps({
                            "index": idx,
                            "sr": sr,
                            "elapsed_ms": int((time.perf_counter() - t0) * 1000),
                            "wav": base64.b64encode(wav_bytes).decode("ascii"),
                        }) + "\n"
                        self.wfile.write(line.encode("utf-8"))
                        self.wfile.flush()
                    self.wfile.write((json.dumps({"done": True}) + "\n").encode("utf-8"))
                    self.wfile.flush()
                finally:
                    stop_evt.set()
                    worker.join(timeout=2.0)
                return

            wav_bytes = synth_wav_bytes(text, ref_path, speed, lang, steps, ref_text=ref_text)
            self.send_response(200)
            self.send_header("content-type", "audio/wav")
            self.send_header("content-length", str(len(wav_bytes)))
            self.end_headers()
            headers_sent = True
            self.wfile.write(wav_bytes)
        except Exception as exc:
            sys.stderr.write(traceback.format_exc() + "\n")
            sys.stderr.flush()
            try:
                if headers_sent:
                    err_line = json.dumps({"error": str(exc)}, ensure_ascii=False) + "\n"
                    self.wfile.write(err_line.encode("utf-8"))
                    self.wfile.flush()
                else:
                    self._send_json(500, {"error": str(exc)})
            except Exception:
                pass
        finally:
            if ref_tmp is not None:
                try:
                    ref_tmp.close()
                except Exception:
                    pass
                try:
                    os.unlink(ref_tmp.name)
                except OSError:
                    pass


def main():
    global ASR_DIR
    p = argparse.ArgumentParser()
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=18931)
    p.add_argument("--model-dir", default="")
    p.add_argument("--asr-dir", default="")
    p.add_argument("--provider", default="dml", choices=["dml", "cuda", "cpu"])
    p.add_argument("--device-id", type=int, default=None)
    p.add_argument("--sample-rate", type=int, default=24000)
    args = p.parse_args()

    if not args.model_dir and not args.asr_dir:
        p.error("至少需要指定 --model-dir 或 --asr-dir")

    if args.asr_dir and os.path.isdir(args.asr_dir):
        ASR_DIR = args.asr_dir

    if args.host != "localhost":
        try:
            if not ipaddress.ip_address(args.host).is_loopback:
                p.error("--host 仅允许本机回环地址（127.0.0.1 / ::1 / localhost）")
        except ValueError:
            p.error(f"无效的 --host 地址：{args.host}")

    if args.model_dir:
        load_engine(args.model_dir, args.provider, args.device_id)
    srv = ThreadingHTTPServer((args.host, args.port), Handler)
    srv.daemon_threads = True
    sys.stderr.write(
        f"[tts-server] listening on http://{args.host}:{args.port} "
        f"(tts={ENGINE_KIND if args.model_dir else 'none'}, asr={'lazy' if ASR_DIR else 'none'}, "
        f"{ENGINE_INFO.get('active_providers')}, streaming={ENGINE_INFO.get('streaming')})\n"
    )
    sys.stderr.flush()
    srv.serve_forever()


if __name__ == "__main__":
    main()
