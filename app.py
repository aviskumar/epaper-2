import socket
from collections import OrderedDict
from contextlib import asynccontextmanager, suppress
from pathlib import Path
from typing import Dict, Any, Tuple, Optional

import aiohttp
import aiofiles
import img2pdf
from fastapi import FastAPI, BackgroundTasks, HTTPException
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from fastapi.middleware.gzip import GZipMiddleware

import shutil
import asyncio
import ipaddress
import tempfile
import time
import re
import urllib.parse

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
FRONTEND_INDEX = BASE_DIR / "frontend" / "index.html"

CHUNK_SIZE = 8192
CACHE_TTL = 1800  # 30 minutes
CACHE_MAX_ENTRIES = 200
CACHE_SWEEP_INTERVAL = 600  # 10 minutes
DATE_STR_RE = re.compile(r"^\d{8}$")


# ============================================================
# BOUNDED CACHE
# ============================================================
class TTLCache:

    def __init__(self, maxsize: int = CACHE_MAX_ENTRIES, ttl: float = CACHE_TTL):
        self.maxsize = maxsize
        self.ttl = ttl
        self._store: "OrderedDict[str, Dict[str, Any]]" = OrderedDict()
        self._locks: Dict[str, asyncio.Lock] = {}

    def get(self, key: str) -> Any:
        entry = self._store.get(key)
        if entry is None:
            return None
        if time.time() - entry["timestamp"] >= self.ttl:
            self._store.pop(key, None)
            return None
        self._store.move_to_end(key)
        return entry["data"]

    def set(self, key: str, data: Any) -> None:
        self._store[key] = {"timestamp": time.time(), "data": data}
        self._store.move_to_end(key)
        while len(self._store) > self.maxsize:
            self._store.popitem(last=False)

    def sweep_expired(self) -> int:
        """Actively evict expired entries. Called periodically from a
        background task started in the FastAPI lifespan, rather than
        relying purely on lazy eviction at read time."""
        now = time.time()
        expired = [k for k, v in self._store.items() if now - v["timestamp"] >= self.ttl]
        for k in expired:
            self._store.pop(k, None)
        for k in [k for k in self._locks if k not in self._store]:
            if not self._locks[k].locked():
                self._locks.pop(k, None)
        return len(expired)

    def lock_for(self, key: str) -> asyncio.Lock:
        """OPTIMIZATION: per-key lock so N concurrent requests for the same
        not-yet-cached key coalesce into a single upstream fetch instead of
        each independently hammering the upstream site (cache stampede)."""
        lock = self._locks.get(key)
        if lock is None:
            lock = asyncio.Lock()
            self._locks[key] = lock
        return lock


TR_CACHE = TTLCache()
ODISHA_CACHE = TTLCache(maxsize=1000)

_http_session: Optional[aiohttp.ClientSession] = None


def get_http_session() -> aiohttp.ClientSession:
    if _http_session is None:
        raise RuntimeError("HTTP session not initialized (app lifespan did not run).")
    return _http_session


async def _periodic_cache_sweep() -> None:
    while True:
        await asyncio.sleep(CACHE_SWEEP_INTERVAL)
        try:
            TR_CACHE.sweep_expired()
            ODISHA_CACHE.sweep_expired()
        except Exception as e:
            print(f"[cache-sweep] error: {e}")


@asynccontextmanager
async def lifespan(app: FastAPI):
    global _http_session
    timeout = aiohttp.ClientTimeout(total=30, connect=10)
    connector = aiohttp.TCPConnector(limit=50, ttl_dns_cache=300)
    _http_session = aiohttp.ClientSession(timeout=timeout, connector=connector)
    sweep_task = asyncio.create_task(_periodic_cache_sweep())
    try:
        yield
    finally:
        sweep_task.cancel()
        with suppress(asyncio.CancelledError):
            await sweep_task
        await _http_session.close()
        _http_session = None


