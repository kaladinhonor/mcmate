"""mc-ai TTS servisi: 127.0.0.1:47813

POST /tts  {"text": "...", "voice": "<opsiyonel>"}  -> audio/wav (PCM 16-bit, mono, 48000 Hz)
GET  /health                                       -> {"ok": true, "engine": "ema|edge"}

Motor: EMA Lightning (yerel, CPU).
edge-tts is an ONLINE Microsoft service: the reply text leaves this machine. It is used only when it is chosen
explicitly (--motor edge, or a request with voice "edge" / "tr-TR-...Neural"). When the local engine cannot load or
fails, the server reports an error (the bridge then answers in text) instead of silently sending the text online.
Old behaviour (automatic edge fallback): environment MCMATE_TTS_EDGE_FALLBACK=1 or --edge-yedek.
voice: "ema" | "edge" | "tr-TR-EmelNeural" | "tr-TR-AhmetNeural" (boşsa varsayılan motor).
Gizlilik: metin loglanmaz; yalnız karakter sayısı ve süreler.
"""
import argparse
import asyncio
import io
import json
import os
import sys
import threading
import time
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

KOK = Path(__file__).resolve().parent
MODEL_KOK = KOK.parent / "modeller"
# Models and caches stay under the voice package folder (not in the user's home directory).
os.environ.setdefault("HF_HOME", str(MODEL_KOK / "hf"))
os.environ.setdefault("XDG_CACHE_HOME", str(MODEL_KOK / "cache"))
os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")

RATE = 48000
MAX_KARAKTER = 1000
EDGE_SESLER = {"tr-TR-EmelNeural", "tr-TR-AhmetNeural"}
EDGE_VARSAYILAN = "tr-TR-EmelNeural"
SERVIS_ADI = "mcmate-tts"  # /health identity; the bridge only sends text to a service that reports it


def edge_yedek_acik(env=None):
    """Automatic online (edge-tts) fallback is opt-in: MCMATE_TTS_EDGE_FALLBACK=1."""
    return (os.environ if env is None else env).get("MCMATE_TTS_EDGE_FALLBACK", "").strip() == "1"


def log(*a):
    print(time.strftime("%H:%M:%S"), "[tts]", *a, flush=True)


def pcm16_wav(samples, rate=RATE):
    import numpy as np
    x = np.clip(np.asarray(samples, dtype=np.float32), -1.0, 1.0)
    pcm = (x * 32767.0).astype("<i2").tobytes()
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(pcm)
    return buf.getvalue()


def yeniden_ornekle(x, src, dst):
    """FFT tabanlı yeniden örnekleme (scipy gerektirmez); edge 24k -> 48k için yeterli."""
    import numpy as np
    if src == dst or len(x) == 0:
        return x.astype(np.float32)
    n_out = int(round(len(x) * dst / src))
    X = np.fft.rfft(x.astype(np.float64))
    n_bins = n_out // 2 + 1
    Y = np.zeros(n_bins, dtype=np.complex128)
    m = min(len(X), n_bins)
    Y[:m] = X[:m]
    y = np.fft.irfft(Y, n=n_out) * (n_out / len(x))
    return y.astype(np.float32)


class EmaMotor:
    ad = "ema"

    def __init__(self, threads):
        import torch
        torch.set_num_threads(threads)
        try:
            torch.set_num_interop_threads(1)
        except RuntimeError:
            pass
        from ema_lightning import EMA
        t0 = time.perf_counter()
        self.tts = EMA(device="cpu")
        # CPU'da batch ölçüm turunu (yavaş) atla: tek kullanıcı için 1 yeterli.
        self.tts._batch_size = 1
        self.kilit = threading.Lock()
        self.yukleme_ms = (time.perf_counter() - t0) * 1000
        # Isınma: ilk çağrıdaki tembel ilklemeleri öde.
        t1 = time.perf_counter()
        self.sentezle("Hazırım.")
        self.isinma_ms = (time.perf_counter() - t1) * 1000

    def sentezle(self, text):
        import numpy as np
        with self.kilit:
            t0 = time.perf_counter()
            ilk = None
            parcalar = []
            for parca in self.tts.stream(text, sample_rate=RATE):
                if ilk is None:
                    ilk = (time.perf_counter() - t0) * 1000
                parcalar.append(parca)
            toplam = (time.perf_counter() - t0) * 1000
        audio = np.concatenate(parcalar) if parcalar else np.zeros(0, np.float32)
        return audio, {"ilk_ses_ms": round(ilk or toplam, 1), "toplam_ms": round(toplam, 1)}


