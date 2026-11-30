// Native Windows job supervisor. No shell parsing, dependencies or caller-selected
// job handles. The trusted Core supplies the executable and argument vector.
// stdout is a private framed channel; descendants only receive anonymous pipes.
#![cfg(windows)]
use std::{ffi::c_void, fs::File, io::{self, Read, Write, Seek, SeekFrom}, mem::{size_of, zeroed}, os::windows::{ffi::OsStrExt, io::FromRawHandle, fs::{MetadataExt, OpenOptionsExt}}, ptr::{null, null_mut}, sync::{Arc, Mutex, atomic::{AtomicBool, Ordering}}, thread, time::{Duration, Instant}};
type Handle = *mut c_void;
type Bool = i32;
type Dword = u32;
const INFINITE: Dword = 0xffffffff;
const WAIT_OBJECT_0: Dword = 0;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: Dword = 0x2000;
const PROC_THREAD_ATTRIBUTE_HANDLE_LIST: usize = 0x00020002;
const PROC_THREAD_ATTRIBUTE_JOB_LIST: usize = 0x0002000d;
const EXTENDED_STARTUPINFO_PRESENT: Dword = 0x00080000;
const CREATE_NO_WINDOW: Dword = 0x08000000;
const STARTF_USESTDHANDLES: Dword = 0x100;
const HANDLE_FLAG_INHERIT: Dword = 1;
#[repr(C)] struct SecurityAttributes { length: Dword, descriptor: *mut c_void, inherit: Bool }
#[repr(C)] struct StartupInfo { cb: Dword, reserved: *mut u16, desktop: *mut u16, title: *mut u16, x: Dword, y: Dword, x_size: Dword, y_size: Dword, x_chars: Dword, y_chars: Dword, fill: Dword, flags: Dword, show: u16, reserved2_len: u16, reserved2: *mut u8, stdin: Handle, stdout: Handle, stderr: Handle }
#[repr(C)] struct StartupInfoEx { startup: StartupInfo, attributes: *mut c_void }
#[repr(C)] struct ProcessInformation { process: Handle, thread: Handle, pid: Dword, tid: Dword }
#[repr(C)] struct BasicLimit { per_process_time: i64, per_job_time: i64, flags: Dword, min_ws: usize, max_ws: usize, active_limit: Dword, affinity: usize, priority: Dword, scheduling: Dword }
#[repr(C)] struct IoCounters { read_ops: u64, write_ops: u64, other_ops: u64, read_bytes: u64, write_bytes: u64, other_bytes: u64 }
#[repr(C)] struct ExtendedLimit { basic: BasicLimit, io: IoCounters, process_mem: usize, job_mem: usize, peak_process_mem: usize, peak_job_mem: usize }
#[repr(C)] struct Accounting { user_time: i64, kernel_time: i64, period_user: i64, period_kernel: i64, page_faults: Dword, total: Dword, active: Dword, terminated: Dword }
#[repr(C)] struct FileTime { low: Dword, high: Dword }
#[link(name="kernel32")] extern "system" {
    fn CreateJobObjectW(attributes: *const SecurityAttributes, name: *const u16) -> Handle;
    fn OpenJobObjectW(access: Dword, inherit: Bool, name: *const u16) -> Handle;
    fn GetLastError() -> Dword;
    fn SetInformationJobObject(job: Handle, class: i32, info: *const c_void, len: Dword) -> Bool;
    fn QueryInformationJobObject(job: Handle, class: i32, info: *mut c_void, len: Dword, returned: *mut Dword) -> Bool;
    fn TerminateJobObject(job: Handle, code: Dword) -> Bool;
    fn CreatePipe(read: *mut Handle, write: *mut Handle, attributes: *const SecurityAttributes, size: Dword) -> Bool;
    fn SetHandleInformation(handle: Handle, mask: Dword, flags: Dword) -> Bool;
    fn CreateFileW(name: *const u16, access: Dword, share: Dword, attributes: *const SecurityAttributes, creation: Dword, flags: Dword, template: Handle) -> Handle;
    fn InitializeProcThreadAttributeList(list: *mut c_void, count: Dword, flags: Dword, size: *mut usize) -> Bool;
    fn UpdateProcThreadAttribute(list: *mut c_void, flags: Dword, attribute: usize, value: *mut c_void, size: usize, previous: *mut c_void, returned: *mut usize) -> Bool;
    fn DeleteProcThreadAttributeList(list: *mut c_void);
    fn CreateProcessW(app: *const u16, command: *mut u16, process_attr: *const SecurityAttributes, thread_attr: *const SecurityAttributes, inherit: Bool, flags: Dword, environment: *const c_void, cwd: *const u16, startup: *mut StartupInfo, result: *mut ProcessInformation) -> Bool;
    fn GetProcessTimes(process: Handle, creation: *mut FileTime, exit: *mut FileTime, kernel: *mut FileTime, user: *mut FileTime) -> Bool;
    fn GetExitCodeProcess(process: Handle, code: *mut Dword) -> Bool;
    fn WaitForSingleObject(handle: Handle, millis: Dword) -> Dword;
    fn CloseHandle(handle: Handle) -> Bool;
}
struct Owned(Handle);
impl Owned {
    fn new(h: Handle) -> io::Result<Self> {
        if h.is_null() || h as isize == -1 { Err(io::Error::last_os_error()) } else { Ok(Self(h)) }
    }
    fn into_file(self) -> File { let h=self.0; std::mem::forget(self); unsafe { File::from_raw_handle(h) } }
}
impl Drop for Owned { fn drop(&mut self) { unsafe { CloseHandle(self.0); } } }
fn ok(value: Bool) -> io::Result<()> { if value==0 { Err(io::Error::last_os_error()) } else { Ok(()) } }
fn pipe(sa: &SecurityAttributes) -> io::Result<(Owned,Owned)> {
    let (mut r,mut w)=(null_mut(),null_mut());
    unsafe { ok(CreatePipe(&mut r,&mut w,sa,0))?; }
    let (r,w)=(Owned::new(r)?,Owned::new(w)?);
    unsafe { ok(SetHandleInformation(r.0,HANDLE_FLAG_INHERIT,0))?; }
    Ok((r,w))
}
// Windows CRT quoting: preserve arbitrary Unicode argv, quotes, backslashes,
// trailing backslashes, and empty arguments without involving cmd.exe.
fn quote_arg(arg: &std::ffi::OsStr) -> Vec<u16> {
    let mut out=vec![34]; let mut slashes=0;
    for c in arg.encode_wide() {
        if c==92 { slashes+=1; continue; }
        out.extend(std::iter::repeat(92).take(if c==34 { slashes*2+1 } else { slashes }));
        out.push(c); slashes=0;
    }
    out.extend(std::iter::repeat(92).take(slashes*2)); out.push(34); out
}
struct Attributes { storage: Vec<usize>, list: *mut c_void }
impl Attributes {
    fn new() -> io::Result<Self> {
        let mut bytes=0usize;
        unsafe { InitializeProcThreadAttributeList(null_mut(),2,0,&mut bytes); }
        if bytes==0 || bytes>65536 { return Err(io::Error::other("attribute size")); }
        let mut storage=vec![0usize; bytes.div_ceil(size_of::<usize>())];
        let list=storage.as_mut_ptr().cast();
        unsafe { ok(InitializeProcThreadAttributeList(list,2,0,&mut bytes))?; }
        Ok(Self {storage,list})
    }
    fn set(&mut self, key: usize, handles: &mut [Handle]) -> io::Result<()> {
        unsafe { ok(UpdateProcThreadAttribute(self.list,0,key,handles.as_mut_ptr().cast(),std::mem::size_of_val(handles),null_mut(),null_mut())) }
    }
}
impl Drop for Attributes { fn drop(&mut self) { unsafe { DeleteProcThreadAttributeList(self.list); } let _=&self.storage; } }
type Output = Arc<Mutex<io::Stdout>>;
fn frame(out: &Output, tag: u8, data: &[u8]) -> io::Result<()> {
    let mut out=out.lock().map_err(|_|io::Error::other("output lock"))?;
    out.write_all(&(data.len() as u32+1).to_le_bytes())?;
    out.write_all(&[tag])?; out.write_all(data)?; out.flush()
}
fn forward(file: File, out: Output, tag: u8) -> thread::JoinHandle<io::Result<()>> {
    thread::spawn(move || {
        let mut file=file; let mut buf=[0u8;8192];
        loop { match file.read(&mut buf) {
            Ok(0)=>return Ok(()), Ok(n)=>frame(&out,tag,&buf[..n])?,
            // Windows anonymous pipe signals end-of-stream as broken pipe.
            Err(e) if e.raw_os_error()==Some(109)=>return Ok(()), Err(e)=>return Err(e),
        }}
    })
}

