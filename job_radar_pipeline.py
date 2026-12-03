```python
#!/usr/bin/env python3
"""
Seoul Job Radar — Zero-PC Cloud Pipeline (GitHub Actions + Discord Webhook + GitHub Pages)
==========================================================================================
Runs automatically every 10~15 minutes on GitHub Actions (no PC required).
Collects Seoul job openings across:
  1) Priority 1: Foreign Embassies in Seoul & International Organizations (official pages)
  2) Priority 2: English-proficient Office / Reception / Admin Desk roles (Saramin API + Gmail Bridge)
  3) Priority 3: Low-stress Office / Desk & Short-term Alba roles (Saramin API + Gmail Alert Bridge
                 for Albamon / Albaheaven / JobKorea / Peoplenjob without bot-blocking)

Applies strict filters + optional Gemini API verification/scoring, deduplicates via JSON state,
pushes rich quest-style cards to Discord Webhook, and updates `docs/jobs.json` for the mobile PWA.
"""

from __future__ import annotations

import email
import hashlib
import imaplib
import json
import os
import re
import sys
import urllib.parse
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone, timedelta
from email.header import decode_header
from pathlib import Path
from typing import Any, Dict, List, Optional

import requests
from bs4 import BeautifulSoup

KST = timezone(timedelta(hours=9))
NOW_KST = datetime.now(KST)
TODAY_STR = NOW_KST.strftime("%Y-%m-%d")

# ---------------------------------------------------------------------------
# Configuration (populated via GitHub Actions Secrets / Environment Variables)
# ---------------------------------------------------------------------------
DISCORD_WEBHOOK_URL = os.getenv("DISCORD_WEBHOOK_URL", "").strip()
DASHBOARD_URL = os.getenv("DASHBOARD_URL", "").strip()  # e.g. https://<user>.github.io/seoul-job-radar/
SARAMIN_API_KEY = os.getenv("SARAMIN_API_KEY", "").strip()
GEMINI_API_KEY = os.getenv("GEMINI_API_KEY", "").strip()

# Gmail Alert Bridge (captures Albamon, JobKorea, Albaheaven, Peoplenjob email alerts cleanly)
GMAIL_USER = os.getenv("GMAIL_USER", "").strip()
GMAIL_APP_PASSWORD = os.getenv("GMAIL_APP_PASSWORD", "").strip()

STATE_PATH = Path(os.getenv("STATE_PATH", "data/seen_jobs.json"))
PUBLIC_JOBS_PATH = Path(os.getenv("PUBLIC_JOBS_PATH", "docs/jobs.json"))

HEADERS = {
    "User-Agent": "SeoulJobRadarBot/1.0 (+https://github.com/seoul-job-radar)",
    "Accept-Language": "ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7",
}

# Strict Exclusion Keywords (Physical labor / retail / cafe / restaurant serving)
EXCLUDED_KEYWORDS = [
    "물류", "택배", "상하차", "철거", "세팅", "건설", "현장직", "청소", "미화",
    "주방", "설거지", "서빙", "홀서빙", "카페", "바리스타", "편의점", "배달",
    "라이더", "운전기사", "지개차", "지게차", "생산직", "공장", "포장알바",
    "매장판매", "판매직", "의류매장", "화장품판매", "판촉",
]

# Education / Experience restriction patterns (bypassed for Priority 1 Embassy/Intl Org)
EDU_RESTRICTED_PATTERNS = [
    r"고졸\s*이상", r"고등학교\s*졸업\s*이상", r"초대졸\s*이상", r"전문대\s*졸업",
    r"대졸\s*이상", r"대학교\s*졸업", r"4년제", r"학사\s*이상", r"석사\s*이상",
]
EXP_RESTRICTED_PATTERNS = [
    r"경력\s*[1-9]\d*년\s*이상", r"유관\s*경력\s*필수", r"경력직\s*채용",
]

ENGLISH_KEYWORDS = [
    "영어", "english", "외국어", "외국계", "글로벌", "global", "번역", "통역",
    "로컬라이징", "embassy", "대사관", "국제", "bilingual", "영문", "해외",
]

SHORT_TERM_KEYWORDS = [
    "단기", "알바", "아르바이트", "파트타임", "주말", "단기계약", "초단기", "일일", "주4일", "4시간",
]

OFFICE_DESK_KEYWORDS = [
    "리셉션", "안내데스크", "인포데스크", "인포메이션", "프론트", "프런트",
    "비서", "행정", "사무보조", "일반사무", "사무직", "오피스", "데스크",
    "번역", "통역", "코디네이터", "어시스턴트", "assistant", "officer", "admin",
    "상담", "채팅상담", "모니터링", "자료입력", "데이터입력", "문서작성",
]


@dataclass
class JobPosting:
    id: str
    priority: int  # 1=Embassy/Intl, 2=English Desk, 3=Low-Stress Office/Short-Term Alba
    title: str
    org: str
    employment_type: str
    salary: str
    location: str
    work_hours: str
    qualifications: str
    english_level: str
    duties: str
    deadline: str
    url: str
    apply_method: str
    source: str
    match_score: int = 80
    is_short_term: bool = False
    is_embassy_ref: bool = False
    discovered_at: str = field(default_factory=lambda: NOW_KST.isoformat(timespec="seconds"))
    tags: List[str] = field(default_factory=list)


def make_job_id(source: str, url: str, title: str) -> str:
    raw = f"{source}|{url.strip()}|{title.strip()}"
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]


def load_seen_state() -> Dict[str, Any]:
    if STATE_PATH.exists():
        try:
            return json.loads(STATE_PATH.read_text(encoding="utf-8"))
        except Exception:
            pass
    return {"seen_ids": [], "blocked_orgs": [], "blocked_keywords": [], "last_run": None}


def save_seen_state(state: Dict[str, Any]) -> None:
    STATE_PATH.parent.mkdir(parents=True, exist_ok=True)
    state["last_run"] = NOW_KST.isoformat(timespec="seconds")
    # Keep last 2000 seen IDs to prevent unbounded growth
    state["seen_ids"] = state["seen_ids"][-2000:]
    STATE_PATH.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")


# ---------------------------------------------------------------------------
# Collector 1: Official Foreign Embassies & International Organizations (Seoul)
# ---------------------------------------------------------------------------
EMBASSY_WATCHLIST = [
    {
        "org": "주한 스웨덴대사관",
        "url": "https://www.swedenabroad.se/en/embassies/south-korea-seoul/current/",
        "keywords": ["vacancy", "job", "position", "officer", "assistant", "채용"],
    },
    {
        "org": "주한 리투아니아 대사관",
        "url": "https://kr.mfa.lt/en",
        "keywords": ["job opening", "vacancy", "officer", "assistant", "hiring"],
    },
    {
        "org": "주한 호주대사관",
        "url": "https://southkorea.embassy.gov.au/seol/Employment.html",
        "keywords": ["dfat", "assistant", "officer", "coordinator", "fixed-term", "vacancy"],
    },
    {
        "org": "주한 독일대사관",
        "url": "https://seoul.diplo.de/kr-de/botschaft/01-botschaft",
        "keywords": ["stellenangebot", "bewerbung", "mitarbeiter", "채용"],
    },
    {
        "org": "주한 네덜란드대사관",
        "url": "https://www.netherlandsandyou.nl/web/south-korea/about-us/vacancies-and-internships",
        "keywords": ["vacancy", "officer", "assistant", "policy", "econ"],
    },
    {
        "org": "주한 프랑스대사관 문화과",
        "url": "https://kr.ambafrance-culture.org/offres-demploi-stages/",
        "keywords": ["enseignant", "offre", "recrutement", "assistant", "vacataire"],
    },
    {
        "org": "주한 필리핀대사관",
        "url": "https://www.philembassy-seoul.com/announcements-advisories",
        "keywords": ["job vacancy", "local hire", "interpreter", "clerk", "assistant"],
    },
    {
        "org": "유네스코한국위원회",
        "url": "https://unesco.or.kr/recruit/",
        "keywords": ["채용", "계약직", "인턴", "모집"],
    },
]


def collect_embassies() -> List[JobPosting]:
    jobs: List[JobPosting] = []
    for target in EMBASSY_WATCHLIST:
        try:
            resp = requests.get(target["url"], headers=HEADERS, timeout=15)
            if resp.status_code != 200:
                continue
            soup = BeautifulSoup(resp.text, "html.parser")
            page_text_lower = soup.get_text(" ", strip=True).lower()
            if any(phrase in page_text_lower for phrase in ["currently there are no vacancies", "derzeit sind alle stellen besetzt"]):
                continue

            seen_hrefs = set()
            for a in soup.find_all("a", href=True):
                title = re.sub(r"\s+", " ", a.get_text(" ", strip=True))
                href = a["href"].strip()
                if len(title) < 8 or len(title) > 160:
                    continue
                combined = f"{title} {href}".lower()
                if not any(kw in combined for kw in target["keywords"]):
                    continue
                full_url = urllib.parse.urljoin(target["url"], href)
                if full_url in seen_hrefs:
                    continue
                seen_hrefs.add(full_url)

                jobs.append(
                    JobPosting(
                        id=make_job_id("embassy", full_url, title),
                        priority=1,
                        title=title,
                        org=target["org"],
                        employment_type="대사관·국제기구 현지채용 (공고문 확인)",
                        salary="공고문 참조",
                        location="서울 (공관 소재지)",
                        work_hours="주 5일 (세부 시간 공고문 확인)",
                        qualifications="학력·경력 요건 공고문 확인 (1순위 참고 안내)",
                        english_level="상 (비즈니스 영어/해당국 언어 활용)",
                        duties=f"{target['org']} 공식 채용 공고 — 상세 직무는 원문 확인",
                        deadline="공고문 확인",
                        url=full_url,
                        apply_method="공식 홈페이지 / 이메일 지원 (원문 참조)",
                        source=f"공식 채용 페이지 ({target['org']})",
                        match_score=95,
                        is_embassy_ref=True,
                        tags=["1순위", "대사관·국제기구", "영어활용"],
                    )
                )
        except Exception as exc:
            print(f"[WARN] Embassy fetch failed ({target['org']}): {exc}", file=sys.stderr)
    return jobs


# ---------------------------------------------------------------------------
# Collector 2: Saramin Open API (Official, Free, Fast, Zero-Block)
# ---------------------------------------------------------------------------
def collect_saramin_api() -> List[JobPosting]:
    if not SARAMIN_API_KEY:
        return []
    jobs: List[JobPosting] = []
    # Seoul loc_mcd = 101000
    queries = [
        "영어 리셉션", "영어 안내데스크", "영어 사무보조", "영어 비서",
        "외국계 사무보조", "안내데스크", "단기 사무보조", "재택 사무보조",
    ]
    endpoint = "https://oapi.saramin.co.kr/job-search"
    for kw in queries:
        try:
            params = {
                "access-key": SARAMIN_API_KEY,
                "keywords": kw,
                "loc_mcd": "101000",  # 서울 전체
                "sort": "pd",         # 최신 등록순
                "count": 20,
            }
            resp = requests.get(endpoint, params=params, headers=HEADERS, timeout=15)
            if resp.status_code != 200:
                continue
            data = resp.json()
            for item in data.get("jobs", {}).get("job", []):
                pos = item.get("position", {})
                title = pos.get("title", "").strip()
                org = item.get("company", {}).get("detail", {}).get("name", "").strip()
                url = item.get("url", "").strip()
                edu_code = str(pos.get("required-education-level", {}).get("code", ""))
                edu_name = pos.get("required-education-level", {}).get("name", "")
                exp_code = str(pos.get("experience-level", {}).get("code", ""))
                exp_name = pos.get("experience-level", {}).get("name", "")
                job_type = pos.get("job-type", {}).get("name", "정규직/계약직")
                loc_name = pos.get("location", {}).get("name", "서울")
                salary = item.get("salary", {}).get("name", "면접 후 결정")
                exp_ts = item.get("expiration-timestamp")
                deadline = (
                    datetime.fromtimestamp(int(exp_ts), tz=KST).strftime("%Y-%m-%d")
                    if exp_ts and str(exp_ts).isdigit()
                    else "채용 시 마감"
                )

                # Strict filter: 학력무관(code 0) AND 경력무관(code 0 or 3)
                if edu_code not in ("0", "") and "무관" not in edu_name:
                    continue
                if exp_code not in ("0", "3", "") and "무관" not in exp_name:
                    continue

                jobs.append(
                    JobPosting(
                        id=make_job_id("saramin", url, title),
                        priority=2 if any(k in title.lower() for k in ENGLISH_KEYWORDS) else 3,
                        title=title,
                        org=org or "기업명 상세 확인",
                        employment_type=job_type,
                        salary=salary,
                        location=loc_name.replace("&gt;", ">"),
                        work_hours="상세 페이지 확인",
                        qualifications=f"학력무관 · 성별무관 · {exp_name or '경력무관'}",
                        english_level="중상 (영어/외국어 우대·필수)" if any(k in title.lower() for k in ENGLISH_KEYWORDS) else "불요/기본",
                        duties=f"사람인 [{kw}] 검색 매칭 사무·데스크 직무",
                        deadline=deadline,
                        url=url,
                        apply_method="사람인 온라인 입사지원",
                        source="사람인 API",
                        is_short_term=any(k in f"{title} {job_type}".lower() for k in SHORT_TERM_KEYWORDS),
                    )
                )
        except Exception as exc:
            print(f"[WARN] Saramin API failed ({kw}): {exc}", file=sys.stderr)
    return jobs


# ---------------------------------------------------------------------------
# Collector 3: Gmail Alert Bridge (Albamon / Albaheaven / JobKorea / Peoplenjob)
# ---------------------------------------------------------------------------
def _decode_mime_header(value: str) -> str:
    parts = decode_header(value or "")
    decoded = []
    for text, charset in parts:
        if isinstance(text, bytes):
            decoded.append(text.decode(charset or "utf-8", errors="replace"))
        else:
            decoded.append(str(text))
    return "".join(decoded)


def collect_gmail_alert_bridge() -> List[JobPosting]:
    """
    Reads unread job alert emails from Albamon, Albaheaven, JobKorea, Peoplenjob, Indeed
    via Gmail IMAP using an App Password. Zero bot-blocking and near real-time!
    """
    if not GMAIL_USER or not GMAIL_APP_PASSWORD:
        return []
    jobs: List[JobPosting] = []
    trusted_senders = ["albamon", "alba.co.kr", "jobkorea", "peoplenjob", "saramin", "indeed"]
    try:
        mail = imaplib.IMAP4_SSL("imap.gmail.com")
        mail.login(GMAIL_USER, GMAIL_APP_PASSWORD)
        mail.select("INBOX")
        status, data = mail.search(None, "UNSEEN")
        if status != "OK":
            mail.logout()
            return []

        for num in data[0].split()[-25:]:
            _, msg_data = mail.fetch(num, "(RFC822)")
            if not msg_data or not isinstance(msg_data[0], tuple):
                continue
            msg = email.message_from_bytes(msg_data[0][1])
            sender = _decode_mime_header(msg.get("From", "")).lower()
            subject = _decode_mime_header(msg.get("Subject", ""))
            if not any(s in sender for s in trusted_senders):
                continue

            html_body = ""
            if msg.is_multipart():
                for part in msg.walk():
                    if part.get_content_type() == "text/html":
                        payload = part.get_payload(decode=True)
                        if payload:
                            html_body += payload.decode(part.get_content_charset() or "utf-8", errors="replace")
            else:
                payload = msg.get_payload(decode=True)
                if payload:
                    html_body = payload.decode(msg.get_content_charset() or "utf-8", errors="replace")

            soup = BeautifulSoup(html_body, "html.parser")
            portal_name = next((s for s in trusted_senders if s in sender), "채용알림메일")
            for a in soup.find_all("a", href=True):
                title = re.sub(r"\s+", " ", a.get_text(" ", strip=True))
                href = a["href"].strip()
                if len(title) < 8 or not href.startswith("http"):
                    continue
                if not any(k in title.lower() for k in OFFICE_DESK_KEYWORDS + ENGLISH_KEYWORDS + SHORT_TERM_KEYWORDS):
                    continue
                is_short = any(k in title.lower() for k in SHORT_TERM_KEYWORDS) or "alba" in portal_name
                is_eng = any(k in title.lower() for k in ENGLISH_KEYWORDS)
                jobs.append(
                    JobPosting(
                        id=make_job_id(portal_name, href, title),
                        priority=2 if is_eng else 3,
                        title=title,
                        org=f"{portal_name.upper()} 알림 공고",
                        employment_type="단기 알바/계약직" if is_short else "정규직/계약직 (상세 확인)",
                        salary="상세 페이지 확인",
                        location="서울 (맞춤 알림 조건)",
                        work_hours="상세 페이지 확인",
                        qualifications="학력무관 · 성별무관 · 경력무관 (메일 필터 기준 — 원문 재확인)",
                        english_level="중상 (영어 활용)" if is_eng else "불요/기본",
                        duties=f"메일 제목: {subject[:80]}",
                        deadline="채용 시 마감",
                        url=href,
                        apply_method=f"{portal_name.upper()} 온라인 지원",
                        source=f"Gmail 브리지 ({portal_name})",
                        is_short_term=is_short,
                    )
                )
        mail.logout()
    except Exception as exc:
        print(f"[WARN] Gmail Alert Bridge error: {exc}", file=sys.stderr)
    return jobs


# ---------------------------------------------------------------------------
# Filter, Scoring & Optional Gemini AI Verification
# ---------------------------------------------------------------------------
def passes_rule_filter(job: JobPosting, blocked_orgs: List[str], blocked_keywords: List[str]) -> bool:
    haystack = f"{job.title} {job.org} {job.duties} {job.qualifications}".lower()
    if any(b.lower() in job.org.lower() for b in blocked_orgs):
        return False
    if any(b.lower() in haystack for b in blocked_keywords):
        return False
    if not job.is_embassy_ref:
        if any(ex in haystack for ex in EXCLUDED_KEYWORDS):
            return False
        for pat in EDU_RESTRICTED_PATTERNS:
            if re.search(pat, haystack):
                return False
        for pat in EXP_RESTRICTED_PATTERNS:
            if re.search(pat, haystack):
                return False
    return True


def score_job(job: JobPosting) -> JobPosting:
    text = f"{job.title} {job.org} {job.duties}".lower()
    score = 72
    tags = []
    if job.priority == 1:
        score = 96
        tags.extend(["1순위", "대사관·국제기구"])
    else:
        if any(k in text for k in ENGLISH_KEYWORDS):
            score += 14
            tags.append("영어활용")
        if any(k in text for k in ["리셉션", "안내데스크", "비서", "행정", "외국계"]):
            score += 8
            tags.append("저강도데스크")
        if job.is_short_term:
            score += 4
            tags.append("단기·알바")
        if any(k in text for k in ["재택", "주4일", "유연근무", "야근없음"]):
            score += 5
            tags.append("워라밸")
    job.match_score = min(99, score)
    job.tags = list(dict.fromkeys(tags or ["서울사무직"]))
    return job


def enrich_with_gemini(job: JobPosting) -> JobPosting:
    """Optional Gemini 2.5 Flash verification for match score & concise Korean summary."""
    if not GEMINI_API_KEY:
        return job
    try:
        endpoint = (
            "https://generativelanguage.googleapis.com/v1beta/models/"
            f"gemini-2.5-flash:generateContent?key={GEMINI_API_KEY}"
        )
        prompt = (
            "다음 서울 채용 공고를 분석해 JSON으로만 답해줘.\n"
            '형식: {"keep": true/false, "score": 0~99, "english_level": "상/중/기본/불요", "summary": "한 줄 핵심 업무"}\n'
            f"제목: {job.title}\n기관: {job.org}\n고용형태: {job.employment_type}\n"
            f"자격: {job.qualifications}\n업무: {job.duties}\n대사관참고여부: {job.is_embassy_ref}"
        )
        payload = {
            "contents": [{"parts": [{"text": prompt}]}],
            "generationConfig": {"responseMimeType": "application/json", "temperature": 0.1},
        }
        r = requests.post(endpoint, json=payload, timeout=12)
        if r.status_code == 200:
            raw = r.json()["candidates"][0]["content"]["parts"][0]["text"]
            parsed = json.loads(raw)
            if isinstance(parsed.get("score"), int):
                job.match_score = max(1, min(99, parsed["score"]))
            if parsed.get("english_level"):
                job.english_level = str(parsed["english_level"])
            if parsed.get("summary"):
                job.duties = str(parsed["summary"])
    except Exception as exc:
        print(f"[WARN] Gemini enrich skipped: {exc}", file=sys.stderr)
    return job


# ---------------------------------------------------------------------------
# Discord Webhook Rich Quest Card Push (Zero-PC Mobile Notification)
# ---------------------------------------------------------------------------
PRIORITY_STYLE = {
    1: ("🏛️ [1순위 · 대사관/국제기구]", 0xF59E0B),  # Amber Gold
    2: ("🌐 [2순위 · 영어 사무/데스크]", 0x38BDF8),  # Electric Sky
    3: ("🪑 [3순위 · 저강도 사무/단기알바]", 0x10B981),  # Emerald
}


def push_to_discord(new_jobs: List[JobPosting]) -> None:
    if not DISCORD_WEBHOOK_URL or not new_jobs:
        return

    # Discord allows up to 10 embeds per webhook message
    for i in range(0, len(new_jobs), 5):
        batch = new_jobs[i : i + 5]
        embeds = []
        for job in batch:
            badge, color = PRIORITY_STYLE.get(job.priority, ("📌 [서울 신규 공고]", 0x5865F2))
            board_link = f" · [📱 퀘스트 보드 열기]({DASHBOARD_URL})" if DASHBOARD_URL else ""
            embeds.append(
                {
                    "title": f"{job.title}",
                    "url": job.url,
                    "color": color,
                    "author": {"name": f"{badge}  |  매칭도 {job.match_score}점"},
                    "description": (
                        f"**{job.org}** · `{job.employment_type}`\n"
                        f"{job.duties}\n\n"
                        f"👉 **[바로 지원하기]({job.url})**{board_link}"
                    ),
                    "fields": [
                        {"name": "💰 급여", "value": job.salary, "inline": True},
                        {"name": "📍 근무지", "value": job.location, "inline": True},
                        {"name": "⏰ 마감일", "value": job.deadline, "inline": True},
                        {"name": "✅ 지원자격", "value": job.qualifications, "inline": False},
                        {"name": "🗣️ 영어 활용도", "value": job.english_level, "inline": True},
                        {"name": "📮 지원방법", "value": job.apply_method, "inline": True},
                    ],
                    "footer": {"text": f"Seoul Job Radar • 출처: {job.source} • {TODAY_STR}"},
                }
            )

        payload = {
            "username": "Seoul Job Radar",
            "content": f"⚡ **신규 서울 채용 퀘스트 {len(batch)}건 도착!** (중복 제거 완료)",
            "embeds": embeds,
        }
        try:
            r = requests.post(DISCORD_WEBHOOK_URL, json=payload, timeout=15)
            r.raise_for_status()
        except Exception as exc:
            print(f"[ERROR] Discord push failed: {exc}", file=sys.stderr)


# ---------------------------------------------------------------------------
# Export `docs/jobs.json` for Mobile PWA Dashboard (GitHub Pages)
# ---------------------------------------------------------------------------
def update_public_jobs_feed(new_jobs: List[JobPosting]) -> None:
    PUBLIC_JOBS_PATH.parent.mkdir(parents=True, exist_ok=True)
    existing: List[Dict[str, Any]] = []
    if PUBLIC_JOBS_PATH.exists():
        try:
            existing = json.loads(PUBLIC_JOBS_PATH.read_text(encoding="utf-8")).get("jobs", [])
        except Exception:
            existing = []

    by_id = {item["id"]: item for item in existing if "id" in item}
    for job in new_jobs:
        by_id[job.id] = asdict(job)

    merged = sorted(
        by_id.values(),
        key=lambda x: (x.get("priority", 3), -x.get("match_score", 0), x.get("discovered_at", "")),
    )[:150]

    payload = {
        "updated_at": NOW_KST.isoformat(timespec="seconds"),
        "total": len(merged),
        "jobs": merged,
    }
    PUBLIC_JOBS_PATH.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")


def main() -> None:
    state = load_seen_state()
    seen_set = set(state.get("seen_ids", []))
    blocked_orgs = state.get("blocked_orgs", [])
    blocked_keywords = state.get("blocked_keywords", [])

    candidates: List[JobPosting] = []
    candidates.extend(collect_embassies())
    candidates.extend(collect_saramin_api())
    candidates.extend(collect_gmail_alert_bridge())

    new_jobs: List[JobPosting] = []
    for job in candidates:
        if job.id in seen_set:
            continue
        if not passes_rule_filter(job, blocked_orgs, blocked_keywords):
            continue
        job = score_job(job)
        job = enrich_with_gemini(job)
        new_jobs.append(job)
        seen_set.add(job.id)
        state["seen_ids"].append(job.id)

    new_jobs.sort(key=lambda j: (j.priority, -j.match_score))
    print(f"[INFO] {NOW_KST.isoformat()} — Collected {len(candidates)}, New qualified: {len(new_jobs)}")

    if new_jobs:
        push_to_discord(new_jobs)
        update_public_jobs_feed(new_jobs)
    save_seen_state(state)


if __name__ == "__main__":
    main()
```
