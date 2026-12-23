mod gateway;
mod metrics;
mod ollama;
mod proxy;
mod queue;
mod sso;

use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::{env, io::{self, Read}, path::Path, time::Duration};

#[derive(Deserialize)]
struct Request { op: String, #[serde(default)] text: String, #[serde(default)] id: i64 }
#[derive(Serialize)]
struct Entry { id: i64, kind: String, text: String }

fn classify(line: &str) -> Option<&'static str> {
    let l = line.trim();
    let lower = l.to_lowercase();
    if l.chars().count() < 6 || l.chars().count() > 240 || l.contains('?') || l.contains('？') ||
        l.contains('\n') || l.contains('`') || l.chars().any(|c| c.is_control()) { return None; }
    // Avoid putting obvious access credentials into long-lived prompt context.
    let blocked = ["비밀번호", "암호", "인증번호", "api 키", "api key", "apikey", "secret", "password", "token", "credential", "private key", "bearer ", "sk-"];
    if blocked.iter().any(|s| lower.contains(s)) { return None; }
    let uncertainty = ["할까", "일까", "생각 중", "고민", "미정", "아직", "가능하면", "제안", "검토", "예정", "가정", "예를 들어", "만약", "아니라면", "아닌가", "이번만", "이번에는", "오늘만", "한 번만", "예시", "예를 들면"];
    if uncertainty.iter().any(|s| lower.contains(s)) { return None; }
    if ["결정했", "확정했", "선택했", "결정했다", "확정됐다", "결정됨", "확정됨"].iter().any(|s| lower.contains(s)) {
        return Some("decision");
    }
    let scope = ["항상", "앞으로", "기본적으로", "기본은", "기본값은", "기본 모델은", "선호해", "선호합니다", "prefer ", "always "];
    let directive = ["해줘", "해주세요", "해 주세요", "사용해", "써줘", "써 주세요", "보내줘", "보내 주세요", "해라", "한다", "합니다", "좋아", "선호", "이다", "입니다", "하지마", "하지 마", "사용하지", "로 해", "으로 해", "prefer ", "always "];
    if scope.iter().any(|s| lower.contains(s)) && directive.iter().any(|s| lower.contains(s)) { Some("preference") } else { None }
}

fn entries(db: &Connection) -> rusqlite::Result<Vec<Entry>> {
    let mut stmt = db.prepare("SELECT id, kind, text FROM memory ORDER BY id DESC")?;
    let rows = stmt.query_map([], |r| Ok(Entry { id:r.get(0)?, kind:r.get(1)?, text:r.get(2)? }))?.collect();
    rows
}
fn run() -> Result<(), Box<dyn std::error::Error>> {
    let dir = env::args().nth(1).ok_or("missing state directory")?;
    let path = Path::new(&dir);
    if !path.is_absolute() || !path.is_dir() { return Err("invalid state directory".into()); }
    let mut input = String::new();
    io::stdin().take(210_000).read_to_string(&mut input)?;
    let req: Request = serde_json::from_str(&input)?;
    let db = Connection::open(path.join("memory.sqlite3"))?;
    db.busy_timeout(Duration::from_secs(2))?;
    db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA secure_delete=ON; CREATE TABLE IF NOT EXISTS memory (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, text TEXT NOT NULL UNIQUE);")?;
    match req.op.as_str() {
        "capture" => {
            // Process short standalone statements only; never ingest code blocks or quotes.
            if !req.text.contains("```") && req.text.lines().count() <= 32 {
                for line in req.text.lines() {
                    let line = line.trim();
                    if line.starts_with('>') || line.starts_with('"') || line.starts_with('“') { continue; }
                    if let Some(kind) = classify(line) {
                        db.execute("INSERT INTO memory(kind,text) VALUES(?1,?2) ON CONFLICT(text) DO NOTHING", params![kind, line])?;
                    }
                }
            }
            println!("{{}}");
        }
        "list" => println!("{}", serde_json::to_string(&entries(&db)?)?),
        "delete" => { db.execute("DELETE FROM memory WHERE id = ?1", [req.id])?; db.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)")?; println!("{{}}"); }
        "clear" => { db.execute("DELETE FROM memory", [])?; db.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)")?; println!("{{}}"); }
        "context" => {
            let words: Vec<_> = req.text.split(|c: char| !c.is_alphanumeric()).filter(|s| s.chars().count() >= 2).collect();
            let mut chosen = Vec::new(); let mut chars = 0;
            for e in entries(&db)?.into_iter().take(200) {
                if e.kind == "decision" && !words.iter().any(|w| e.text.contains(w)) { continue; }
                let len = e.text.chars().count();
                if chars + len > 800 || chosen.len() >= 8 { continue; }
                chars += len; chosen.push(e);
            }
            println!("{}", serde_json::to_string(&chosen)?);
        }
        _ => return Err("invalid operation".into()),
    }
    Ok(())
}
fn main() {
    if env::args().nth(1).as_deref() == Some("--sso-verify") {
        if sso::run().is_err() { std::process::exit(1); }
    } else if env::args().nth(1).as_deref() == Some("--queue") {
        if queue::run().is_err() { std::process::exit(1); }
    } else if env::args().nth(1).as_deref() == Some("--openai-proxy") {
        if proxy::run().is_err() { std::process::exit(1); }
    } else if env::args().nth(1).as_deref() == Some("--gateway-policy") {
        if gateway::run().is_err() { std::process::exit(1); }
    } else if env::args().nth(1).as_deref() == Some("--metrics") {
        if metrics::run().is_err() { std::process::exit(1); }
    } else if env::args().nth(1).as_deref() == Some("--ollama") {
        if ollama::run().is_err() { std::process::exit(1); }
    } else if run().is_err() { eprintln!("memory operation failed"); std::process::exit(1); }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test] fn conservative_classification() {
        assert_eq!(classify("항상 한국어로 대답해줘"), Some("preference"));
        assert_eq!(classify("기본 모델은 Luna로 결정했어"), Some("decision"));
        assert_eq!(classify("항상 hello@example.com 으로 이메일을 보내줘"), Some("preference"));
        assert_eq!(classify("항상 20261222 형식으로 날짜를 써줘"), Some("preference"));
        assert_eq!(classify("항상 건강 관련 답변은 한국어로 해줘"), Some("preference"));
        assert_eq!(classify("항상 https://example.com 을 사용해줘"), Some("preference"));
        for s in ["항상 한국어로 답할까?", "아직 영어로 결정했는지 고민 중", "항상 API 키는 sk-123으로 해줘", "항상 비밀번호는 1234로 해줘", "항상 알려줘\nsecret", "오늘 날씨는 어때"] { assert_eq!(classify(s), None, "{s}"); }
    }
}