const GUARD_MAGIC: &[u8;8]=b"RLYJOB1\0";
struct RecoveryGuard { file: File, bytes: [u8;78] }
impl RecoveryGuard {
    fn open(path: &std::ffi::OsStr) -> io::Result<Self> {
        let path=std::path::Path::new(path);
        if !path.is_absolute() {return Err(io::Error::other("absolute guard required"));}
        // std supplies the extended path form required beyond MAX_PATH without
        // resolving reparse points. Retain OPEN_EXISTING, non-inheritance and
        // OPEN_REPARSE_POINT; share mode zero is the OS lifetime lock.
        let file=File::options().read(true).write(true).share_mode(0).custom_flags(0x00200000).open(path)?;
        let metadata=file.metadata()?;
        if metadata.file_attributes()&0x410!=0||metadata.len()!=78 {return Err(io::Error::other("invalid guard file"));}
        let mut value=Self{file,bytes:[0;78]};value.file.read_exact(&mut value.bytes)?;
        if &value.bytes[..8]!=GUARD_MAGIC||value.bytes[8]>2||!value.bytes[14..].iter().all(|c|c.is_ascii_digit()||(*c>=b'a'&&*c<=b'f')) {return Err(io::Error::other("invalid guard"));}
        let token=std::str::from_utf8(&value.bytes[14..]).map_err(|_|io::Error::other("guard token"))?;
        if path.file_stem().and_then(|s|s.to_str())!=Some(token) {return Err(io::Error::other("guard token mismatch"));}
        if value.bytes[8]==2&&value.bytes[9]>2 {return Err(io::Error::other("invalid receipt"));}
        Ok(value)
    }
    fn name(&self) -> Vec<u16> {
        let token=std::str::from_utf8(&self.bytes[14..]).expect("validated token");
        format!("Global\\ChatRelayFullJob-{}",token).encode_utf16().chain([0]).collect()
    }
    fn start(&mut self) -> io::Result<()> {
        if self.bytes[8]!=0 {return Err(io::Error::other("launch fenced"));}
        self.file.seek(SeekFrom::Start(8))?;self.file.write_all(&[1])?;self.file.sync_all()?;self.bytes[8]=1;Ok(())
    }
    fn complete(&mut self,reason:u8,code:u32) -> io::Result<()> {
        // Persist outcome before the stopped marker; an interrupted write
        // remains started and must obtain fresh kernel proof.
        self.bytes[9]=reason;self.bytes[10..14].copy_from_slice(&code.to_le_bytes());
        self.file.seek(SeekFrom::Start(9))?;self.file.write_all(&self.bytes[9..14])?;self.file.sync_all()?;
        self.file.seek(SeekFrom::Start(8))?;self.file.write_all(&[2])?;self.file.sync_all()?;self.bytes[8]=2;Ok(())
    }
    fn receipt(&self) -> [u8;5] {let mut result=[0;5];result.copy_from_slice(&self.bytes[9..14]);result}
}
fn reconcile_guard(out: &Output,path: &std::ffi::OsStr) -> io::Result<()> {
    let mut guard=RecoveryGuard::open(path)?;
    if guard.bytes[8]==0 {
        // Holding the exclusive guard and writing the tombstone prevents a
        // delayed old helper from launching after we release this handle.
        guard.complete(1,0)?;
    } else if guard.bytes[8]==1 {
        let name=guard.name();
        let handle=unsafe{OpenJobObjectW(0x0004,0,name.as_ptr())};
        if handle.is_null() {
            // A named Job Object is destroyed only after its last handle is
            // closed AND all associated processes have terminated. Combined
            // with the launch guard, absence cannot race a delayed new launch.
            if unsafe{GetLastError()}!=2 {return Err(io::Error::last_os_error());}
        } else {
            let job=Owned::new(handle)?;let mut stats:Accounting=unsafe{zeroed()};
            unsafe{ok(QueryInformationJobObject(job.0,1,(&mut stats as *mut Accounting).cast(),size_of::<Accounting>() as u32,null_mut()))?;}
            if stats.active!=0 {return Err(io::Error::other("job tree still active"));}
        }
        // Recovery proves stop, not the command's exit result.
        guard.complete(1,0)?;
    }
    frame(out,b'K',&guard.receipt())
}

