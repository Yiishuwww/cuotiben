"""电子错题本 —— 后端服务（FastAPI + SQLite）"""
from __future__ import annotations

import io
import json
import os
import re
import socket
import sqlite3
import uuid
from contextlib import contextmanager
from datetime import date, datetime, timedelta
from typing import Literal

from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from PIL import Image, ImageOps
from pydantic import BaseModel, Field

try:  # 可选：支持 iPhone 的 HEIC 图片
    from pillow_heif import register_heif_opener

    register_heif_opener()
except Exception:
    pass


BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(BASE_DIR, "data")
IMG_DIR = os.path.join(DATA_DIR, "images")
THUMB_DIR = os.path.join(DATA_DIR, "thumbs")
DB_PATH = os.path.join(DATA_DIR, "cuotiben.db")
STATIC_DIR = os.path.join(BASE_DIR, "static")

for _path in (DATA_DIR, IMG_DIR, THUMB_DIR):
    os.makedirs(_path, exist_ok=True)

IMAGE_RE = re.compile(r"^[0-9a-f]{32}\.jpg$")
MAX_UPLOAD = 30 * 1024 * 1024  # 单张图片上限 30MB

app = FastAPI(title="电子错题本")


# ---------------------------------------------------------------- 数据库

@contextmanager
def db():
    conn = sqlite3.connect(DB_PATH, timeout=10)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    try:
        yield conn
        conn.commit()
    finally:
        conn.close()