app = FastAPI(lifespan=lifespan)
app.add_middleware(GZipMiddleware, minimum_size=1000)
app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")

@app.middleware("http")
async def add_cache_control_header(request, call_next):
    response = await call_next(request)
    if request.url.path.startswith("/static/"):
        response.headers["Cache-Control"] = "public, max-age=86400"
    return response


# --- SHARED HELPERS ---
def cleanup_temp_directory(directory_path: str) -> None:
    shutil.rmtree(directory_path, ignore_errors=True)


def _validate_date_str(date_str: str) -> None:
    if not DATE_STR_RE.fullmatch(date_str):
        raise HTTPException(status_code=400, detail="date_str must be an 8-digit YYYYMMDD value.")


async def _is_safe_upstream_url(url: str) -> bool:
    try:
        parsed = urllib.parse.urlparse(url)
    except ValueError:
        return False
    if parsed.scheme not in ("http", "https"):
        return False
    host = parsed.hostname
    if not host:
        return False
    if host.lower() == "localhost":
        return False
    try:
        loop = asyncio.get_running_loop()
        addr_info = await loop.getaddrinfo(host, None)
        for _, _, _, _, sockaddr in addr_info:
            ip = ipaddress.ip_address(sockaddr[0])
            if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast:
                return False
    except (socket.gaierror, ValueError):
        return False
    return True


async def shared_compile_images_to_pdf(
    urls: list[str],
    filename_prefix: str,
    background_tasks: BackgroundTasks,
    headers: dict
) -> FileResponse:
    temp_dir_path = tempfile.mkdtemp(prefix="compile_")
    temp_dir = Path(temp_dir_path)
    final_pdf_path = temp_dir / f"{filename_prefix}.pdf"

    try:
        session = get_http_session()
        semaphore = asyncio.Semaphore(10)

        async def download_one(idx: int, url: str):
            async with semaphore:
                if not await _is_safe_upstream_url(url):
                    return (idx, None)
                try:
                    async with session.get(url, headers=headers) as res:
                        if res.status == 200:
                            path = temp_dir / f"{idx}.jpg"
                            async with aiofiles.open(path, 'wb') as f:
                                async for chunk in res.content.iter_chunked(CHUNK_SIZE):
                                    await f.write(chunk)
                            return (idx, path)
                except Exception:
                    pass
                return (idx, None)

        tasks = [download_one(i, url) for i, url in enumerate(urls)]
        results = await asyncio.gather(*tasks)
        temp_files = [path for _, path in sorted(results, key=lambda x: x[0]) if path]

        if not temp_files:
            raise HTTPException(status_code=502, detail="No pages could be downloaded to compile a PDF.")
        def _compile():
            with open(final_pdf_path, "wb") as out:
                img2pdf.convert([str(f) for f in temp_files], outputstream=out)

        await asyncio.to_thread(_compile)

    except HTTPException:
        await asyncio.to_thread(cleanup_temp_directory, temp_dir_path)
        raise
    except Exception as e:
        await asyncio.to_thread(cleanup_temp_directory, temp_dir_path)
        raise HTTPException(status_code=500, detail=f"PDF compilation failed: {e}")
    background_tasks.add_task(cleanup_temp_directory, temp_dir_path)
    response_headers = {"Content-Disposition": f'attachment; filename="{final_pdf_path.name}"'}
    return FileResponse(
        path=final_pdf_path,
        media_type="application/pdf",
        headers=response_headers,
    )

# --- TRADINGREF CONFIGURATION & HELPERS ---
TR_ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789/"
TR_REVERSED = TR_ALPHABET[::-1]
TR_TRANSLATE_TABLE = str.maketrans(TR_ALPHABET, TR_REVERSED)

TR_HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
    'Origin': 'https://www.tradingref.com',
    'Referer': 'https://www.tradingref.com/',
    'Accept': '*/*'
}

