//! Per-engine queue state. Messages remain in memory, matching the old queue.
use serde_json::{json, Map, Value};
use std::{collections::{HashMap,HashSet,VecDeque},io::{self,BufRead,Write}};

struct Item { key:String, payload:Value, bytes:u64 }
#[derive(Default)]
struct Session { active:Option<Value>, items:Vec<Item>, paused:String, failures:u64 }
#[derive(Default)]
struct Queue { sessions:HashMap<String,Session>, receipts:HashSet<String>, receipt_order:VecDeque<String>, waiting:u64 }
fn model(payload:&Value)->String { format!("{}/{}",payload["model"]["providerID"].as_str().unwrap_or(""),payload["model"]["modelID"].as_str().unwrap_or("")) }
fn text_prefix(text:&str)->String {String::from_utf16_lossy(&text.encode_utf16().take(140).collect::<Vec<_>>())}
fn snapshot(s:Option<&Session>)->Value {
    let mut out=Map::new();
    if let Some(active)=s.and_then(|x|x.active.as_ref()) {
        if let Some(start)=active.get("startedAt") {out.insert("startedAt".into(),start.clone());}
        if let Some(state)=s {if state.paused.is_empty() && !state.items.is_empty() {
            if let Some(v)=active.get("messageID"){out.insert("turn".into(),v.clone());}
            if let Some(v)=active.get("model"){out.insert("activeModel".into(),v.clone());}
        }}
    }
    out.insert("paused".into(),json!(s.map(|x|x.paused.as_str()).unwrap_or("")));
    let mut items=Vec::new();
    if let Some(state)=s { for item in &state.items {
        let parts=item.payload.get("parts").and_then(Value::as_array);
        let first=parts.and_then(|p|p.first()).and_then(|p|p.get("text")).and_then(Value::as_str).unwrap_or("");
        let second=parts.and_then(|p|p.get(1));
        let image=second.and_then(|p|p.get("mime")).and_then(Value::as_str).map(|v|v.starts_with("image/")).unwrap_or(false)
            || second.and_then(|p|p.get("url")).and_then(Value::as_str).map(|v|v.starts_with("data:image/")).unwrap_or(false);
        let mut item_view=Map::new();item_view.insert("key".into(),json!(item.key));item_view.insert("text".into(),json!(text_prefix(first)));
        item_view.insert("image".into(),json!(image));item_view.insert("model".into(),json!(model(&item.payload)));
        if let Some(filename)=second.and_then(|p|p.get("filename")) {item_view.insert("filename".into(),filename.clone());}
        items.push(Value::Object(item_view));
    }}
    out.insert("items".into(),Value::Array(items));Value::Object(out)
}
fn view(queue:&Queue,id:&str)->Value {
    let s=queue.sessions.get(id);let active=s.and_then(|x|x.active.as_ref());
    let active_meta=active.map(|v|json!({"messageID":v.get("messageID"),"model":v.get("model"),"retried":v.get("retried").and_then(Value::as_bool).unwrap_or(false)}));
    json!({"snapshot":snapshot(s),"active":active_meta,"itemCount":s.map(|x|x.items.len()).unwrap_or(0),"failures":s.map(|x|x.failures).unwrap_or(0)})
}
fn string<'a>(v:&'a Value,key:&str)->Result<&'a str,&'static str>{v.get(key).and_then(Value::as_str).ok_or("invalid")}
impl Queue {
    fn remember(&mut self,id:&str,token:Option<&str>) {
        if let Some(token)=token {let key=format!("{id}/{token}");if self.receipts.insert(key.clone()){self.receipt_order.push_back(key);}
            while self.receipt_order.len()>2048 {if let Some(k)=self.receipt_order.pop_front(){self.receipts.remove(&k);}}}
    }
    fn cleanup(&mut self,id:&str) {if self.sessions.get(id).map(|s|s.active.is_none()&&s.items.is_empty()).unwrap_or(false){self.sessions.remove(id);}}
    fn execute(&mut self,req:&Value)->Result<Value,&'static str> {
        let op=string(req,"op")?;if op=="ping" {return Ok(json!(true));}
        let id=string(req,"session")?;
        match op {
            "view"=>Ok(view(self,id)),
            "seen"=>Ok(json!(req.get("token").and_then(Value::as_str).map(|t|self.receipts.contains(&format!("{id}/{t}"))).unwrap_or(false))),
            "enqueue"=>{
                let bytes=req.get("bytes").and_then(Value::as_u64).ok_or("invalid")?;
                let s=self.sessions.entry(id.to_owned()).or_default();
                if s.items.len()>=20 || self.waiting.checked_add(bytes).map(|v|v>64*1024*1024).unwrap_or(true){return Err("full");}
                s.items.push(Item{key:string(req,"key")?.into(),payload:req.get("payload").ok_or("invalid")?.clone(),bytes});self.waiting+=bytes;
                self.remember(id,req.get("token").and_then(Value::as_str));Ok(view(self,id))
            }
            "activate"=>{
                let active=req.get("active").ok_or("invalid")?.clone();self.sessions.entry(id.to_owned()).or_default().active=Some(active);
                self.remember(id,req.get("token").and_then(Value::as_str));Ok(view(self,id))
            }
            "active"=>Ok(self.sessions.get(id).and_then(|s|s.active.clone()).unwrap_or(Value::Null)),
            "item"=>{
                let s=self.sessions.get(id).ok_or("missing")?;
                let item=if let Some(k)=req.get("key").and_then(Value::as_str){s.items.iter().find(|i|i.key==k)}else{s.items.first()}.ok_or("missing")?;
                Ok(json!({"key":item.key,"payload":item.payload}))
            }
            "complete"=>{
                if let Some(s)=self.sessions.get_mut(id){s.active=None;if req.get("error").and_then(Value::as_bool).unwrap_or(false){s.paused="이전 작업이 중지되었거나 실패했습니다.".into();}}
                self.cleanup(id);Ok(view(self,id))
            }
            "sent"=>{
                let s=self.sessions.get_mut(id).ok_or("missing")?;
                if s.items.first().map(|i|i.key.as_str())!=Some(string(req,"key")?){return Err("missing");}
                let item=s.items.remove(0);self.waiting=self.waiting.saturating_sub(item.bytes);
                s.active=Some(req.get("active").ok_or("invalid")?.clone());Ok(view(self,id))
            }
            "steered"=>{
                let s=self.sessions.get_mut(id).ok_or("missing")?;let key=string(req,"key")?;
                let i=s.items.iter().position(|x|x.key==key).ok_or("missing")?;
                let active=s.active.as_mut().and_then(Value::as_object_mut).ok_or("missing")?;
                active.insert("messageID".into(),json!(string(req,"messageID")?));s.failures=0;
                let item=s.items.remove(i);self.waiting=self.waiting.saturating_sub(item.bytes);Ok(view(self,id))
            }
            "pause"=>{
                if let Some(s)=self.sessions.get_mut(id){if req.get("clear").and_then(Value::as_bool).unwrap_or(false){s.active=None;}s.paused=string(req,"reason")?.into();}
                self.cleanup(id);Ok(view(self,id))
            }
            "failures"=>{
                if let Some(s)=self.sessions.get_mut(id){
                    if req.get("reset").and_then(Value::as_bool).unwrap_or(false){s.failures=0;}else{s.failures+=1;if s.failures>=5{s.active=None;s.paused="작업 상태를 확인하지 못했습니다.".into();}}
                }
                self.cleanup(id);Ok(view(self,id))
            }
            "remove"=>{
                let s=self.sessions.get_mut(id).ok_or("missing")?;let key=string(req,"key")?;
                let index=s.items.iter().position(|x|x.key==key).ok_or("missing")?;let item=s.items.remove(index);self.waiting=self.waiting.saturating_sub(item.bytes);
                self.cleanup(id);Ok(view(self,id))
            }
            "resume"=>{
                let s=self.sessions.get_mut(id).ok_or("missing")?;if s.items.is_empty(){return Err("missing");}s.paused.clear();s.failures=0;Ok(view(self,id))
            }
            _=>Err("invalid"),
        }
    }
}
pub fn run()->io::Result<()> {
    let mut q=Queue::default();let stdin=io::stdin();let mut out=io::BufWriter::new(io::stdout().lock());
    for line in stdin.lock().lines(){let line=line?;if line.len()>70*1024*1024{return Err(io::Error::new(io::ErrorKind::InvalidData,"request too large"));}
        let req:Value=serde_json::from_str(&line)?;let id=req.get("id").and_then(Value::as_u64).ok_or(io::ErrorKind::InvalidData)?;
        let result=match q.execute(&req){Ok(value)=>json!({"id":id,"result":value}),Err(code)=>json!({"id":id,"error":code})};
        serde_json::to_writer(&mut out,&result)?;writeln!(&mut out)?;out.flush()?;
    }Ok(())
}
#[cfg(test)]
mod tests {use super::*;#[test]fn bounds_and_receipts(){let mut q=Queue::default();
    let req=json!({"op":"enqueue","session":"ses_a","token":"t","key":"k","bytes":3,"payload":{"model":{"providerID":"x","modelID":"y"},"parts":[{"text":"hello"}]}});
    assert!(q.execute(&req).is_ok());assert_eq!(q.execute(&json!({"op":"seen","session":"ses_a","token":"t"})).unwrap(),true);
    assert_eq!(snapshot(q.sessions.get("ses_a"))["items"][0]["model"],"x/y");
    assert!(q.execute(&json!({"op":"enqueue","session":"ses_b","key":"x","bytes":67108865,"payload":{}})).is_err());
    assert!(q.execute(&json!({"op":"remove","session":"ses_a","key":"k"})).is_ok());assert_eq!(q.waiting,0);
}}