def init_db():
    with db() as conn:
        conn.execute("PRAGMA journal_mode = WAL")
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS questions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                subject TEXT NOT NULL DEFAULT '',
                chapter TEXT NOT NULL DEFAULT '',
                source TEXT NOT NULL DEFAULT '',
                qtype TEXT NOT NULL DEFAULT '',
                stem TEXT NOT NULL DEFAULT '',
                images TEXT NOT NULL DEFAULT '[]',
                my_answer TEXT NOT NULL DEFAULT '',
                correct_answer TEXT NOT NULL DEFAULT '',
                analysis TEXT NOT NULL DEFAULT '',
                error_reason TEXT NOT NULL DEFAULT '',
                difficulty INTEGER NOT NULL DEFAULT 3,
                tags TEXT NOT NULL DEFAULT '[]',
                status TEXT NOT NULL DEFAULT 'new',
                created_at TEXT NOT NULL,
                last_reviewed_at TEXT,
                next_review_at TEXT NOT NULL,
                interval_days REAL NOT NULL DEFAULT 0,
                ease REAL NOT NULL DEFAULT 2.5
            );
            CREATE INDEX IF NOT EXISTS idx_questions_next_review
                ON questions(next_review_at);

            CREATE TABLE IF NOT EXISTS review_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                question_id INTEGER NOT NULL
                    REFERENCES questions(id) ON DELETE CASCADE,
                reviewed_at TEXT NOT NULL,
                result TEXT NOT NULL
            );
            """
        )


init_db()


def question_dict(row: sqlite3.Row) -> dict:
    item = dict(row)
    item["images"] = json.loads(item.get("images") or "[]")
    item["tags"] = json.loads(item.get("tags") or "[]")
    return item


def fetch_question(conn: sqlite3.Connection, qid: int) -> dict:
    row = conn.execute("SELECT * FROM questions WHERE id = ?", (qid,)).fetchone()
    if row is None:
        raise HTTPException(404, "错题不存在")
    return question_dict(row)


def remove_image_files(names):
    for name in names:
        if not IMAGE_RE.match(name):
            continue
        for folder in (IMG_DIR, THUMB_DIR):
            try:
                os.remove(os.path.join(folder, name))
            except FileNotFoundError:
                pass


# ---------------------------------------------------------------- 请求模型

class QuestionIn(BaseModel):
    subject: str = ""
    chapter: str = ""
    source: str = ""
    qtype: str = ""
    stem: str = ""
    images: list[str] = Field(default_factory=list)
    my_answer: str = ""
    correct_answer: str = ""
    analysis: str = ""
    error_reason: str = ""
    difficulty: int = 3
    tags: list[str] = Field(default_factory=list)


class ReviewIn(BaseModel):
    result: Literal["again", "hard", "good", "easy"]


def normalize(data: QuestionIn) -> dict:
    images = [
        name for name in data.images
        if isinstance(name, str) and IMAGE_RE.match(name)
    ]
    tags: list[str] = []
    for tag in data.tags:
        tag = (tag or "").strip()
        if tag and tag not in tags:
            tags.append(tag[:24])
    return {
        "subject": data.subject.strip()[:40],
        "chapter": data.chapter.strip()[:80],
        "source": data.source.strip()[:120],
        "qtype": data.qtype.strip()[:20],
        "stem": data.stem.strip(),
        "images": images,
        "my_answer": data.my_answer.strip(),
        "correct_answer": data.correct_answer.strip(),
        "analysis": data.analysis.strip(),
        "error_reason": data.error_reason.strip()[:30],
        "difficulty": max(1, min(5, int(data.difficulty))),
        "tags": tags[:20],
    }


def validate_content(q: dict):
    if not q["subject"]:
        raise HTTPException(400, "科目不能为空")
    if not q["stem"] and not q["images"]:
        raise HTTPException(400, "题干和图片不能同时为空")


# ---------------------------------------------------------------- 错题接口

@app.get("/api/questions")
def list_questions(
    q: str = "",
    subject: str = "",
    status: str = "",
    error_reason: str = "",
    due: bool = False,
    limit: int = 500,
):
    limit = max(1, min(limit, 2000))
    where: list[str] = []
    args: list = []
    if q.strip():
        keyword = f"%{q.strip()}%"
        where.append(
            "(stem LIKE ? OR analysis LIKE ? OR chapter LIKE ? OR source LIKE ? "
            "OR tags LIKE ? OR correct_answer LIKE ?)"
        )
        args.extend([keyword] * 6)
    if subject:
        where.append("subject = ?")
        args.append(subject)
    if status:
        where.append("status = ?")
        args.append(status)
    if error_reason:
        where.append("error_reason = ?")
        args.append(error_reason)
    if due:
        where.append("next_review_at <= ?")
        args.append(date.today().isoformat())

    sql = "SELECT * FROM questions"
    if where:
        sql += " WHERE " + " AND ".join(where)
    sql += " ORDER BY next_review_at ASC, id ASC" if due else " ORDER BY id DESC"
    sql += " LIMIT ?"
    args.append(limit)

    with db() as conn:
        rows = conn.execute(sql, args).fetchall()
    return [question_dict(row) for row in rows]


@app.get("/api/questions/{qid}")
def get_question(qid: int):
    with db() as conn:
        return fetch_question(conn, qid)


@app.post("/api/questions")
def create_question(data: QuestionIn):
    q = normalize(data)
    validate_content(q)
    today = date.today().isoformat()
    now = datetime.now().strftime("%Y-%m-%d %H:%M")
    with db() as conn:
        cur = conn.execute(
            """
            INSERT INTO questions (
                subject, chapter, source, qtype, stem, images,
                my_answer, correct_answer, analysis, error_reason,
                difficulty, tags, status, created_at, next_review_at,
                interval_days, ease
            ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
            """,
            (
                q["subject"], q["chapter"], q["source"], q["qtype"], q["stem"],
                json.dumps(q["images"], ensure_ascii=False),
                q["my_answer"], q["correct_answer"], q["analysis"],
                q["error_reason"], q["difficulty"],
                json.dumps(q["tags"], ensure_ascii=False),
                "new", now, today, 0, 2.5,
            ),
        )
        qid = cur.lastrowid
    return get_question(qid)


@app.put("/api/questions/{qid}")
def update_question(qid: int, data: QuestionIn):
    q = normalize(data)
    validate_content(q)
    with db() as conn:
        old = conn.execute(
            "SELECT images FROM questions WHERE id = ?", (qid,)
        ).fetchone()
        if old is None:
            raise HTTPException(404, "错题不存在")
        old_images = json.loads(old["images"] or "[]")
        conn.execute(
            """
            UPDATE questions SET
                subject = ?, chapter = ?, source = ?, qtype = ?, stem = ?,
                images = ?, my_answer = ?, correct_answer = ?, analysis = ?,
                error_reason = ?, difficulty = ?, tags = ?
            WHERE id = ?
            """,
            (
                q["subject"], q["chapter"], q["source"], q["qtype"], q["stem"],
                json.dumps(q["images"], ensure_ascii=False),
                q["my_answer"], q["correct_answer"], q["analysis"],
                q["error_reason"], q["difficulty"],
                json.dumps(q["tags"], ensure_ascii=False), qid,
            ),
        )
    remove_image_files(set(old_images) - set(q["images"]))
    return get_question(qid)


@app.delete("/api/questions/{qid}")
def delete_question(qid: int):
    with db() as conn:
        row = conn.execute(
            "SELECT images FROM questions WHERE id = ?", (qid,)
        ).fetchone()
        if row is None:
            raise HTTPException(404, "错题不存在")
        conn.execute("DELETE FROM questions WHERE id = ?", (qid,))
    remove_image_files(json.loads(row["images"] or "[]"))
    return {"ok": True}


# ---------------------------------------------------------------- 复习

def schedule(row: sqlite3.Row, result: str):
    interval = float(row["interval_days"] or 0)
    ease = float(row["ease"] or 2.5)
    base = interval if interval >= 1 else 1.0

    if result == "again":
        new_interval = 1.0
        ease = max(1.3, ease - 0.2)
    elif result == "hard":
        new_interval = max(1.0, round(base * 1.5))
        ease = max(1.3, ease - 0.1)
    elif result == "good":
        new_interval = max(1.0, round(base * 2.0))
    else:  # easy
        new_interval = max(1.0, round(base * ease))
        ease = min(2.8, ease + 0.1)

    if result == "again":
        status = "learning"
    elif new_interval >= 21:
        status = "mastered"
    elif row["status"] in ("new", "learning"):
        status = "learning"
    else:
        status = "mastered"
    return new_interval, ease, status


@app.post("/api/questions/{qid}/review")
def review_question(qid: int, data: ReviewIn):
    now = datetime.now().strftime("%Y-%m-%d %H:%M")
    with db() as conn:
        row = conn.execute(
            "SELECT * FROM questions WHERE id = ?", (qid,)
        ).fetchone()
        if row is None:
            raise HTTPException(404, "错题不存在")
        interval, ease, status = schedule(row, data.result)
        next_review = (
            date.today() + timedelta(days=max(1, int(round(interval))))
        ).isoformat()
        conn.execute(
            """
            UPDATE questions SET
                interval_days = ?, ease = ?, status = ?,
                next_review_at = ?, last_reviewed_at = ?
            WHERE id = ?
            """,
            (interval, ease, status, next_review, now, qid),
        )
        conn.execute(
            "INSERT INTO review_logs (question_id, reviewed_at, result) "
            "VALUES (?, ?, ?)",
            (qid, now, data.result),
        )
        updated = conn.execute(
            "SELECT * FROM questions WHERE id = ?", (qid,)
        ).fetchone()
        return question_dict(updated)


# ---------------------------------------------------------------- 图片

@app.post("/api/images")
async def upload_image(file: UploadFile = File(...)):
    raw = await file.read()
    if len(raw) > MAX_UPLOAD:
        raise HTTPException(413, "图片太大（上限 30MB）")
    try:
        img = Image.open(io.BytesIO(raw))
        img.load()
    except Exception as exc:
        raise HTTPException(400, "无法识别的图片格式") from exc

    # 手机照片按 EXIF 方向摆正，并压缩到最长边 1600px
    img = ImageOps.exif_transpose(img)
    img.thumbnail((1600, 1600), Image.LANCZOS)
    if img.mode in ("RGBA", "LA", "P"):
        rgba = img.convert("RGBA")
        canvas = Image.new("RGB", rgba.size, (255, 255, 255))
        canvas.paste(rgba, mask=rgba.getchannel("A"))
        img = canvas
    else:
        img = img.convert("RGB")

    name = uuid.uuid4().hex + ".jpg"
    img.save(
        os.path.join(IMG_DIR, name),
        "JPEG", quality=88, optimize=True, progressive=True,
    )
    thumb = img.copy()
    thumb.thumbnail((420, 420), Image.LANCZOS)
    thumb.save(
        os.path.join(THUMB_DIR, name), "JPEG", quality=78, optimize=True
    )
    return {"name": name}


# ---------------------------------------------------------------- 元信息 / 导出

@app.get("/api/meta")
def meta():
    today = date.today().isoformat()
    with db() as conn:
        rows = conn.execute("SELECT * FROM questions").fetchall()
        reviewed_today = conn.execute(
            "SELECT COUNT(*) FROM review_logs WHERE reviewed_at LIKE ?",
            (today + "%",),
        ).fetchone()[0]

    subjects: set[str] = set()
    tags: set[str] = set()
    reasons: set[str] = set()
    stats = {
        "total": len(rows), "due": 0, "new": 0,
        "learning": 0, "mastered": 0, "today_reviews": reviewed_today,
    }
    for row in rows:
        if row["subject"]:
            subjects.add(row["subject"])
        if row["error_reason"]:
            reasons.add(row["error_reason"])
        for tag in json.loads(row["tags"] or "[]"):
            tags.add(tag)
        key = row["status"] if row["status"] in stats else "learning"
        stats[key] += 1
        if row["next_review_at"] <= today:
            stats["due"] += 1
    return {
        "subjects": sorted(subjects),
        "tags": sorted(tags),
        "error_reasons": sorted(reasons),
        "stats": stats,
    }


@app.get("/api/stats")
def stats():
    today = date.today()
    week_start = today - timedelta(days=today.weekday())
    start = week_start - timedelta(weeks=25)  # 近 26 周（含本周）
    with db() as conn:
        rows = conn.execute(
            "SELECT subject, status, error_reason, next_review_at FROM questions"
        ).fetchall()
        heat_counts = {
            r["day"]: r["n"]
            for r in conn.execute(
                "SELECT substr(reviewed_at, 1, 10) AS day, COUNT(*) AS n "
                "FROM review_logs WHERE substr(reviewed_at, 1, 10) >= ? "
                "GROUP BY day",
                (start.isoformat(),),
            )
        }
        reviewed_days = {
            r["day"]
            for r in conn.execute(
                "SELECT DISTINCT substr(reviewed_at, 1, 10) AS day FROM review_logs"
            )
        }
        today_reviews = conn.execute(
            "SELECT COUNT(*) FROM review_logs WHERE substr(reviewed_at, 1, 10) = ?",
            (today.isoformat(),),
        ).fetchone()[0]
        week_reviews = conn.execute(
            "SELECT COUNT(*) FROM review_logs WHERE substr(reviewed_at, 1, 10) >= ?",
            ((today - timedelta(days=6)).isoformat(),),
        ).fetchone()[0]

    heatmap = []
    cursor = start
    while cursor <= today:
        key = cursor.isoformat()
        heatmap.append({"date": key, "count": heat_counts.get(key, 0)})
        cursor += timedelta(days=1)

    streak = 0
    cursor = today
    if cursor.isoformat() not in reviewed_days:
        cursor -= timedelta(days=1)
    while cursor.isoformat() in reviewed_days:
        streak += 1
        cursor -= timedelta(days=1)

    status_counts = {"new": 0, "learning": 0, "mastered": 0}
    subject_counts: dict[str, int] = {}
    reason_counts: dict[str, int] = {}
    due = 0
    today_iso = today.isoformat()
    for row in rows:
        status = row["status"] if row["status"] in status_counts else "learning"
        status_counts[status] += 1
        if row["next_review_at"] <= today_iso:
            due += 1
        subject = row["subject"] or "未分类"
        subject_counts[subject] = subject_counts.get(subject, 0) + 1
        if row["error_reason"]:
            reason = row["error_reason"]
            reason_counts[reason] = reason_counts.get(reason, 0) + 1

    forecast = []
    for offset in range(7):
        day = (today + timedelta(days=offset)).isoformat()
        if offset == 0:  # 今天包含此前逾期未复习的题
            count = sum(1 for r in rows if r["next_review_at"] <= day)
        else:
            count = sum(1 for r in rows if r["next_review_at"] == day)
        forecast.append({"date": day, "count": count})

    return {
        "summary": {
            "total": len(rows),
            "due": due,
            "streak": streak,
            "today_reviews": today_reviews,
            "week_reviews": week_reviews,
            **status_counts,
        },
        "heatmap": heatmap,
        "forecast": forecast,
        "subjects": sorted(
            ({"name": name, "count": count} for name, count in subject_counts.items()),
            key=lambda item: (-item["count"], item["name"]),
        ),
        "reasons": sorted(
            ({"name": name, "count": count} for name, count in reason_counts.items()),
            key=lambda item: (-item["count"], item["name"]),
        ),
    }


@app.get("/api/export")
def export_data():
    with db() as conn:
        questions = [
            question_dict(row)
            for row in conn.execute(
                "SELECT * FROM questions ORDER BY id"
            ).fetchall()
        ]
        logs = [
            dict(row)
            for row in conn.execute(
                "SELECT * FROM review_logs ORDER BY id"
            ).fetchall()
        ]
    payload = {
        "exported_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "questions": questions,
        "review_logs": logs,
    }
    filename = f"cuotiben-{date.today().isoformat()}.json"
    return JSONResponse(
        content=payload,
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"'
        },
    )


def get_lan_ip() -> str:
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.connect(("8.8.8.8", 80))
        return sock.getsockname()[0]
    except OSError:
        return "127.0.0.1"
    finally:
        sock.close()


LAN_IP = get_lan_ip()


@app.get("/api/info")
def info():
    port = os.environ.get("PORT", "8000")
    return {
        "lan_ip": LAN_IP,
        "port": port,
        "lan_url": f"http://{LAN_IP}:{port}",
    }


# ---------------------------------------------------------------- 静态文件

app.mount("/images", StaticFiles(directory=IMG_DIR), name="images")
app.mount("/thumbs", StaticFiles(directory=THUMB_DIR), name="thumbs")
app.mount("/", StaticFiles(directory=STATIC_DIR, html=True), name="static")
