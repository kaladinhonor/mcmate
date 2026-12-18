# Task 26 test harness: loads the TTS server module (no numpy / model needed) and reports, as JSON, how the
# service behaves when the local engine cannot load or fails, with and without the opt-in online fallback.
import importlib.util, json, sys

spec = importlib.util.spec_from_file_location("ttsserver", sys.argv[1])
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
m.log = lambda *a: None


class Edge:
    def __init__(self):
        self.calls = 0

    def sentezle(self, text, ses=None):
        self.calls += 1
        return [0.0], {"ilk_ses_ms": 1, "toplam_ms": 1}


class EmaOk:
    def __init__(self, threads):
        self.fail = False

    def sentezle(self, text):
        if self.fail:
            raise RuntimeError("synthetic synthesis failure")
        return [0.0], {"ilk_ses_ms": 1, "toplam_ms": 1}


def ema_broken(threads):
    raise RuntimeError("synthetic load failure")


def start(tercih, yedek, ema):
    edge = Edge()
    try:
        s = m.Servis(tercih, 1, edge_yedek=yedek, ema_yap=ema, edge_yap=lambda: edge)
    except SystemExit as e:
        return {"started": False, "exit": str(e)[:60], "edgeCalls": edge.calls}
    return {"started": True, "svc": s, "edge": edge}


def say(r, voice=None):
    try:
        _, motor, _ = r["svc"].sentezle("hello", voice)
        return motor
    except Exception as e:
        return "error:" + type(e).__name__


out = {}
r = start("auto", False, ema_broken)
out["loadFail_default"] = {"started": r["started"], "edgeCalls": r.get("edgeCalls", 0)}
r = start("auto", True, ema_broken)
out["loadFail_optIn"] = {"started": r["started"], "engine": say(r) if r["started"] else None}
r = start("auto", False, EmaOk)
ok = say(r)
r["svc"].ema.fail = True
after = say(r)
calls_after_failure = r["edge"].calls
out["synthFail_default"] = {"first": ok, "afterFailure": after, "edgeCallsAfterFailure": calls_after_failure, "explicitEdge": say(r, "edge"), "explicitVoice": say(r, "tr-TR-EmelNeural")}
out["synthFail_default"]["edgeCalls"] = r["edge"].calls
r = start("auto", True, EmaOk)
r["svc"].ema.fail = True
out["synthFail_optIn"] = {"afterFailure": say(r), "edgeCalls": r["edge"].calls}
r = start("edge", False, ema_broken)
out["explicitEdgeEngine"] = {"started": r["started"], "engine": say(r) if r["started"] else None}
out["envDefault"] = m.edge_yedek_acik({})
out["envOptIn"] = m.edge_yedek_acik({"MCMATE_TTS_EDGE_FALLBACK": "1"})
out["service"] = m.SERVIS_ADI
print(json.dumps(out))
