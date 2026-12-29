//! Read-only host metrics for the existing /opencode/host-metrics endpoint.
use serde_json::{json, Value};
use std::{collections::HashMap, env, ffi::CString, fs, io::{self, BufRead, Read, Write}, process::{Command, Stdio}, sync::{Arc, Condvar, Mutex}, thread, time::{Duration, Instant}};

fn percent(used: f64, total: f64) -> Option<u64> {
    if total > 0.0 && used.is_finite() { Some((100.0 * used / total).clamp(0.0, 100.0).round() as u64) } else { None }
}
#[derive(Clone, Debug)]
struct Cpu { idle: u64, total: u64 }
fn parse_cpu(text: &str) -> Option<Cpu> {
    let mut fields = text.lines().next()?.split_whitespace();
    if fields.next()? != "cpu" { return None; }
    let values = fields.take(8).map(str::parse::<u64>).collect::<Result<Vec<_>,_>>().ok()?;
    if values.len() != 8 { return None; }
    Some(Cpu { idle: values[3].checked_add(values[4])?, total: values.iter().try_fold(0u64, |a, b| a.checked_add(*b))? })
}
fn parse_memory(text: &str) -> Option<u64> {
    fn field(text: &str, key: &str) -> Option<u64> {
        text.lines().find_map(|line| line.strip_prefix(key).and_then(|v| v.split_whitespace().next())?.parse().ok())
    }
    let total = field(text, "MemTotal:")?;
    let available = field(text, "MemAvailable:")?;
    percent(total as f64 - available as f64, total as f64)
}
fn parse_network(text: &str) -> Option<HashMap<String, (u64,u64)>> {
    let mut result=HashMap::new();
    for line in text.lines().skip(2) {
        let (name, rest) = line.trim().split_once(':')?;
        let name=name.trim();
        let values: Vec<_> = rest.split_whitespace().collect();
        if values.len() < 9 { return None; }
        let rx=values[0].parse().ok()?; let tx=values[8].parse().ok()?;
        if name != "lo" { result.insert(name.to_owned(),(rx,tx)); }
    }
    Some(result)
}
fn storage() -> Option<u64> {
    let root=CString::new("/").ok()?;
    let mut stat=std::mem::MaybeUninit::<libc::statvfs>::uninit();
    if unsafe { libc::statvfs(root.as_ptr(), stat.as_mut_ptr()) } != 0 { return None; }
    let stat=unsafe { stat.assume_init() };
    let used=(stat.f_blocks as f64) - (stat.f_bfree as f64);
    percent(used, used + stat.f_bavail as f64)
}
#[derive(Clone, Default, Debug)]
struct Gpu { gpu: Option<u64>, used: Option<u64>, total: Option<u64> }
fn parse_gpu(text: &str) -> Gpu {
    let mut result=Gpu::default();
    for line in text.lines() {
        let fields: Vec<_> = line.split(',').map(|s| s.trim().parse::<u64>().ok()).collect();
        if let Some(Some(usage))=fields.first() { if *usage <= 100 { result.gpu=Some(result.gpu.unwrap_or(0).max(*usage)); } }
        if let (Some(Some(used)),Some(Some(total)))=(fields.get(1),fields.get(2)) {
            if *total > 0 && used <= total {
                result.used=Some(result.used.unwrap_or(0).saturating_add(*used));
                result.total=Some(result.total.unwrap_or(0).saturating_add(*total));
            }
        }
    }
    result
}
fn read_gpu() -> Option<Gpu> {
    let mut child=Command::new("/usr/bin/nvidia-smi").args(["--query-gpu=utilization.gpu,memory.used,memory.total", "--format=csv,noheader,nounits"])
        .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().ok()?;
    let start=Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() { return None; }
                let mut data=String::new();
                child.stdout.take()?.take(4097).read_to_string(&mut data).ok()?;
                if data.len() > 4096 { return None; }
                return Some(parse_gpu(&data));
            }
            Ok(None) if start.elapsed() < Duration::from_millis(700) => thread::sleep(Duration::from_millis(10)),
            _ => { let _=child.kill(); let _=child.wait(); return None; }
        }
    }
}
struct GpuState { active: Instant, latest: Option<Gpu>, sampled: bool, samples: Vec<(Instant,u64)> }
fn gpu_worker() -> Arc<(Mutex<GpuState>,Condvar)> {
    let shared=Arc::new((Mutex::new(GpuState{active:Instant::now(),latest:None,sampled:false,samples:Vec::new()}),Condvar::new()));
    let data=Arc::clone(&shared);
    thread::spawn(move || loop {
        let mut state=data.0.lock().unwrap_or_else(|e| e.into_inner());
        while Instant::now() >= state.active {
            state=data.1.wait(state).unwrap_or_else(|e| e.into_inner());
        }
        drop(state);
        let value=read_gpu(); let now=Instant::now();
        let mut state=data.0.lock().unwrap_or_else(|e| e.into_inner());
        state.samples.retain(|(when,_)| now.duration_since(*when) <= Duration::from_secs(2));
        if let Some(gpu)=value.as_ref().and_then(|v| v.gpu) { state.samples.push((now,gpu)); }
        state.latest=value; state.sampled=true; data.1.notify_all();
        drop(state);
        thread::sleep(Duration::from_millis(300));
    });
    shared
}
fn graphics(shared: &Arc<(Mutex<GpuState>,Condvar)>) -> Value {
    let mut state=shared.0.lock().unwrap_or_else(|e| e.into_inner());
    state.active=Instant::now()+Duration::from_millis(3500);
    shared.1.notify_one();
    if !state.sampled {
        state=shared.1.wait_timeout_while(state,Duration::from_millis(850),|s| !s.sampled).unwrap_or_else(|e| e.into_inner()).0;
    }
    let latest=state.latest.clone();
    let gpu=latest.as_ref().and_then(|v| v.gpu).and_then(|_| state.samples.iter().filter(|(when,_)| when.elapsed() <= Duration::from_secs(2)).map(|(_,v)| *v).max());
    let used=latest.as_ref().and_then(|v| v.used); let total=latest.as_ref().and_then(|v| v.total);
    json!({"gpu":gpu,"vram":used.zip(total).and_then(|(u,t)|percent(u as f64,t as f64)),"vramUsedMiB":used,"vramTotalMiB":total})
}
fn plan() -> Option<Value> {
    let home=env::var_os("HOME")?;
    let path=std::path::PathBuf::from(home).join(".local/state/thecast-ai/router-state.json");
    // A stopped router must not leave a permanent "local" lane on screen.
    let modified=fs::metadata(&path).ok()?.modified().ok()?;
    if modified.elapsed().map(|age|age>Duration::from_secs(15)).unwrap_or(false) { return None; }
    let raw=fs::read_to_string(path).ok()?;
    let state:Value=serde_json::from_str(&raw).ok()?;
    let p=state.get("plan")?;
    if p.get("total")?.as_f64()? < 1.0 { return None; }
    let lane=p.get("units").and_then(Value::as_array).and_then(|u|u.iter().find(|x|x.get("status").and_then(Value::as_str)==Some("running"))).and_then(|u|u.get("lane")).and_then(Value::as_str).filter(|s|!s.is_empty()).or_else(||state.get("lane").and_then(Value::as_str)).unwrap_or("");
    Some(json!({"total":p.get("total"),"done":p.get("done").filter(|v|!v.is_null()).unwrap_or(&json!(0)),"current":p.get("current"),"lane":lane}))
}
struct Previous { at:Instant, cpu:Option<Cpu>, net:Option<HashMap<String,(u64,u64)>> }
struct Collector { previous:Option<Previous>, cached:Option<(Instant,Value)>, graphics:Arc<(Mutex<GpuState>,Condvar)> }
impl Collector {
    fn new()->Self { Self { previous:None, cached:None, graphics:gpu_worker() } }
    fn host(&mut self, now:Instant)->Value {
        if let Some((at,value))=&self.cached { if now.duration_since(*at)<Duration::from_millis(950) { return value.clone(); } }
        if self.cached.as_ref().map(|(at,_)|now.duration_since(*at)>Duration::from_secs(5)).unwrap_or(false) { self.previous=None; }
        let cpu=fs::read_to_string("/proc/stat").ok().and_then(|s|parse_cpu(&s));
        let net=fs::read_to_string("/proc/net/dev").ok().and_then(|s|parse_network(&s));
        let mem=fs::read_to_string("/proc/meminfo").ok().and_then(|s|parse_memory(&s));
        let mut c=None; let mut rx=None; let mut tx=None;
        if let Some(prev)=&self.previous {
            if let (Some(current),Some(old))=(&cpu,&prev.cpu) {
                let total=current.total.saturating_sub(old.total); let idle=current.idle.saturating_sub(old.idle);
                c=percent(total.saturating_sub(idle) as f64,total as f64);
            }
            if let (Some(current),Some(old))=(&net,&prev.net) {
                let mut bytes=(0u64,0u64);
                for (name, (r,t)) in current { if let Some((old_r,old_t))=old.get(name) { bytes.0=bytes.0.saturating_add(r.saturating_sub(*old_r)); bytes.1=bytes.1.saturating_add(t.saturating_sub(*old_t)); } }
                let seconds=now.duration_since(prev.at).as_secs_f64();
                if seconds>0.0 { rx=Some((bytes.0 as f64/seconds).round() as u64);tx=Some((bytes.1 as f64/seconds).round() as u64); }
            }
        }
        self.previous=Some(Previous{at:now,cpu,net});
        let value=json!({"cpu":c,"memory":mem,"disk":storage(),"rx":rx,"tx":tx});
        self.cached=Some((now,value.clone())); value
    }
    fn sample(&mut self)->Value {
        let mut v=self.host(Instant::now());
        if let (Some(target),Some(g))=(v.as_object_mut(),graphics(&self.graphics).as_object()) { target.extend(g.clone()); target.insert("plan".into(),plan().unwrap_or(Value::Null)); }
        v
    }
}
pub fn run()->io::Result<()> {
    let mut collector=Collector::new(); let stdin=io::stdin(); let mut out=io::BufWriter::new(io::stdout().lock());
    for line in stdin.lock().lines() {
        line?;
        serde_json::to_writer(&mut out,&collector.sample())?;
        writeln!(&mut out)?; out.flush()?;
    }
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test] fn parses_and_bounds_counters() {
        assert_eq!(parse_cpu("cpu  10 20 30 40 5 6 7 8 999\n").unwrap().total,126);
        assert_eq!(parse_cpu("cpu  10 20 30 40 5 6 7 8 999\n").unwrap().idle,45);
        assert!(parse_cpu("cpu bad").is_none());
        assert_eq!(parse_memory("MemTotal: 1000 kB\nMemAvailable: 250 kB\n"),Some(75));
        assert_eq!(parse_memory("MemTotal: 0 kB\nMemAvailable: 0 kB\n"),None);
        let n=parse_network("a\nb\n lo: 1 0 0 0 0 0 0 0 2\n eth0: 100 0 0 0 0 0 0 0 70\n").unwrap();
        assert_eq!(n.len(),1); assert_eq!(n["eth0"],(100,70));
    }
    #[test] fn gpu_aggregates_only_valid_rows() {
        let g=parse_gpu("40, 100, 200\n80, 25, 100\n101, N/A, 50\n");
        assert_eq!(g.gpu,Some(80));assert_eq!(g.used,Some(125));assert_eq!(g.total,Some(300));
        assert_eq!(percent(120.0,100.0),Some(100));
    }
}