async def get_tr_index(date_str: str) -> dict:
    cached = TR_CACHE.get(date_str)
    if cached is not None:
        return cached
    async with TR_CACHE.lock_for(date_str):
        cached = TR_CACHE.get(date_str)
        if cached is not None:
            return cached

        url = f"https://data.tradingref.com/{date_str}.json"
        session = get_http_session()
        async with session.get(url, headers=TR_HEADERS) as response:
            if response.status != 200:
                raise HTTPException(status_code=404, detail="Index not available.")
            data = await response.json(content_type=None)
            TR_CACHE.set(date_str, data)
            return data

def parse_payload(data: dict, lang: str, paper: str, city: str) -> Tuple[str, str, str]:
    lang_data = data.get(lang) or {}
    paper_data = lang_data.get(paper) or {}
    encoded_payload = paper_data.get(city)
    if not encoded_payload:
        raise HTTPException(status_code=404, detail="Paper not found.")
        
    if "q!" in encoded_payload:
        decoded = encoded_payload
    else:
        decoded = encoded_payload.translate(TR_TRANSLATE_TABLE)
        
    try:
        parts = decoded.split("q!")
        return parts[0], parts[1].rstrip("/"), parts[2]
    except Exception:
        raise HTTPException(status_code=502, detail="Malformed upstream payload")

# --- ODISHA POST CONFIGURATION & HELPERS ---
ODISHA_HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
    'Accept': '*/*'
}

async def get_odisha_homepage_data(date_str: str = None) -> Tuple[int, str]:
    if date_str:
        # Expected date_str format: YYYYMMDD
        date_str_formatted = f"{date_str[:4]}-{date_str[4:6]}-{date_str[6:]}"
        url = f"https://odishapostepaper.com/archive/{date_str_formatted}"
        cache_key = f"homepage_{date_str}"
    else:
        url = "https://odishapostepaper.com/"
        cache_key = "homepage"

    cached = ODISHA_CACHE.get(cache_key)
    if cached is not None:
        return cached["edition_id"], cached["alias"]

    async with ODISHA_CACHE.lock_for(cache_key):
        cached = ODISHA_CACHE.get(cache_key)
        if cached is not None:
            return cached["edition_id"], cached["alias"]

        session = get_http_session()
        async with session.get(url, headers=ODISHA_HEADERS) as response:
            if response.status != 200:
                raise HTTPException(status_code=404, detail="Odisha Post edition not available.")
            html = await response.text()

            match = re.search(r'/edition/(\d+)/([^/"\']+)', html)
            if not match:
                raise HTTPException(status_code=404, detail="Could not find latest Odisha Post edition.")

            edition_id = int(match.group(1))
            alias = match.group(2).replace('/page/1', '')

            ODISHA_CACHE.set(cache_key, {"edition_id": edition_id, "alias": alias})
            return edition_id, alias

async def get_odisha_page_images(edition_id: int, alias: str) -> list[Dict[str, Any]]:
    cache_key = f"pages_{edition_id}_{alias}"
    cached = ODISHA_CACHE.get(cache_key)
    if cached is not None:
        return cached

    async with ODISHA_CACHE.lock_for(cache_key):
        cached = ODISHA_CACHE.get(cache_key)
        if cached is not None:
            return cached

        url = f"https://odishapostepaper.com/edition/{edition_id}/{alias}/page/1"
        session = get_http_session()
        async with session.get(url, headers=ODISHA_HEADERS) as response:
            if response.status != 200:
                raise HTTPException(status_code=404, detail="Odisha Post edition page not available.")
            html = await response.text()

            matches = re.findall(r'data-page="(\d+)".*?image=([^"&]+)', html)
            pages = []
            seen = set()
            for page_str, enc_url in matches:
                page_num = int(page_str)
                if page_num in seen:
                    continue
                seen.add(page_num)
                decoded_url = urllib.parse.unquote(enc_url)
                pages.append({
                    "page": page_num,
                    "url": decoded_url
                })

            pages.sort(key=lambda x: x['page'])
            ODISHA_CACHE.set(cache_key, pages)
            return pages

