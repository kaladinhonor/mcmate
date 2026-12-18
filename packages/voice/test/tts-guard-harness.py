# Görev 20 A14(3) test koşumluğu: sahte servisle ses/tts/sunucu.py işleyicisi (numpy/model gerekmez). Yalnız 127.0.0.1.
import sys, threading, time, importlib.util
from http.server import ThreadingHTTPServer
spec = importlib.util.spec_from_file_location("sunucu", sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
m.pcm16_wav = lambda a: b"RIFFfake"
class Sahte:
    motor = "sahte"; ema_hata = None
    def sentezle(self, text, voice):
        if text == "yavas": time.sleep(1.0)
        return [0.0] * 480, "sahte", {"ilk_ses_ms": 1, "toplam_ms": 1}
h = ThreadingHTTPServer(("127.0.0.1", 0), m.isleyici_yap(Sahte()))
print(h.server_address[1], flush=True)
h.serve_forever()
