#!/usr/bin/env python3
"""
将 IndexTTS-2.5-ONNX 的高频热模型（gpt_prefill / gpt_step / cfm_estimator）转为 FP16，
生成独立副本 IndexTTS-2.5-ONNX-FP16（保留原 FP32 包不动），显存占用可再减半约 4 GB。
依赖：pip install onnx onnxconverter-common
"""
import argparse
import gc
import json
import os
import shutil
import sys
from datetime import datetime, timezone

ALL_FP16_TARGETS = {
    "gpt_prefill": os.path.join("gpt_prefill", "gpt_prefill.onnx"),
    "gpt_step": os.path.join("gpt_step", "gpt_step.onnx"),
    "cfm_estimator": os.path.join("cfm_estimator", "cfm_estimator.onnx"),
}


def link_or_copy(src: str, dst: str):
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    if os.path.exists(dst):
        return
    try:
        os.link(src, dst)
    except OSError:
        shutil.copy2(src, dst)


def convert_one(src_onnx: str, dst_onnx: str):
    import onnx
    from onnxruntime.transformers import float16

    print(f"[fp16] 转换 {src_onnx} -> {dst_onnx} ...", flush=True)
    os.makedirs(os.path.dirname(dst_onnx), exist_ok=True)
    data_name = os.path.basename(dst_onnx) + ".data"
    dst_data = os.path.join(os.path.dirname(dst_onnx), data_name)
    for old_f in (dst_onnx, dst_data):
        if os.path.exists(old_f):
            os.remove(old_f)

    # 先在不加载外部大权重的情况下做 shape inference，避开 2 GB protobuf 序列化限制
    model = onnx.load(src_onnx, load_external_data=False)
    model = onnx.shape_inference.infer_shapes(model)
    onnx.external_data_helper.load_external_data_for_model(model, os.path.dirname(src_onnx))
    model_fp16 = float16.convert_float_to_float16(
        model,
        keep_io_types=True,
        disable_shape_infer=True,
    )
    del model
    gc.collect()

    # 清空 infer_shapes 残留的旧 FP32 value_info，避免 Cast 输出类型冲突
    del model_fp16.graph.value_info[:]

    onnx.save_model(
        model_fp16,
        dst_onnx,
        save_as_external_data=True,
        all_tensors_to_one_file=True,
        location=data_name,
        size_threshold=1024,
        convert_attribute=False,
    )
    del model_fp16
    gc.collect()
    print(f"[fp16] 完成 {dst_onnx}", flush=True)


def main():
    p = argparse.ArgumentParser()
    data_root = os.environ.get("DSH_DATA_ROOT", os.getcwd())
    p.add_argument("--src", default=os.path.join(data_root, "Mods", "TTS", "IndexTTS-2.5-ONNX"))
    p.add_argument("--dst", default=os.path.join(data_root, "Mods", "TTS", "IndexTTS-2.5-ONNX-FP16"))
    p.add_argument(
        "--targets",
        nargs="+",
        default=["gpt_prefill", "gpt_step"],
        choices=list(ALL_FP16_TARGETS.keys()),
        help="要转换为 FP16 的热子模型名称（cfm_estimator 默认保留 FP32 以防去噪数值溢出）",
    )
    args = p.parse_args()

    if not os.path.isdir(args.src):
        sys.exit(f"源目录不存在: {args.src}")
    os.makedirs(args.dst, exist_ok=True)

    selected_rel = {ALL_FP16_TARGETS[name] for name in args.targets}
    selected_dirs = {os.path.dirname(rel) for rel in selected_rel}

    for name in args.targets:
        rel = ALL_FP16_TARGETS[name]
        src_onnx = os.path.join(args.src, rel)
        dst_onnx = os.path.join(args.dst, rel)
        if os.path.exists(src_onnx):
            convert_one(src_onnx, dst_onnx)

    for root, _dirs, files in os.walk(args.src):
        for fn in files:
            src_f = os.path.join(root, fn)
            rel_f = os.path.relpath(src_f, args.src)
            rel_dir = os.path.dirname(rel_f)
            if fn == "manifest.json":
                continue
            if rel_dir in selected_dirs and (fn.endswith(".onnx") or fn.endswith(".data")):
                continue
            link_or_copy(src_f, os.path.join(args.dst, rel_f))

    manifest = {
        "name": "IndexTTS-2.5 ONNX FP16",
        "family": "indextts2",
        "cloneSupported": True,
        "languages": ["zh", "en", "ja"],
        "precision": "fp16-hybrid",
        "sampleRate": 22050,
        "updatedAt": datetime.now(timezone.utc).isoformat(),
    }
    with open(os.path.join(args.dst, "manifest.json"), "w", encoding="utf-8") as f:
        json.dump(manifest, f, ensure_ascii=False, indent=2)
    print(f"[fp16] 全部完成: {args.dst}", flush=True)


if __name__ == "__main__":
    main()
