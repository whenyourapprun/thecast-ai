//! THECAST-AI gateway policy. The shared SSO service verifies sessions first.
use serde::Deserialize;
use serde_json::{json, Value};
use std::io::{self, BufRead, Write};

#[derive(Deserialize)]
#[serde(rename_all="camelCase")]
struct Request {
    id: u64,
    method: String,
    path: String,
    #[serde(default)] session_email: Option<String>,
    #[serde(default)] owner: Option<String>,
    #[serde(default)] origin: Option<String>,
    #[serde(default)] content_type: Option<String>,
    #[serde(default)] thecast: Option<String>,
}
fn decide(req:&Request)->Value {
    let page=req.path=="/opencode" || req.path=="/opencode/";
    let signed=req.session_email.as_ref().filter(|s|!s.is_empty());
    let owner=req.owner.as_ref().filter(|s|!s.is_empty());
    if signed.is_none() {
        let status=if page && req.method=="GET" {302} else {401};
        return json!({"id":req.id,"status":status,"login":owner.is_some() && req.path=="/opencode/ready","location":if status==302 {Some("/__sso/login?next=%2Fopencode%2F")} else {None}});
    }
    if owner.is_none() || signed!=owner { return json!({"id":req.id,"status":403,"ownerDenied":true}); }
    if req.path=="/opencode" { return json!({"id":req.id,"status":302,"location":"/opencode/"}); }
    let api=req.path=="/opencode/api";
    if api && (req.origin.as_deref()!=Some("https://llm.blacksmithio.com") || req.content_type.as_deref()!=Some("application/json") || req.thecast.as_deref()!=Some("1")) {
        return json!({"id":req.id,"status":403});
    }
    if req.method != if api {"POST"} else {"GET"} { return json!({"id":req.id,"status":405}); }
    json!({"id":req.id,"status":0})
}
pub fn run()->io::Result<()> {
    let mut output=io::BufWriter::new(io::stdout().lock());
    for line in io::stdin().lock().lines() {
        let line=line?;
        if line.len()>65536 { return Err(io::Error::new(io::ErrorKind::InvalidData,"request too large")); }
        let req:Request=serde_json::from_str(&line)?;
        serde_json::to_writer(&mut output,&decide(&req))?;
        writeln!(&mut output)?;output.flush()?;
    }
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    fn fixture()->Request { Request{id:1,method:"GET".into(),path:"/opencode/".into(),session_email:None,owner:Some("a".into()),origin:None,content_type:None,thecast:None} }
    #[test] fn enforces_owner_origin_and_methods() {
        let mut r=fixture();assert_eq!(decide(&r)["status"],302);
        r.path="/opencode/ready".into();assert_eq!(decide(&r)["status"],401);assert_eq!(decide(&r)["login"],true);
        r.session_email=Some("other".into());assert_eq!(decide(&r)["status"],403);
        r.session_email=Some("a".into());r.path="/opencode/api".into();r.method="POST".into();assert_eq!(decide(&r)["status"],403);
        r.origin=Some("https://llm.blacksmithio.com".into());r.content_type=Some("application/json".into());r.thecast=Some("1".into());assert_eq!(decide(&r)["status"],0);
        r.method="GET".into();assert_eq!(decide(&r)["status"],405);
    }
}
