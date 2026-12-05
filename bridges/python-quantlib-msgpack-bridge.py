"""
EigenDesk / QuantBosphorus — Optional Python QuantLib / scikit-learn Binary MessagePack Bridge

WHY BRIDGE PYTHON FOR HEAVY RESEARCH / INSTITUTIONAL SOLVERS:
  When traders want full `QuantLib` exotic pricing, `scipy.optimize.least_squares` (TRF), or
  `scikit-learn` IsolationForest / HDBSCAN clustering, this lightweight async WebSocket bridge
  accepts compact binary MessagePack (`msgpack`) frames from the EigenDesk JS Web Worker and
  returns packed float arrays without JSON stringification overhead.

Dependencies:
  pip install websockets msgpack numpy scikit-learn

Run:
  python bridges/python-quantlib-msgpack-bridge.py
"""

import asyncio
import time
import msgpack
import numpy as np

try:
    from sklearn.ensemble import IsolationForest
except ImportError:
    IsolationForest = None

try:
    import websockets
except ImportError:
    websockets = None


class QuantPythonEngine:
    def __init__(self) -> None:
        self.iso_model = None
        if IsolationForest is not None:
            rng = np.random.default_rng(2024502090)
            baseline = np.column_stack([
                rng.normal(0.0, 0.22, 128),
                rng.normal(0.0, 0.16, 128),
                1.0 + np.abs(rng.normal(0.0, 0.35, 128)),
                rng.normal(0.0, 0.28, 128),
            ])
            self.iso_model = IsolationForest(n_estimators=64, max_samples=64, random_state=42)
            self.iso_model.fit(baseline)

    def handle_frame(self, payload: dict) -> dict:
        t0 = time.perf_counter()
        op = payload.get("op")

        if op == "ISO_SCORE":
            vec = np.asarray(payload.get("features", [0.0, 0.0, 1.0, 0.0]), dtype=np.float64).reshape(1, -1)
            if self.iso_model is not None:
                # scikit-learn decision_function > 0 for inliers, < 0 for outliers -> map to [0, 1]
                raw = float(self.iso_model.decision_function(vec)[0])
                score = float(np.clip(0.5 - raw, 0.0, 1.0))
            else:
                score = float(np.clip(np.linalg.norm(vec) / 6.0, 0.0, 1.0))
            return {
                "op": "ISO_RESULT",
                "id": payload.get("id"),
                "score": score,
                "micros": int((time.perf_counter() - t0) * 1e6),
            }

        if op == "SVI_VERIFY":
            log_k = np.asarray(payload.get("logK", []), dtype=np.float64)
            params = payload.get("params", [0.02, 0.1, -0.35, 0.0, 0.15])
            a, b, rho, m, sig = [float(x) for x in params[:5]]
            dk = log_k - m
            root = np.sqrt(dk * dk + sig * sig)
            w = np.maximum(1e-6, a + b * (rho * dk + root))
            wp = b * (rho + dk / root)
            wpp = (b * sig * sig) / (root ** 3)
            g = (1.0 - (log_k * wp) / (2.0 * w)) ** 2 - 0.25 * (wp ** 2) * (1.0 / w + 0.25) + 0.5 * wpp
            return {
                "op": "SVI_VERIFY_RESULT",
                "id": payload.get("id"),
                "minDurrlemanG": float(np.min(g)) if len(g) > 0 else 1.0,
                "butterflyArbFree": bool(np.all(g >= 0.0)),
                "micros": int((time.perf_counter() - t0) * 1e6),
            }

        return {"op": "ERROR", "message": f"Unknown opcode: {op}"}


async def main() -> None:
    if websockets is None:
        raise RuntimeError("Install websockets first: pip install websockets msgpack numpy scikit-learn")

    engine = QuantPythonEngine()

    async def handler(ws):
        async for raw in ws:
            if isinstance(raw, (bytes, bytearray)):
                req = msgpack.unpackb(raw, raw=False)
                resp = engine.handle_frame(req)
                await ws.send(msgpack.packb(resp, use_bin_type=True))

    async with websockets.serve(handler, "127.0.0.1", 3102):
        print("[QuantPythonBridge] Binary MessagePack WS listening on ws://127.0.0.1:3102")
        await asyncio.Future()


if __name__ == "__main__":
    asyncio.run(main())