class EdgeMotor:
    ad = "edge"

    def __init__(self, ses=EDGE_VARSAYILAN):
        import edge_tts  # noqa: F401  (kurulu mu kontrolü)
        import soundfile  # noqa: F401
        self.ses = ses

    def sentezle(self, text, ses=None):
        import edge_tts
        import numpy as np
        import soundfile as sf

        async def al():
            c = edge_tts.Communicate(text, ses or self.ses)
            veri = bytearray()
            ilk = None
            t0 = time.perf_counter()
            async for parca in c.stream():
                if parca.get("type") == "audio":
                    if ilk is None:
                        ilk = (time.perf_counter() - t0) * 1000
                    veri.extend(parca["data"])
            return bytes(veri), ilk

        t0 = time.perf_counter()
        mp3, ilk = asyncio.run(al())
        if not mp3:
            raise RuntimeError("edge-tts boş ses döndü")
        x, sr = sf.read(io.BytesIO(mp3), dtype="float32")
        if x.ndim > 1:
            x = x.mean(axis=1)
        audio = yeniden_ornekle(x, sr, RATE)
        toplam = (time.perf_counter() - t0) * 1000
        return audio, {"ilk_ses_ms": round(ilk or toplam, 1), "toplam_ms": round(toplam, 1)}


class Servis:
    def __init__(self, motor_tercihi, threads, edge_yedek=None, ema_yap=None, edge_yap=None):
        """edge_yedek: automatic online fallback (None: MCMATE_TTS_EDGE_FALLBACK). ema_yap / edge_yap: test seams."""
        self.ema = None
        self.edge = None
        self.ema_hata = None
        self.tercih = motor_tercihi
        self.edge_yedek = edge_yedek_acik() if edge_yedek is None else bool(edge_yedek)
        if motor_tercihi in ("auto", "ema"):
            try:
                self.ema = (ema_yap or EmaMotor)(threads)
                log(f"EMA yüklendi ({getattr(self.ema, 'yukleme_ms', 0):.0f} ms, ısınma {getattr(self.ema, 'isinma_ms', 0):.0f} ms)")
            except Exception as e:  # install / load error
                self.ema_hata = f"{type(e).__name__}: {e}"
                if self.edge_yedek:
                    log("EMA yüklenemedi, edge yedeğine geçiliyor (MCMATE_TTS_EDGE_FALLBACK=1):", self.ema_hata[:300])
                else:
                    log("EMA yüklenemedi:", self.ema_hata[:300])
        try:
            self.edge = (edge_yap or EdgeMotor)()
        except Exception as e:
            log("edge-tts kullanılamıyor:", e)
        if self.ema is None and not (self.edge is not None and (motor_tercihi == "edge" or self.edge_yedek)):
            # No local engine and the online engine was not chosen: refuse to start rather than send text online.
            raise SystemExit(
                "Local TTS engine could not be loaded"
                + (f" ({self.ema_hata[:200]})" if self.ema_hata else "")
                + ". The online edge-tts engine is not used automatically; choose it with --motor edge or allow the"
                + " fallback with MCMATE_TTS_EDGE_FALLBACK=1."
            )

    @property
    def motor(self):
        return "ema" if self.ema else "edge"

    def sentezle(self, text, voice=None):
        edge_ses = voice if voice in EDGE_SESLER else None
        edge_secildi = voice == "edge" or edge_ses is not None or self.tercih == "edge"  # explicit choice
        ema_iste = self.ema is not None and voice in (None, "", "ema")
        if ema_iste:
            try:
                audio, olcum = self.ema.sentezle(text)
                return audio, "ema", olcum
            except Exception as e:
                if not self.edge_yedek:
                    log("EMA sentez hatası (online yedek kapalı):", f"{type(e).__name__}: {str(e)[:200]}")
                    raise
                log("EMA sentez hatası, edge yedeği (MCMATE_TTS_EDGE_FALLBACK=1):", f"{type(e).__name__}: {str(e)[:200]}")
        elif not edge_secildi and not self.edge_yedek:
            raise RuntimeError("local TTS engine is not available and the online fallback is off")
        if self.edge is None:
            raise RuntimeError("edge-tts yok ve EMA başarısız")
        audio, olcum = self.edge.sentezle(text, edge_ses)
        return audio, "edge", olcum