# --- ROUTES: GENERAL ---
@app.get("/")
async def serve_frontend() -> FileResponse:
    return FileResponse(str(FRONTEND_INDEX))

# --- ROUTES: ODISHA POST ---
@app.get("/api/odishapost/pages")
async def get_odishapost_pages(date_str: str = None) -> JSONResponse:
    if date_str is not None:
        _validate_date_str(date_str)
    edition_id, alias = await get_odisha_homepage_data(date_str)
    pages = await get_odisha_page_images(edition_id, alias)
    
    opaque_pages = [{"page": p["page"], "url": f"/api/odishapost/image/{p['page']}?date_str={date_str}" if date_str else f"/api/odishapost/image/{p['page']}"} for p in pages]
    
    return JSONResponse(content={
        "provider": "odishapost",
        "type": "image",
        "edition_id": edition_id,
        "alias": alias,
        "pages": opaque_pages
    })

@app.get("/api/odishapost/image/{page}")
async def get_odishapost_image(page: int, date_str: str = None) -> StreamingResponse:
    if date_str is not None:
        _validate_date_str(date_str)
    edition_id, alias = await get_odisha_homepage_data(date_str)
    pages = await get_odisha_page_images(edition_id, alias)
    
    url = next((p["url"] for p in pages if p["page"] == page), None)
    if not url:
        raise HTTPException(status_code=404, detail="Page not found.")
    if not await _is_safe_upstream_url(url):
        raise HTTPException(status_code=502, detail="Refusing to fetch an unsafe upstream URL.")

    async def generate():
        session = get_http_session()
        async with session.get(url, headers=ODISHA_HEADERS) as response:
            async for chunk in response.content.iter_chunked(CHUNK_SIZE):
                yield chunk
    return StreamingResponse(generate(), media_type="image/jpeg", headers={"Cache-Control": "public, max-age=86400"})

@app.get("/api/odishapost/pdf")
async def download_odishapost_pdf(background_tasks: BackgroundTasks, date_str: str = None) -> FileResponse:
    if date_str is not None:
        _validate_date_str(date_str)
    edition_id, alias = await get_odisha_homepage_data(date_str)
    pages = await get_odisha_page_images(edition_id, alias)
    
    urls = [p['url'] for p in pages]
    file_date_str = date_str if date_str else time.strftime("%Y-%m-%d")
    filename_prefix = f"odishapost_{alias}_{file_date_str}"
    
    return await shared_compile_images_to_pdf(urls, filename_prefix, background_tasks, headers=ODISHA_HEADERS)

async def check_odisha_exists(date_str: str) -> bool:
    try:
        await get_odisha_homepage_data(date_str)
        return True
    except Exception:
        return False

# --- ROUTES: MASTER (TradingRef) ---
@app.get("/api/index/{date_str}")
async def get_daily_index(date_str: str) -> JSONResponse:
    _validate_date_str(date_str)
    tr_task = asyncio.create_task(get_tr_index(date_str))
    odisha_task = asyncio.create_task(check_odisha_exists(date_str))
    
    try:
        full_data = await tr_task
    except HTTPException:
        full_data = {}
        
    ui_data = {}
    for lang in sorted(full_data.keys()):
        ui_data[lang] = {}
        for paper in sorted(full_data[lang].keys()):
            ui_data[lang][paper] = {}
            for city in sorted(full_data[lang][paper].keys()):
                ui_data[lang][paper][city] = None
                
    if await odisha_task:
        if 'english' not in ui_data:
            ui_data['english'] = {}
        ui_data['english']['Odisha Post'] = {'Odisha Post': None}
        
    if not ui_data:
        raise HTTPException(status_code=404, detail="No papers available for this date.")
        
    return JSONResponse(content=ui_data)

