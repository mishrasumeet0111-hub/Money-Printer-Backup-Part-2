"""
Whisper Large V3 transcription API
Endpoints:
  POST /transcribe        — general audio (Nova voice commands, voice notes)
  POST /transcribe-call   — Retell call recording URL
  POST /transcribe-upload — website voice widget audio blob
GET  /health              — liveness check
"""
import os, tempfile, httpx, asyncio
from fastapi import FastAPI, File, UploadFile, HTTPException, Header
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from faster_whisper import WhisperModel

API_KEY = os.environ.get("API_KEY", "")

app = FastAPI(title="Money Printer Whisper API")
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])

# Load model once at startup — stays in GPU memory
print("[Whisper] Loading Large V3 model on GPU...")
model = WhisperModel("large-v3", device="cuda", compute_type="float16")
print("[Whisper] Model loaded and ready.")


def check_key(x_api_key: str = ""):
    if API_KEY and x_api_key != API_KEY:
        raise HTTPException(status_code=401, detail="Unauthorized")


def transcribe_file(path: str, language: str = None) -> dict:
    """Core transcription — returns text + detected language."""
    kwargs = {}
    if language:
        kwargs["language"] = language
    segments, info = model.transcribe(path, beam_size=5, **kwargs)
    text = " ".join(s.text.strip() for s in segments).strip()
    return {
        "text":     text,
        "language": info.language,
        "language_probability": round(info.language_probability, 3),
    }


@app.get("/health")
def health():
    return {"status": "ok", "model": "whisper-large-v3", "device": "cuda"}


@app.post("/transcribe")
async def transcribe(
    file: UploadFile = File(...),
    language: str = None,
    x_api_key: str = Header(default=""),
):
    """General audio upload — used by Nova voice commands and voice notes."""
    check_key(x_api_key)
    suffix = os.path.splitext(file.filename or ".webm")[1] or ".webm"
    with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as tmp:
        tmp.write(await file.read())
        tmp_path = tmp.name
    try:
        result = transcribe_file(tmp_path, language)
        return result
    finally:
        os.unlink(tmp_path)


class CallTranscribeRequest(BaseModel):
    recording_url: str
    call_id: str
    language: str = None


@app.post("/transcribe-call")
async def transcribe_call(req: CallTranscribeRequest, x_api_key: str = Header(default="")):
    """Download a Retell call recording and transcribe it."""
    check_key(x_api_key)
    async with httpx.AsyncClient(timeout=120) as client:
        resp = await client.get(req.recording_url)
        if resp.status_code != 200:
            raise HTTPException(500, f"Could not download recording: {resp.status_code}")
        audio_bytes = resp.content

    with tempfile.NamedTemporaryFile(suffix=".mp3", delete=False) as tmp:
        tmp.write(audio_bytes)
        tmp_path = tmp.name
    try:
        result = transcribe_file(tmp_path, req.language)
        result["call_id"] = req.call_id
        return result
    finally:
        os.unlink(tmp_path)


@app.post("/transcribe-upload")
async def transcribe_upload(
    file: UploadFile = File(...),
    x_api_key: str = Header(default=""),
):
    """Website voice widget — homeowner records a message, we transcribe it."""
    check_key(x_api_key)
    suffix = os.path.splitext(file.filename or ".webm")[1] or ".webm"
    with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as tmp:
        tmp.write(await file.read())
        tmp_path = tmp.name
    try:
        return transcribe_file(tmp_path)
    finally:
        os.unlink(tmp_path)


if __name__ == "__main__":
    import uvicorn
    port = int(os.environ.get("WHISPER_PORT", 8001))
    uvicorn.run(app, host="0.0.0.0", port=port, log_level="info")