EszamanliSinir = 2      # aynı anda en çok bu kadar /tts isteği bekler/çalışır; fazlası 503 (Görev 20 A14(3))
SOKET_ZAMAN_ASIMI = 10  # sn; yarım gönderilen istek iş parçacığını sonsuza dek tutmasın


def istek_reddi(basliklar, port):
    """Tarayıcıdan (CSRF / DNS rebinding) gelen istekleri ayıklar. Reddedilirse (kod, ileti), değilse None."""
    host = (basliklar.get("Host") or "").strip().lower()
    if host not in (f"127.0.0.1:{port}", f"localhost:{port}", f"[::1]:{port}"):
        return 403, "geçersiz Host"
    if basliklar.get("Origin") is not None:
        return 403, "Origin başlığı kabul edilmez"
    tur = (basliklar.get("Content-Type") or "").split(";")[0].strip().lower()
    if tur != "application/json":
        return 415, "Content-Type application/json olmalı"
    return None


def isleyici_yap(servis):
    kapasite = threading.BoundedSemaphore(EszamanliSinir)

    class Isleyici(BaseHTTPRequestHandler):
        server_version = "mcai-tts/0.1"

        def setup(self):
            super().setup()
            self.request.settimeout(SOKET_ZAMAN_ASIMI)

        def log_message(self, fmt, *args):  # varsayılan erişim logunu kapat
            pass

        def _json(self, kod, govde):
            b = json.dumps(govde, ensure_ascii=False).encode("utf-8")
            self.send_response(kod)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(b)))
            self.end_headers()
            self.wfile.write(b)

        def do_GET(self):
            if self.path.split("?")[0] == "/health":
                g = {"ok": True, "service": SERVIS_ADI, "engine": servis.motor, "edgeFallback": bool(getattr(servis, "edge_yedek", False))}
                if getattr(servis, "ema_hata", None):
                    g["emaHata"] = servis.ema_hata[:200]
                return self._json(200, g)
            self._json(404, {"ok": False, "error": "bulunamadı"})

        def do_POST(self):
            if self.path.split("?")[0] != "/tts":
                return self._json(404, {"ok": False, "error": "bulunamadı"})
            red = istek_reddi(self.headers, self.server.server_address[1])
            if red:
                return self._json(red[0], {"ok": False, "error": red[1]})
            if not kapasite.acquire(blocking=False):
                return self._json(503, {"ok": False, "error": "meşgul"})
            try:
                return self._tts()
            finally:
                kapasite.release()

        def _tts(self):
            try:
                n = int(self.headers.get("Content-Length") or 0)
                if n <= 0 or n > 64 * 1024:
                    return self._json(400, {"ok": False, "error": "gövde boş ya da çok büyük"})
                govde = json.loads(self.rfile.read(n).decode("utf-8"))
                text = str(govde.get("text") or "").strip()
                voice = govde.get("voice")
            except Exception:
                return self._json(400, {"ok": False, "error": "geçersiz JSON"})
            if not text:
                return self._json(400, {"ok": False, "error": "text boş"})
            text = text[:MAX_KARAKTER]
            try:
                audio, motor, olcum = servis.sentezle(text, voice)
            except Exception as e:
                log("sentez başarısız:", type(e).__name__)
                return self._json(500, {"ok": False, "error": f"sentez başarısız: {type(e).__name__}"})
            wav = pcm16_wav(audio)
            sure = len(audio) / RATE
            log(f"{motor}: {len(text)} karakter -> {sure:.2f} sn ses, ilk {olcum['ilk_ses_ms']} ms, toplam {olcum['toplam_ms']} ms")
            self.send_response(200)
            self.send_header("Content-Type", "audio/wav")
            self.send_header("Content-Length", str(len(wav)))
            self.send_header("X-Motor", motor)
            self.send_header("X-Ilk-Ses-Ms", str(olcum["ilk_ses_ms"]))
            self.send_header("X-Sentez-Ms", str(olcum["toplam_ms"]))
            self.end_headers()
            self.wfile.write(wav)

    return Isleyici


