//! Local OpenAI streaming proxy with model-aware key rotation.
//! Credentials arrive only over the parent process's private stdin.
use axum::{body::{to_bytes, Body}, extract::{Request, State}, http::{header, HeaderMap, HeaderValue, Response, StatusCode}, Router};
use serde::{Deserialize, Serialize};
use std::{fs, io::{self, BufRead, Write}, net::Ipv4Addr, path::PathBuf, sync::{Arc, Mutex}, time::{Instant, SystemTime, UNIX_EPOCH}};
use subtle::ConstantTimeEq;
use tokio::io::AsyncReadExt;

#[derive(Deserialize)]
struct Account { key:String, endpoint:String, #[serde(default)] models:Vec<String> }
#[derive(Deserialize)]
#[serde(rename_all="camelCase")]
struct Config { token:String, accounts:Vec<Account>, cooldown_ms:u64, #[serde(default)] stats_file:Option<String> }
#[derive(Deserialize)]
struct RequestRouting { model:Option<String>, prompt_cache_key:Option<String> }
#[derive(Deserialize)]
struct ErrorOnly { error:Option<ErrorCode> }
#[derive(Deserialize)]
struct ErrorCode { code:Option<String> }
#[derive(Clone)]
struct Quota { body:String, content_type:Option<HeaderValue> }
#[derive(Default)]
struct AccountState { retry_at:u64, probing:bool, last_quota:Option<Quota> }
struct Pool { accounts:Vec<AccountState>, next:usize }
#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all="camelCase", default)]
struct KeyStats {
    id:String, attempts:u64, successes:u64, failures:u64, quota_failures:u64,
    last_attempt_at:u64, last_success_at:u64, last_failure_at:u64,
    last_status:Option<u16>, last_model:Option<String>, cooldown_until:u64,
}
#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all="camelCase", default)]
struct UsageStats { version:u64, updated_at:u64, accounts:Vec<KeyStats> }
struct App { token:Vec<u8>, accounts:Vec<Account>, cooldown:u64, start:Instant, pool:Mutex<Pool>, stats_file:Option<PathBuf>, stats:Mutex<UsageStats>, client:reqwest::Client }
fn wall_now()->u64 { SystemTime::now().duration_since(UNIX_EPOCH).map(|d|d.as_millis().min(u64::MAX as u128) as u64).unwrap_or(0) }
fn normalize_stats(mut stats:UsageStats, count:usize)->UsageStats {
    stats.version=1; stats.accounts.resize_with(count, KeyStats::default); stats.accounts.truncate(count);
    for (index,item) in stats.accounts.iter_mut().enumerate() {
        item.id=format!("paid{}",index+1);
        if item.last_model.as_ref().map(|m|m.len()>160).unwrap_or(false) { item.last_model=None; }
    }
    stats
}
fn load_stats(path:&Option<PathBuf>, count:usize)->UsageStats {
    let loaded=path.as_ref().and_then(|p|fs::read_to_string(p).ok()).and_then(|raw|serde_json::from_str(&raw).ok()).unwrap_or_default();
    normalize_stats(loaded,count)
}
fn save_stats(app:&App, stats:&UsageStats) {
    let Some(path)=&app.stats_file else { return; };
    let Some(parent)=path.parent() else { return; };
    if fs::create_dir_all(parent).is_err() { return; }
    let tmp=path.with_extension(format!("json.tmp-{}",std::process::id()));
    if let Ok(raw)=serde_json::to_string(stats) {
        if fs::write(&tmp,raw).is_ok() { let _=fs::rename(&tmp,path); }
    }
}
fn record_attempt(app:&App,index:usize,model:Option<&str>) {
    let mut stats=app.stats.lock().unwrap_or_else(|e|e.into_inner());
    let at=wall_now(); let item=&mut stats.accounts[index];
    item.attempts=item.attempts.saturating_add(1); item.last_attempt_at=at; item.last_model=model.map(str::to_owned);
    stats.updated_at=at; save_stats(app,&stats);
}
fn record_outcome(app:&App,index:usize,status:Option<u16>,quota:bool,cooldown_until:u64) {
    let mut stats=app.stats.lock().unwrap_or_else(|e|e.into_inner());
    let at=wall_now(); let item=&mut stats.accounts[index]; item.last_status=status;
    if status.map(|code|(200..300).contains(&code)).unwrap_or(false) {
        item.successes=item.successes.saturating_add(1); item.last_success_at=at; item.cooldown_until=0;
    } else {
        item.failures=item.failures.saturating_add(1); item.last_failure_at=at;
        if quota { item.quota_failures=item.quota_failures.saturating_add(1); }
        if cooldown_until>0 { item.cooldown_until=cooldown_until; }
    }
    stats.updated_at=at; save_stats(app,&stats);
}
fn now(app:&App)->u64 { app.start.elapsed().as_millis().min(u64::MAX as u128) as u64 + 1 }
fn lock(app:&App)->std::sync::MutexGuard<'_,Pool> { app.pool.lock().unwrap_or_else(|e|e.into_inner()) }
struct Probe { app:Arc<App>, index:usize, active:bool, finished:bool }
impl Drop for Probe {
    fn drop(&mut self) {
        if self.active { let mut pool=lock(&self.app); let item=&mut pool.accounts[self.index]; item.probing=false; if !self.finished { item.retry_at=now(&self.app).saturating_add(self.app.cooldown); } }
    }
}
fn reply(status:StatusCode, body:impl Into<Body>)->Response<Body> { Response::builder().status(status).body(body.into()).unwrap() }
fn quota_response(app:&App, eligible:&[usize])->Response<Body> {
    let pool=lock(app);
    let last=eligible.iter().filter_map(|i|pool.accounts[*i].last_quota.as_ref()).last();
    let at=eligible.iter().filter_map(|i|{let v=&pool.accounts[*i];v.last_quota.as_ref().map(|_|v.retry_at)}).min();
    let mut builder=Response::builder().status(StatusCode::TOO_MANY_REQUESTS);
    builder=builder.header(header::CONTENT_TYPE,last.and_then(|q|q.content_type.clone()).unwrap_or_else(||HeaderValue::from_static("application/json")));
    if let Some(at)=at { let remaining=at.saturating_sub(now(app)); builder=builder.header(header::RETRY_AFTER,((remaining+999)/1000).max(1).to_string()); }
    builder.body(Body::from(last.map(|q|q.body.clone()).unwrap_or_else(||"{\"error\":{\"code\":\"insufficient_quota\",\"message\":\"No API account is currently available.\"}}".into()))).unwrap()
}
fn preferred_index(prompt_cache_key:Option<&str>, eligible:&[usize])->Option<usize> {
    let key=prompt_cache_key.filter(|value|!value.is_empty() && value.len()<=160)?;
    if eligible.is_empty() { return None; }
    // OpenCode uses the session ID as prompt_cache_key. Keep one task on one
    // account so its prompt cache and rate-limit behaviour stay coherent;
    // different tasks still spread across accounts. Quota failover below can
    // temporarily move a task when its preferred account is unavailable.
    let mut hash=0xcbf29ce484222325u64;
    for byte in key.bytes() { hash^=byte as u64; hash=hash.wrapping_mul(0x100000001b3); }
    Some(eligible[(hash as usize)%eligible.len()])
}
fn select(app:&Arc<App>, attempted:&[usize], eligible:&[usize], preferred:Option<usize>)->Option<(usize,Probe)> {
    let mut pool=lock(app);let len=app.accounts.len();
    let mut order=Vec::with_capacity(len);
    if let Some(index)=preferred { order.push(index); }
    for offset in 0..len {
        let index=(pool.next+offset)%len;
        if !order.contains(&index) { order.push(index); }
    }
    for index in order {
        let item=&pool.accounts[index];
        if !eligible.contains(&index)||attempted.contains(&index)||item.probing||item.retry_at>now(app) { continue; }
        let probe=item.retry_at!=0;
        if probe { pool.accounts[index].probing=true; }
        if preferred.is_none() { pool.next=(index+1)%len; }
        return Some((index,Probe{app:Arc::clone(app),index,active:probe,finished:false}));
    }
    None
}
const QUOTA_CODES:[&str;6]=["insufficient_quota","credit_balance_exhausted","organization_spend_limit_exceeded","project_spend_limit_exceeded","api_key_spend_limit_exceeded","organization_usage_limit_exceeded"];
fn is_quota(body:&str)->bool {
    let code=serde_json::from_str::<ErrorOnly>(body).ok().and_then(|v|v.error?.code);
    code.as_deref().map(|code|QUOTA_CODES.contains(&code)).unwrap_or(false)
}
fn stream_quota_code(body:&str)->Option<&'static str> {
    // A quota rejection can arrive as an SSE error event after HTTP 200.
    // Only inspect the prefix before any model output, so quoted text in an
    // answer can never trigger a replay on another account.
    let output_at=["response.output_item.added","response.output_text.delta","response.function_call_arguments.delta","response.reasoning_summary_text.delta"].iter().filter_map(|marker|body.find(marker)).min().unwrap_or(body.len());
    let prefix=&body[..output_at];
    if !prefix.contains("\"type\":\"error\"") && !prefix.contains("\"type\": \"error\"") { return None; }
    QUOTA_CODES.iter().copied().find(|code|prefix.contains(&format!("\"code\":\"{}\"",code)) || prefix.contains(&format!("\"code\": \"{}\"",code)))
}
fn stream_prefix_ready(body:&str)->bool {
    ["response.output_item.added","response.output_text.delta","response.function_call_arguments.delta","response.reasoning_summary_text.delta","response.completed","response.failed","response.incomplete","\"type\":\"error\"","\"type\": \"error\""].iter().any(|marker|body.contains(marker))
}
struct PrefixStream<S> { prefix:Option<Vec<u8>>, inner:std::pin::Pin<Box<S>> }
impl<S> futures_core::Stream for PrefixStream<S>
where S:futures_core::Stream<Item=Result<axum::body::Bytes,reqwest::Error>> {
    type Item=Result<axum::body::Bytes,reqwest::Error>;
    fn poll_next(mut self:std::pin::Pin<&mut Self>, cx:&mut std::task::Context<'_>)->std::task::Poll<Option<Self::Item>> {
        if let Some(prefix)=self.prefix.take() {
            if !prefix.is_empty() { return std::task::Poll::Ready(Some(Ok(axum::body::Bytes::from(prefix)))); }
        }
        self.inner.as_mut().poll_next(cx)
    }
}
fn selected_headers(from:&HeaderMap, names:&[header::HeaderName])->HeaderMap {
    let mut headers=HeaderMap::new();for name in names { if let Some(value)=from.get(name) { headers.insert(name.clone(),value.clone()); } }headers
}
async fn handle(State(app):State<Arc<App>>, req:Request)->Response<Body> {
    let auth=req.headers().get(header::AUTHORIZATION).map(|v|v.as_bytes()).unwrap_or(&[]);
    if auth.len()!=app.token.len() || !bool::from(auth.ct_eq(app.token.as_slice())) { return reply(StatusCode::UNAUTHORIZED,Body::empty()); }
    if req.method()!=axum::http::Method::POST || !matches!(req.uri().path(),"/v1/responses"|"/v1/responses/compact") { return reply(StatusCode::NOT_FOUND,Body::empty()); }
    let path=req.uri().path_and_query().map(|v|v.as_str()).unwrap_or("").trim_start_matches("/v1").to_owned();
    let content=req.headers().get(header::CONTENT_TYPE).cloned().unwrap_or_else(||HeaderValue::from_static("application/json"));
    let accept=req.headers().get(header::ACCEPT).cloned().unwrap_or_else(||HeaderValue::from_static("application/json"));
    let body=match to_bytes(req.into_body(),64*1024*1024).await { Ok(b)=>b,Err(_)=>return reply(StatusCode::PAYLOAD_TOO_LARGE,Body::empty()) };
    // Ignore message bodies while reading the model: JavaScript permits lone
    // UTF-16 surrogates in user text, which must not hide a valid model ID.
    let routing=serde_json::from_slice::<RequestRouting>(&body).ok();
    let model=routing.as_ref().and_then(|v|v.model.clone());
    let prompt_cache_key=routing.as_ref().and_then(|v|v.prompt_cache_key.clone());
    let known=model.as_ref().map(|m|app.accounts.iter().any(|a|a.models.contains(m))).unwrap_or(false);
    let eligible:Vec<_>=app.accounts.iter().enumerate().filter_map(|(i,a)|if !known || model.as_ref().map(|m|a.models.contains(m)).unwrap_or(false) {Some(i)} else {None}).collect();
    let preferred=preferred_index(prompt_cache_key.as_deref(),&eligible);
    let mut attempted=Vec::new();
    loop {
        let Some((index,mut probe))=select(&app,&attempted,&eligible,preferred) else { return quota_response(&app,&eligible); };
        attempted.push(index);let account=&app.accounts[index];
        record_attempt(&app,index,model.as_deref());
        let upstream=app.client.post(format!("{}{}",account.endpoint,path)).header(header::AUTHORIZATION,format!("Bearer {}",account.key))
            .header(header::CONTENT_TYPE,content.clone()).header(header::ACCEPT,accept.clone()).body(body.clone()).send().await;
        let mut response=match upstream {Ok(r)=>r,Err(_)=>{let cooldown_until=if probe.active {lock(&app).accounts[index].retry_at=now(&app).saturating_add(app.cooldown);probe.finished=true;wall_now().saturating_add(app.cooldown)} else {0};record_outcome(&app,index,None,false,cooldown_until);return reply(StatusCode::BAD_GATEWAY,Body::empty());}};
        if matches!(response.status().as_u16(),301|302|303|307|308) {
            let status=response.status().as_u16();
            let cooldown_until=if probe.active {lock(&app).accounts[index].retry_at=now(&app).saturating_add(app.cooldown);probe.finished=true;wall_now().saturating_add(app.cooldown)} else {0};
            record_outcome(&app,index,Some(status),false,cooldown_until);
            return reply(StatusCode::BAD_GATEWAY,Body::empty());
        }
        if response.status()==StatusCode::TOO_MANY_REQUESTS {
            let headers=selected_headers(response.headers(),&[header::CONTENT_TYPE,header::RETRY_AFTER,header::HeaderName::from_static("x-request-id")]);
            let bytes=match response.bytes().await {Ok(b)=>b,Err(_)=>{record_outcome(&app,index,Some(429),false,0);return reply(StatusCode::BAD_GATEWAY,Body::empty());}};
            let text=String::from_utf8_lossy(&bytes).into_owned();
            if is_quota(&text) {
                let mut pool=lock(&app);let item=&mut pool.accounts[index];item.retry_at=now(&app).saturating_add(app.cooldown);item.last_quota=Some(Quota{body:text,content_type:headers.get(header::CONTENT_TYPE).cloned()});
                probe.finished=true;drop(pool);record_outcome(&app,index,Some(429),true,wall_now().saturating_add(app.cooldown));continue;
            }
            let cooldown_until=if probe.active {lock(&app).accounts[index].retry_at=now(&app).saturating_add(app.cooldown);probe.finished=true;wall_now().saturating_add(app.cooldown)} else {0};
            record_outcome(&app,index,Some(429),false,cooldown_until);
            let mut result=reply(StatusCode::TOO_MANY_REQUESTS,text);*result.headers_mut()=headers;
            if !result.headers().contains_key(header::CONTENT_TYPE){result.headers_mut().insert(header::CONTENT_TYPE,HeaderValue::from_static("application/json"));}
            return result;
        }
        let status=response.status();
        let headers=selected_headers(response.headers(),&[header::CONTENT_TYPE,header::RETRY_AFTER,header::HeaderName::from_static("x-request-id")]);
        let mut prefix=Vec::new();
        let is_sse=headers.get(header::CONTENT_TYPE).and_then(|v|v.to_str().ok()).map(|v|v.contains("text/event-stream")).unwrap_or(false);
        if status.is_success() && is_sse {
            loop {
                let text=String::from_utf8_lossy(&prefix);
                if stream_quota_code(&text).is_some() || stream_prefix_ready(&text) || prefix.len()>=262_144 { break; }
                match tokio::time::timeout(std::time::Duration::from_secs(2),response.chunk()).await {
                    Ok(Ok(Some(chunk)))=>prefix.extend_from_slice(&chunk),
                    _=>break,
                }
            }
            if let Some(code)=stream_quota_code(&String::from_utf8_lossy(&prefix)) {
                let body=format!("{{\"error\":{{\"code\":\"{}\"}}}}",code);
                let mut pool=lock(&app);let item=&mut pool.accounts[index];item.retry_at=now(&app).saturating_add(app.cooldown);item.last_quota=Some(Quota{body,content_type:Some(HeaderValue::from_static("application/json"))});
                probe.finished=true;drop(pool);record_outcome(&app,index,Some(429),true,wall_now().saturating_add(app.cooldown));continue;
            }
        }
        if probe.active {
            let mut pool=lock(&app);let item=&mut pool.accounts[index];
            if status.is_success() { item.retry_at=0;item.last_quota=None; } else { item.retry_at=now(&app).saturating_add(app.cooldown); }
            probe.finished=true;
        }
        record_outcome(&app,index,Some(status.as_u16()),false,if probe.active && !status.is_success() {wall_now().saturating_add(app.cooldown)} else {0});
        let stream=PrefixStream{prefix:Some(prefix),inner:Box::pin(response.bytes_stream())};
        let mut result=Response::builder().status(status).body(Body::from_stream(stream)).unwrap();
        *result.headers_mut()=headers;return result;
    }
}
pub fn run()->Result<(),Box<dyn std::error::Error>> {
    let mut line=String::new();io::stdin().lock().read_line(&mut line)?;
    if line.len()>65_536 {return Err("invalid configuration".into());}
    let config:Config=serde_json::from_str(&line)?;
    if config.token.is_empty() || config.accounts.is_empty() || config.accounts.len()>8 {return Err("invalid configuration".into());}
    let mut builder=reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).retry(reqwest::retry::never()).no_proxy();
    if let Some(path)=std::env::var_os("NODE_EXTRA_CA_CERTS") {
        if let Ok(bytes)=std::fs::read(path) { if let Ok(certs)=reqwest::Certificate::from_pem_bundle(&bytes) {
            for cert in certs { builder=builder.add_root_certificate(cert); }
        }}
    }
    let client=builder.build()?;
    let pool=Pool{accounts:(0..config.accounts.len()).map(|_|AccountState::default()).collect(),next:0};
    let stats_file=config.stats_file.map(PathBuf::from);
    let stats=load_stats(&stats_file,config.accounts.len());
    let app=Arc::new(App{token:format!("Bearer {}",config.token).into_bytes(),accounts:config.accounts,cooldown:config.cooldown_ms,start:Instant::now(),pool:Mutex::new(pool),stats_file,stats:Mutex::new(stats),client});
    let runtime=tokio::runtime::Builder::new_multi_thread().enable_all().build()?;
    runtime.block_on(async move {
        let listener=tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST,0)).await?;
        println!("{}",serde_json::json!({"port":listener.local_addr()?.port()}));io::stdout().flush()?;
        let router=Router::new().fallback(handle).with_state(app);
        axum::serve(listener,router).with_graceful_shutdown(async { let mut stdin=tokio::io::stdin();let mut b=[0u8;1];while let Ok(n)=stdin.read(&mut b).await {if n==0 {break;}} }).await?;
        Ok::<(),Box<dyn std::error::Error>>(())
    })
}
#[cfg(test)]
mod tests { use super::*; #[test] fn quota_codes_require_exact_code() {
    assert!(is_quota(r#"{"error":{"code":"insufficient_quota"}}"#));
    assert!(!is_quota(r#"{"error":{"code":"rate_limit_exceeded","type":"insufficient_quota"}}"#));
    assert!(!is_quota("not-json"));
    assert!(is_quota(r#"{"error":{"code":"insufficient_quota","message":"\ud800"}}"#));
}
#[test] fn usage_stats_are_normalized_without_credentials() {
    let stats=normalize_stats(UsageStats::default(),2);
    assert_eq!(stats.accounts.len(),2);
    assert_eq!(stats.accounts[0].id,"paid1");
    assert_eq!(stats.accounts[1].id,"paid2");
    assert!(!serde_json::to_string(&stats).unwrap().contains("key"));
}
#[test] fn model_is_read_without_decoding_unrelated_message_text() {
    let body=br#"{"model":"chosen","prompt_cache_key":"ses_one","input":"\ud800"}"#;
    let routing=serde_json::from_slice::<RequestRouting>(body).unwrap();
    assert_eq!(routing.model.as_deref(),Some("chosen"));
    assert_eq!(routing.prompt_cache_key.as_deref(),Some("ses_one"));
}
#[test] fn same_task_prefers_same_account() {
    let eligible=vec![0,1];
    assert_eq!(preferred_index(Some("ses_one"),&eligible),preferred_index(Some("ses_one"),&eligible));
    assert_eq!(preferred_index(None,&eligible),None);
    assert_eq!(preferred_index(Some("ses_one"),&[1]),Some(1));
}
#[test] fn stream_quota_is_detected_only_before_output() {
    assert_eq!(stream_quota_code("data: {\"type\":\"error\",\"error\":{\"code\":\"credit_balance_exhausted\"}}\n\n"),Some("credit_balance_exhausted"));
    assert_eq!(stream_quota_code("data: {\"type\":\"response.output_text.delta\",\"delta\":\"credit_balance_exhausted\"}\n\n"),None);
}
}
