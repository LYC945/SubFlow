## 启动方式

### 方式一：用启动脚本
```bash
conda activate asr
source venv/bin/activate
bash scripts/start.sh
```

### 方式二：直接跑（不用脚本）
```bash
conda activate asr
source venv/bin/activate
LD_PRELOAD=/home/frank/miniforge3/pkgs/libstdcxx-15.2.0-h934c35e_18/lib/libstdc++.so.6 \
  venv/bin/uvicorn server.main:app --host 0.0.0.0 --port 8000
```

访问地址：https://odc1xxxm.tailc68d5c.ts.net/

## 注意事项

- **LD_PRELOAD 必须设**：NeMo/Parakeet 需要更新版的 libstdc++，不设会报错
- 如果 GPU 显存不够（RTX 2060 只有 6GB），在 `.env` 里设 `PARAKEET_DEVICE=cpu`
- 如果启动报 CUDA out of memory，先 `nvidia-smi` 查看旧进程，kill 掉再重启
- 如果端口被占，`lsof -i :8000` 找到旧进程 kill

## 快速语音优化（2026-03-25）

- Parakeet CTC → **TDT** (`parakeet-tdt-0.6b-v2`)：自带标点和大小写，用标点做智能断句
- `BUFFER_DURATION` — 缓冲窗口（默认 4s）
- `REFINE_AFTER_SEGMENTS` — 几个 segment 后触发 whisper 矫正（默认 3）
- `REFINE_MAX_SEGMENTS` — 强制矫正的最大 segment 数（默认 6）
- `REFINE_SILENCE_TAIL` — 检测静音的尾部窗口（默认 0.3s）
- `REFINE_SILENCE_THRESHOLD` — 静音 RMS 阈值（默认 0.012）
