//! Local-only Ollama model discovery. No credentials cross this boundary.
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::{io::{self, Read}, thread};

#[derive(Deserialize)]
struct Request { action:String, origin:String, #[serde(default)] id:String }

fn valid_origin(origin:&str)->bool {
    origin.strip_prefix("http://127.0.0.1:").map(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit())).unwrap_or(false)
}
fn valid_name(name:&str)->bool {
    if name.is_empty() || name.len()>160 || !name.is_ascii() { return false; }
    let lower=name.to_ascii_lowercase();
    if lower.ends_with(":cloud") || lower.ends_with("-cloud") || name=="__proto__" { return false; }
    let mut tags=name.split(':');
    let path=tags.next().unwrap_or(""); let tag=tags.next();
    if tags.next().is_some() { return false; }
    fn segment(s:&str)->bool {
        let mut bytes=s.bytes();
        matches!(bytes.next(),Some(b) if b.is_ascii_alphanumeric()) && bytes.all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
    }
    path.split('/').all(segment) && tag.map(segment).unwrap_or(true)
}
fn truthy(v:Option<&Value>)->bool {
    match v { None | Some(Value::Null) | Some(Value::Bool(false)) => false,
        Some(Value::String(s)) => !s.is_empty(), Some(Value::Number(n)) => n.as_f64().map(|x|x!=0.0).unwrap_or(false), _ => true }
}
fn fetch(request:minreq::Request)->Option<Value> {
    let mut response=request.with_follow_redirects(false).send_lazy().ok()?;
    if !(200..300).contains(&response.status_code) { return None; }
    let mut bytes=Vec::new();
    response.by_ref().take(4_194_305).read_to_end(&mut bytes).ok()?;
    if bytes.len()>4_194_304 { return None; }
    serde_json::from_slice(&bytes).ok()
}
fn inventory(origin:&str)->Vec<String> {
    let Some(value)=fetch(minreq::get(format!("{origin}/api/tags")).with_timeout(3)) else { return Vec::new(); };
    let Some(items)=value.get("models").and_then(Value::as_array) else { return Vec::new(); };
    items.iter().filter(|m|!truthy(m.get("remote_host")) && !truthy(m.get("remote_model")))
        .filter_map(|m|m.get("name").and_then(Value::as_str))
        .filter(|s|valid_name(s)).map(str::to_owned).collect()
}
fn show(origin:&str,name:&str)->Option<Value> {
    let body=serde_json::to_vec(&json!({"model":name})).ok()?;
    let value=fetch(minreq::post(format!("{origin}/api/show")).with_header("content-type","application/json").with_body(body).with_timeout(4))?;
    if truthy(value.get("remote_host")) || truthy(value.get("remote_model")) { return None; }
    let caps=value.get("capabilities")?.as_array()?;
    if !caps.iter().any(|v|v.as_str()==Some("completion")) { return None; }
    let vision=caps.iter().any(|v|v.as_str()==Some("vision"));
    let tools=caps.iter().any(|v|v.as_str()==Some("tools"));
    let context=value.get("parameters").and_then(Value::as_str).and_then(|p|p.lines().find_map(|line| {
        let suffix=line.strip_prefix("num_ctx")?;
        if !suffix.starts_with(char::is_whitespace) { return None; }
        let digits: String=suffix.trim_start().chars().take_while(|c|c.is_ascii_digit()).collect();
        digits.parse::<u64>().ok()
    })).filter(|v|*v>0).unwrap_or(65536);
    Some(json!({"name":name,"tool_call":tools,"attachment":vision,"modalities":{"input":if vision {vec!["text","image"]} else {vec!["text"]},"output":["text"]},"limit":{"context":context,"output":8192u64.min(context/4)}}))
}
fn discover(origin:&str)->Value {
    let names=inventory(origin);
    let mut jobs=Vec::new();
    for name in names.into_iter().take(32) {
        let origin=origin.to_owned();
        jobs.push(thread::spawn(move || show(&origin,&name).map(|model|(name,model))));
    }
    let mut models=Map::new();
    for job in jobs { if let Ok(Some((name,model)))=job.join() { models.insert(name,model); } }
    json!({"origin":origin,"models":models})
}
pub fn run()->Result<(),Box<dyn std::error::Error>> {
    let mut input=String::new();io::stdin().take(4096).read_to_string(&mut input)?;
    let req:Request=serde_json::from_str(&input)?;
    if !valid_origin(&req.origin) { return Err("invalid endpoint".into()); }
    let result=match req.action.as_str() {
        "discover"=>discover(&req.origin),
        "available"=>json!(inventory(&req.origin).iter().any(|name|name==&req.id)),
        _=>return Err("invalid action".into()),
    };
    println!("{}",serde_json::to_string(&json!({"result":result}))?);
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test] fn endpoints_and_names_are_restricted() {
        assert!(valid_origin("http://127.0.0.1:11434"));
        for value in ["http://example.com:11434","http://127.0.0.1:123/path","http://127.0.0.1:12@evil","https://127.0.0.1:22"] { assert!(!valid_origin(value)); }
        for value in ["llama:latest","team/text:8b","test-9"] { assert!(valid_name(value)); }
        for value in ["/tmp","team//x","../x","test:cloud","bad-cloud","__proto__","x:abc:xyz","-invalid"] { assert!(!valid_name(value)); }
    }
}