@app.get("/api/master/pages")
async def get_master_pages(date_str: str, lang: str, paper: str, city: str) -> JSONResponse:
    _validate_date_str(date_str)
    data = await get_tr_index(date_str)
    tr_type, base_url, payload = parse_payload(data, lang, paper, city)
    
    pages = []
    if tr_type == "pdfc":
        url = f"/api/master/file/0?date_str={date_str}&lang={urllib.parse.quote(lang)}&paper={urllib.parse.quote(paper)}&city={urllib.parse.quote(city)}"
        pages.append({"page": 1, "url": url})
    else:
        parts = payload.split("m%")
        for i, part in enumerate(parts):
            url = f"/api/master/file/{i}?date_str={date_str}&lang={urllib.parse.quote(lang)}&paper={urllib.parse.quote(paper)}&city={urllib.parse.quote(city)}"
            page_data = {"page": i + 1, "url": url}
            
            if tr_type == "pdfl":
                filename = part.lstrip('/').split('/')[-1]
                # The first 10 characters of the filename act as the PDF decryption password.
                # Do NOT remove or modify this slice unless TradingRef changes their naming convention.
                page_data["password"] = filename[:10]
                
            pages.append(page_data)
            
    return JSONResponse(content={"type": tr_type, "pages": pages})

@app.get("/api/master/file/{idx}")
async def get_master_file(idx: int, date_str: str, lang: str, paper: str, city: str) -> StreamingResponse:
    _validate_date_str(date_str)
    data = await get_tr_index(date_str)
    tr_type, base_url, payload = parse_payload(data, lang, paper, city)
    
    media_type = "application/octet-stream"
    session = get_http_session()
    
    if tr_type == "pdfc" and idx == 0:
        url = f"{base_url}/{payload.lstrip('/')}"
        if not await _is_safe_upstream_url(url):
            raise HTTPException(status_code=502, detail="Refusing to fetch an unsafe upstream URL.")
        async with session.get(url, headers=TR_HEADERS) as res:
            content_type = res.headers.get("Content-Type", "")
            if "application/json" in content_type:
                json_data = await res.json()
                if json_data.get("status") and json_data.get("res"):
                    url = json_data["res"]
                else:
                    raise HTTPException(status_code=404, detail=json_data.get("msg", "E-paper not available"))
        media_type = "application/pdf"
    elif tr_type in ["image", "pdfl"]:
        parts = payload.split("m%")
        if idx < 0 or idx >= len(parts):
            raise HTTPException(status_code=404, detail="Page not found.")
        url = f"{base_url}/{parts[idx].lstrip('/')}"
        media_type = "image/jpeg" if tr_type == "image" else "application/pdf"
    else:
        raise HTTPException(status_code=400, detail="Invalid type")

    if not await _is_safe_upstream_url(url):
        raise HTTPException(status_code=502, detail="Refusing to fetch an unsafe upstream URL.")

    async def generate():
        async with session.get(url, headers=TR_HEADERS) as response:
            async for chunk in response.content.iter_chunked(CHUNK_SIZE):
                yield chunk
    response_headers = {"Cache-Control": "public, max-age=86400"} if tr_type == "image" else {}
    return StreamingResponse(generate(), media_type=media_type, headers=response_headers)

@app.get("/api/master/pdf")
async def compile_master_pdf(
    date_str: str, 
    lang: str, 
    paper: str, 
    city: str, 
    background_tasks: BackgroundTasks
) -> FileResponse:
    _validate_date_str(date_str)
    data = await get_tr_index(date_str)
    tr_type, base_url, payload = parse_payload(data, lang, paper, city)
    
    if tr_type != "image":
        raise HTTPException(status_code=400, detail="Images only.")
        
    urls = [f"{base_url}/{f.lstrip('/')}" for f in payload.split("m%")]
    formatted_date = f"{date_str[:4]}-{date_str[4:6]}-{date_str[6:]}"
    filename_prefix = f"{paper}_{city}_{formatted_date}"
    
    return await shared_compile_images_to_pdf(urls, filename_prefix, background_tasks, headers=TR_HEADERS)