fn supervise(out: &Output) -> io::Result<()> {
    let mut args:Vec<_>=std::env::args_os().skip(1).collect();
    if args.first().and_then(|s|s.to_str())==Some("--reconcile") {
        if args.len()!=2 {return Err(io::Error::other("reconcile arguments"));}
        return reconcile_guard(out,&args[1]);
    }
    let mut guard=if args.first().and_then(|s|s.to_str())==Some("--guard") {
        if args.len()<4 {return Err(io::Error::other("guard arguments"));}
        let value=RecoveryGuard::open(&args[1])?;args.drain(..2);Some(value)
    } else {None};
    if args.len()<2 { return Err(io::Error::other("arguments")); }
    let timeout=args[0].to_str().and_then(|s|s.parse::<u64>().ok()).filter(|n|*n>=1000&&*n<=1_800_000).ok_or_else(||io::Error::other("timeout"))?;
    let program=std::path::Path::new(&args[1]);
    if !program.is_absolute() { return Err(io::Error::other("absolute program required")); }
    let app:Vec<u16>=args[1].encode_wide().chain([0]).collect();
    let mut command=Vec::new();
    for a in &args[1..] { if !command.is_empty(){ command.push(32); } command.extend(quote_arg(a)); }
    command.push(0);
    if command.len()>32767 { return Err(io::Error::other("command length")); }
    if guard.as_ref().is_some_and(|g|g.bytes[8]!=0) {return Err(io::Error::other("launch fenced"));}
    let name=guard.as_ref().map(|g|g.name());
    let job=Owned::new(unsafe{CreateJobObjectW(null(),name.as_ref().map_or(null(),|n|n.as_ptr()))})?;
    if name.is_some()&&unsafe{GetLastError()}==183 {return Err(io::Error::other("job name collision"));}
    let mut limits:ExtendedLimit=unsafe{zeroed()};
    limits.basic.flags=JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    unsafe { ok(SetInformationJobObject(job.0,9,(&limits as *const ExtendedLimit).cast(),size_of::<ExtendedLimit>() as u32))?; }
    let sa=SecurityAttributes{length:size_of::<SecurityAttributes>() as u32,descriptor:null_mut(),inherit:1};
    let (rout,wout)=pipe(&sa)?; let (rerr,werr)=pipe(&sa)?;
    let nul:Vec<u16>="NUL".encode_utf16().chain([0]).collect();
    let input=Owned::new(unsafe{CreateFileW(nul.as_ptr(),0x80000000,3,&sa,3,0,null_mut())})?;
    let mut handles=[input.0,wout.0,werr.0]; let mut jobs=[job.0];
    let mut attributes=Attributes::new()?;
    attributes.set(PROC_THREAD_ATTRIBUTE_HANDLE_LIST,&mut handles)?;
    // Atomic job membership at CreateProcess: no suspended/unassigned child
    // window, no breakaway flags, and no inherited job/control handle.
    attributes.set(PROC_THREAD_ATTRIBUTE_JOB_LIST,&mut jobs)?;
    let mut startup:StartupInfoEx=unsafe{zeroed()};
    startup.startup.cb=size_of::<StartupInfoEx>() as u32;
    startup.startup.flags=STARTF_USESTDHANDLES;
    startup.startup.stdin=input.0; startup.startup.stdout=wout.0; startup.startup.stderr=werr.0;
    startup.attributes=attributes.list;
    let mut pi:ProcessInformation=unsafe{zeroed()};
    if let Some(g)=guard.as_mut(){g.start()?;}
    unsafe { ok(CreateProcessW(app.as_ptr(),command.as_mut_ptr(),null(),null(),1,EXTENDED_STARTUPINFO_PRESENT|CREATE_NO_WINDOW,null(),null(),&mut startup.startup,&mut pi))?; }
    let process=Owned::new(pi.process)?; let _thread=Owned::new(pi.thread)?;
    drop(attributes); drop(wout); drop(werr); drop(input);
    let mut created:FileTime=unsafe{zeroed()}; let mut exited:FileTime=unsafe{zeroed()}; let mut kernel:FileTime=unsafe{zeroed()}; let mut user:FileTime=unsafe{zeroed()};
    unsafe{ok(GetProcessTimes(process.0,&mut created,&mut exited,&mut kernel,&mut user))?;}
    let birth=((created.high as u64)<<32)|created.low as u64;
    let mut ready=[0u8;12];ready[..4].copy_from_slice(&pi.pid.to_le_bytes());ready[4..].copy_from_slice(&birth.to_le_bytes());
    frame(out,b'R',&ready)?;
    let cancelled=Arc::new(AtomicBool::new(false));let flag=cancelled.clone();
    // Core disconnect (EOF) or one cancellation byte stops the entire job.
    thread::spawn(move||{let _=io::stdin().read(&mut [0u8;1]);flag.store(true,Ordering::Release);});
    let stdout=forward(rout.into_file(),out.clone(),b'O'); let stderr=forward(rerr.into_file(),out.clone(),b'E');
    let started=Instant::now();let mut reason=0u8;
    loop {
        let mut stats:Accounting=unsafe{zeroed()};
        unsafe{ok(QueryInformationJobObject(job.0,1,(&mut stats as *mut Accounting).cast(),size_of::<Accounting>() as u32,null_mut()))?;}
        if stats.active==0 {break;}
        if reason==0 && (cancelled.load(Ordering::Acquire)||started.elapsed()>=Duration::from_millis(timeout)) {
            reason=if cancelled.load(Ordering::Acquire){1}else{2};
            unsafe{ok(TerminateJobObject(job.0,0xE0000001))?;}
        }
        thread::sleep(Duration::from_millis(25));
    }
    if unsafe{WaitForSingleObject(process.0,INFINITE)}!=WAIT_OBJECT_0{return Err(io::Error::last_os_error());}
    let mut code=0u32;unsafe{ok(GetExitCodeProcess(process.0,&mut code))?;}
    if let Some(g)=guard.as_mut(){g.complete(reason,code)?;}
    // Root exit alone never confirms completion: kernel job active count must
    // reach zero, then drain both child output pipes before final proof.
    stdout.join().map_err(|_|io::Error::other("stdout thread"))??;
    stderr.join().map_err(|_|io::Error::other("stderr thread"))??;
    let mut final_frame=[0u8;5];final_frame[0]=reason;final_frame[1..].copy_from_slice(&code.to_le_bytes());
    frame(out,b'F',&final_frame)
}
fn main(){
    let out=Arc::new(Mutex::new(io::stdout()));
    if let Err(error)=supervise(&out) {
        // No success proof on any error, even if close-on-job-handle has
        // requested termination. Core keeps durable reservations quarantined.
        let code=error.raw_os_error().unwrap_or(0).to_le_bytes();
        let _=frame(&out,b'X',&code);
        std::process::exit(1);
    }
    // Do not wait for the stdin control reader after confirmed completion.
    std::process::exit(0);
}
