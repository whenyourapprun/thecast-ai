//! Verify existing THECAST-AI SSO cookies with the shared signing key.
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use ring::hmac;
use serde_json::{json, Value};
use std::{io::{self, BufRead, Write}, time::{SystemTime, UNIX_EPOCH}};
use subtle::ConstantTimeEq;

fn truthy(value:Option<&Value>)->bool {
    match value { None|Some(Value::Null)|Some(Value::Bool(false))=>false,
        Some(Value::String(s))=>!s.is_empty(),Some(Value::Number(n))=>n.as_f64().map(|v|v!=0.0).unwrap_or(false),_=>true }
}
fn verify(cookie:&str,secret:&str,now:f64,idle:f64,ttl:f64)->Option<Value>{
    let (payload,mac)=cookie.rsplit_once('.')?;
    let key=hmac::Key::new(hmac::HMAC_SHA256,secret.as_bytes());
    let expected=URL_SAFE_NO_PAD.encode(hmac::sign(&key,payload.as_bytes()).as_ref());
    if mac.len()!=expected.len() || !bool::from(mac.as_bytes().ct_eq(expected.as_bytes())) {return None;}
    let decoded=URL_SAFE_NO_PAD.decode(payload).ok()?;
    let data:Value=serde_json::from_slice(&decoded).ok()?;
    let x=data.get("x").and_then(Value::as_f64);
    let expiry=match data.get("ox").and_then(Value::as_f64) {
        Some(ox) if ox!=0.0=>{let last=data.get("activeAt").and_then(Value::as_f64).unwrap_or(ox-ttl);ox.min(last+idle)},
        _=>x?,
    };
    if !expiry.is_finite() || expiry<=now || !truthy(data.get("e")){return None;}
    Some(data)
}
pub fn run()->io::Result<()> {
    let stdin=io::stdin();let mut lines=stdin.lock().lines();let mut out=io::BufWriter::new(io::stdout().lock());
    let first=lines.next().ok_or(io::ErrorKind::InvalidData)??;
    if first.len()>65536{return Err(io::ErrorKind::InvalidData.into());}
    let config:Value=serde_json::from_str(&first)?;
    let secret=config.get("secret").and_then(Value::as_str).ok_or(io::ErrorKind::InvalidData)?;
    let idle=config.get("idleMs").and_then(Value::as_f64).ok_or(io::ErrorKind::InvalidData)?;
    let ttl=config.get("ttlMs").and_then(Value::as_f64).ok_or(io::ErrorKind::InvalidData)?;
    serde_json::to_writer(&mut out,&json!({"ready":true}))?;writeln!(&mut out)?;out.flush()?;
    for line in lines {
        let line=line?;if line.len()>65536{return Err(io::ErrorKind::InvalidData.into());}
        let req:Value=serde_json::from_str(&line)?;let id=req.get("id").and_then(Value::as_u64).ok_or(io::ErrorKind::InvalidData)?;
        let cookie=req.get("cookie").and_then(Value::as_str).unwrap_or("");
        let now=SystemTime::now().duration_since(UNIX_EPOCH).map_err(|_|io::ErrorKind::InvalidData)?.as_millis() as f64;
        serde_json::to_writer(&mut out,&json!({"id":id,"session":verify(cookie,secret,now,idle,ttl)}))?;writeln!(&mut out)?;out.flush()?;
    }Ok(())
}
#[cfg(test)] mod tests {use super::*;#[test]fn signed_session_expiry(){
    let secret="fixture";let data=json!({"e":"a@example.test","x":1000,"ox":900,"activeAt":500});
    let payload=URL_SAFE_NO_PAD.encode(serde_json::to_vec(&data).unwrap());
    let mac=URL_SAFE_NO_PAD.encode(hmac::sign(&hmac::Key::new(hmac::HMAC_SHA256,secret.as_bytes()),payload.as_bytes()).as_ref());
    let cookie=format!("{payload}.{mac}");assert_eq!(verify(&cookie,secret,600.0,200.0,700.0),Some(data));
    assert!(verify(&cookie,secret,701.0,200.0,700.0).is_none());assert!(verify(&cookie,"different",600.0,200.0,700.0).is_none());
}}