def ebeveyn_bekcisi(pid):
    """Ebeveyn süreç kapanınca TTS'i kapatır (Windows: süreç tanıtıcısını bekler; POSIX: getppid değişimi)."""
    try:
        if os.name == "nt":
            import ctypes
            k32 = ctypes.windll.kernel32
            h = k32.OpenProcess(0x00100000, False, pid)  # SYNCHRONIZE
            if not h:
                log(f"ebeveyn süreç {pid} açılamadı; ebeveyn takibi yok")
                return
            k32.WaitForSingleObject(h, 0xFFFFFFFF)
        else:
            while os.getppid() == pid:
                time.sleep(2)
    except Exception as e:
        log("ebeveyn takibi hatası:", type(e).__name__)
        return
    log("ebeveyn süreç kapandı; TTS kapanıyor")
    os._exit(0)


def main():
    ap = argparse.ArgumentParser(description="mc-ai TTS servisi")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=47813)
    ap.add_argument("--motor", choices=["auto", "ema", "edge"], default="auto")
    ap.add_argument("--threads", type=int, default=2)
    ap.add_argument("--edge-yedek", action="store_true", help="allow the automatic online edge-tts fallback (same as MCMATE_TTS_EDGE_FALLBACK=1)")
    # Görev 22 A: ses köprüsü TTS'i alt süreç olarak açınca kendi PID'ini verir; köprü ölürse TTS de kapanır (yetim süreç
    # 47813'ü tutmasın). stdin borusu kullanılmaz: Windows'ta stdin'de bloklu okuma başka iş parçacıklarının konsol/tanıtıcı
    # çağrılarını kilitleyip EMA yüklemesini durdurdu (G22 ölçümü).
    ap.add_argument("--ebeveyn-pid", type=int, default=0, help="bu PID'li süreç kapanınca çık")
    a = ap.parse_args()
    if a.ebeveyn_pid > 0:
        threading.Thread(target=ebeveyn_bekcisi, args=(a.ebeveyn_pid,), daemon=True).start()
    for akim in (sys.stdout, sys.stderr):  # Windows konsol/pipe kod sayfasında Türkçe harf hatası olmasın
        try:
            akim.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
    if a.host not in ("127.0.0.1", "localhost"):
        sys.exit("Yalnız 127.0.0.1 dinlenir")
    servis = Servis(a.motor, max(1, min(2, a.threads)), edge_yedek=True if a.edge_yedek else None)
    httpd = ThreadingHTTPServer((a.host, a.port), isleyici_yap(servis))
    log(f"dinleniyor http://{a.host}:{a.port} motor={servis.motor} pid={os.getpid()}")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
