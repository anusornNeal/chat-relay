import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {fileURLToPath} from "node:url";
import {randomUUID} from "node:crypto";
import {DesktopManager} from "../../agent/desktop-manager.mjs";
import {PersistentDesktopRunner} from "../../agent/windows-desktop-runner.mjs";
import {CapabilityScheduler} from "../../agent/capability-scheduler.mjs";
import {GitWorktreeManager} from "../../agent/git-worktree-manager.mjs";
import {startRemoteFull} from "../../agent/full-session-dispatch.mjs";
import {createAuthorizedFullInvocation} from "../../packages/full-contracts/remote-session.mjs";

const enabled=process.platform==="win32"&&process.env.RELAY_DESKTOP_INTERACTIVE_TESTS==="1";
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const canonical=text=>text.replace(/\r\n|\r|\n/g,"\n");
async function bounded(promise,ms,label){
  let timer;
  try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(label)),ms);})]);}
  finally{clearTimeout(timer);}
}
async function waitFor(read,label,ms=10000){
  const until=performance.now()+ms;
  while(performance.now()<until){const result=await read();if(result)return result;await pause(40);}
  throw Error("unicode_desktop_timeout:"+label);
}
async function stateFile(file){
  try{return JSON.parse(await fs.readFile(file,"utf8"));}catch(error){if(["ENOENT","EBUSY","EPERM"].includes(error.code)||error instanceof SyntaxError)return null;throw error;}
}

test("Windows owned Edit fixture preserves actual Unicode through Core and Full desktop request/response",{skip:!enabled,timeout:60000},async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"relay-desktop-unicode-"));
  const directory=path.join(root,"\u0e17 \u{1f680} fixture");
  const title="Relay Unicode "+randomUUID()+" \u0e17 \u{1f680} 'quoted' \"window\"";
  await fs.mkdir(directory);
  await fs.writeFile(path.join(directory,"config.json"),JSON.stringify({title}),"utf8");
  const script=fileURLToPath(new URL("./windows-unicode-edit-fixture.ps1",import.meta.url));
  const child=spawn("powershell.exe",["-NoLogo","-NoProfile","-NonInteractive","-Sta","-WindowStyle","Hidden","-ExecutionPolicy","Bypass","-File",script,"-Directory",directory],{windowsHide:false,stdio:["ignore","pipe","pipe"]});
  let stderr="",runtime;
  child.stdout.resume();child.stderr.setEncoding("utf8");child.stderr.on("data",part=>{stderr=(stderr+part).slice(-8192);});
  const closed=once(child,"close");
  const runner=new PersistentDesktopRunner();
  const desktop=new DesktopManager({enabled:true,persistentRunner:runner});
  t.after(async()=>{
    let exit;
    try{await runtime?.dispose();}
    finally{
      const worker=runner.process;
      const workerClosed=worker&&worker.exitCode===null&&worker.signalCode===null?once(worker,"close"):Promise.resolve();
      desktop.close();
      try{await bounded(workerClosed,5000,"desktop_worker_cleanup_timeout");}
      finally{
        await fs.writeFile(path.join(directory,"stop"),"close","utf8");
        try{exit=await bounded(closed,5000,"owned_gui_close_timeout");}
        catch(error){child.kill();await bounded(closed,3000,"owned_gui_kill_timeout");throw error;}
        finally{await fs.rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:100});}
      }
    }
    assert.equal(exit[0],0,"owned GUI fixture must close cleanly: "+stderr);
  });
  const report=path.join(directory,"state.json");
  const utf16=text=>typeof text==="string"?Array.from({length:text.length},(_,index)=>text.charCodeAt(index).toString(16).padStart(4,"0")):null;
  const codepoints=text=>typeof text==="string"?Array.from(text,char=>"U+"+char.codePointAt(0).toString(16).toUpperCase()):null;
  async function textAfter(expected,label,afterPublication){
    let observed;
    try{
      return await waitFor(async()=>{
        observed=await stateFile(report);
        if(child.exitCode!==null)throw Error("owned_gui_exited:"+child.exitCode+":"+stderr);
        return observed?.processId===child.pid&&observed.publication>afterPublication&&canonical(observed.text)===canonical(expected)&&observed;
      },label);
    }catch(error){
      assert.fail(String(error.message)+" "+JSON.stringify({expected,actual:observed?.text??null,expectedUtf16:utf16(expected),actualUtf16:utf16(observed?.text),expectedCodepoints:codepoints(expected),actualCodepoints:codepoints(observed?.text),afterPublication,observedPublication:observed?.publication??null,observedAt:observed?.observedAt??null,foregroundId:observed?.foregroundId??null,focused:observed?.focused??null,fixtureStderr:stderr}));
    }
  }
  const initial=await waitFor(async()=>{
    const state=await stateFile(report);
    if(child.exitCode!==null)throw Error("owned_gui_exited:"+child.exitCode+":"+stderr);
    return state;
  },"owned window startup");
  assert.equal(initial.processId,child.pid);
  assert.ok(Number.isSafeInteger(initial.publication)&&initial.publication>0,"fixture publishes a monotonic revision");
  assert.equal(initial.title,title);
  assert.equal(initial.shortcutsEnabled,true);assert.equal(initial.multilineCtrlAEnabled,true);
  const beforeFocus=await waitFor(async()=>{
    const state=await stateFile(report);
    if(child.exitCode!==null)throw Error("owned_gui_exited:"+child.exitCode+":"+stderr);
    return state?.publication>initial.publication&&state;
  },"fresh startup focus observation");
  const ownsFocus=state=>state?.processId===child.pid&&state.windowId===initial.windowId&&state.foregroundId===initial.windowId&&state.focused===true;
  // Form startup may already own focus. Windows can reject a redundant
  // SetForegroundWindow request; fresh actual focus is the input precondition.
  const focusWasAlreadyReady=ownsFocus(beforeFocus);
  const focus=focusWasAlreadyReady?null:await desktop.focusWindow({windowId:initial.windowId});
  let afterFocus,clickTarget=null,click=null,raiseBefore=null,raiseAfter=null;
  try{
    afterFocus=await waitFor(async()=>{
      const state=await stateFile(report);
      if(child.exitCode!==null)throw Error("owned_gui_exited:"+child.exitCode+":"+stderr);
      return state?.publication>beforeFocus.publication&&state;
    },"fresh focus response observation",3000);
    if(!ownsFocus(afterFocus)){
      // One ordinary click is safe only when the current OS hit-test proves
      // this exact owned window is unobscured at its physical client point.
      // Complete a read-only worker request before sampling the click target,
      // so worker startup cannot age the coordinate proof after validation.
      const currentWindows=await desktop.listWindows({limit:100});
      assert.ok(currentWindows.ok&&currentWindows.windows.some(window=>window.windowId===initial.windowId&&window.processId===child.pid),"owned window disappeared before activation");
      clickTarget=await waitFor(async()=>{const state=await stateFile(report);return state?.publication>afterFocus.publication&&state;},"fresh owned click target",3000);
      assert.ok(clickTarget.processId===child.pid&&clickTarget.windowId===initial.windowId,"owned fixture identity changed before activation");
      if(clickTarget.pointRootWindowId!==initial.windowId||clickTarget.pointProcessId!==child.pid){
        raiseBefore=clickTarget;
        await fs.writeFile(path.join(directory,"raise"),"raise",{encoding:"utf8",flag:"wx"});
        raiseAfter=await waitFor(async()=>{
          const state=await stateFile(report);
          if(child.exitCode!==null)throw Error("owned_gui_exited:"+child.exitCode+":"+stderr);
          return state?.publication>raiseBefore.publication&&state.raise?.attempted===true&&state;
        },"one owned normal Z-order request",3000);
        assert.equal(raiseAfter.raise.succeeded,true,"owned normal Z-order request refused");
        clickTarget=raiseAfter;
      }
      const age=Date.now()-Date.parse(clickTarget.observedAt);
      assert.ok(clickTarget.processId===child.pid&&clickTarget.windowId===initial.windowId&&clickTarget.pointRootWindowId===initial.windowId&&clickTarget.pointProcessId===child.pid&&clickTarget.pointVisible===true&&clickTarget.pointEnabled===true&&clickTarget.dpiAware===true&&Array.isArray(clickTarget.modifiersDown)&&clickTarget.modifiersDown.length===0&&Number.isInteger(clickTarget.x)&&Number.isInteger(clickTarget.y)&&age>=0&&age<=250,"owned click target is obscured, stale or unsafe");
      click=await desktop.mouseClick({x:clickTarget.x,y:clickTarget.y,button:"left",clicks:1});
      assert.equal(click.ok,true,"owned activation click failed: "+JSON.stringify(click));
      afterFocus=await waitFor(async()=>{
        const state=await stateFile(report);
        if(child.exitCode!==null)throw Error("owned_gui_exited:"+child.exitCode+":"+stderr);
        return state?.publication>clickTarget.publication&&ownsFocus(state)&&state;
      },"owned Edit focus after guarded click",3000);
    }
  }catch(error){
    afterFocus=await stateFile(report)??afterFocus;
    assert.fail(String(error.message)+" "+JSON.stringify({beforeFocus,focusResponse:focus,raiseBefore,raiseAfter,clickTarget,clickResponse:click,afterFocus,fixtureStderr:stderr}));
  }
  const observed=await desktop.listWindows({limit:100});
  assert.equal(observed.ok,true,JSON.stringify(observed));
  const own=observed.windows.find(row=>row.windowId===initial.windowId&&row.processId===child.pid);
  assert.ok(own,"actual fixture HWND and process must be listed");
  assert.equal(own.title,title,"worker JSON response must preserve Unicode window titles");
  assert.equal(own.isForeground,true,"never type unless the owned window is foreground");
  const mixedNewlines="\r\nCRLF line\nLF line\rCR line\r\n\r\nblank CRLF\n\nblank LF\r\rblank CR\r\n\n\rmixed tail";
  const first="\u0e17\u0e14\u0e25\u0e2d\u0e07 \u{1f680} 'single' \"double\" \x60literal $()\r\nsecond line"+mixedNewlines;
  const beforeCore=await waitFor(async()=>{const state=await stateFile(report);return state?.publication>afterFocus.publication&&state;},"fresh Core input precondition");
  assert.ok(ownsFocus(beforeCore),"owned Core input target must still be foreground and focused");
  assert.deepEqual(beforeCore.modifiersDown,[],"Core fixture input requires released modifiers");
  const core=await desktop.step({actions:[{type:"text",text:first}],captureAfter:false,settleMs:80});
  assert.equal(core.ok,true,JSON.stringify(core));
  const typed=await textAfter(first,"Core Unicode OS text",beforeCore.publication);
  assert.equal(canonical(typed.text),canonical(first));

  const agentId="unicode-desktop-fixture",principal={accountId:"unicode-owner",agentId};
  const scheduler=new CapabilityScheduler({full:true});
  const artifact={artifactId:"d".repeat(64),executablePath:fileURLToPath(new URL("../../packages/full-runtime/src/host/bootstrap.mjs",import.meta.url)),
    capabilities:["full.host","full.sessions","full.workspace.readonly","full.desktop"]};
  runtime=await startRemoteFull({agentId,bootstrap:{headless:true,artifact,sessionDirectory:path.join(root,"state"),coreRunnerId:randomUUID()},
    workspaceBroker:{git:new GitWorktreeManager([root]),roots:()=>[root],scheduler,desktop}});
  const call=async(operation,input)=>{
    const response=await runtime.dispatch(createAuthorizedFullInvocation({operation,input},principal));
    assert.equal(response.ok,true,JSON.stringify(response));return response.result;
  };
  const {session}=await call("full.session.ensure",{intent:"create",idempotencyKey:"unicode-desktop",title:"\u0e17 \u{1f680}"});
  const taskSessionId=session.taskSessionId;
  await call("full.workspace.ensure",{taskSessionId,kind:"desktop"});
  const windows=await call("full.desktop.windows",{taskSessionId,limit:32});
  assert.equal(windows.windows.find(row=>row.windowId===initial.windowId&&row.processId===child.pid)?.title,title);
  const before=await waitFor(async()=>{const state=await stateFile(report);return state?.publication>typed.publication&&state;},"fresh Full input precondition");
  assert.ok(ownsFocus(before),"owned Full input target must still be foreground and focused");
  assert.deepEqual(before.modifiersDown,[],"Full fixture input requires released modifiers");
  const second="Full \u0e17\u0e14\u0e25\u0e2d\u0e07 \u{1f9ea} \"quoted\" '$()'\r\nliteral second line"+mixedNewlines;
  const selectionDelivery=await call("full.desktop.step",{taskSessionId,idempotencyKey:"unicode-select-all",actions:[{type:"key",key:"a",ctrl:true}],settleMs:80});
  assert.equal(selectionDelivery.deliveryState,"completed");
  let selected;
  try{
    selected=await waitFor(async()=>{
      const state=await stateFile(report);
      if(child.exitCode!==null)throw Error("owned_gui_exited:"+child.exitCode+":"+stderr);
      return state?.publication>before.publication&&state.selectionStart===0&&state.selectionLength===typed.text.length&&state;
    },"public Full Ctrl+A selection");
  }catch(error){
    selected=await stateFile(report);
    assert.fail(String(error.message)+" "+JSON.stringify({expectedSelectionStart:0,expectedSelectionLength:typed.text.length,beforePublication:before.publication,actual:selected,fixtureStderr:stderr}));
  }
  assert.ok(ownsFocus(selected),"owned selected Full input target must remain foreground and focused");
  assert.deepEqual(selected.modifiersDown,[],"Ctrl+A must release modifiers before text");
  // Retry only text: replay would append another copy and cannot be hidden by
  // selecting all again before retyping the same value.
  const input={taskSessionId,idempotencyKey:"unicode-typed",actions:[{type:"text",text:second}],settleMs:80};
  const delivered=await call("full.desktop.step",input);
  assert.equal(delivered.deliveryState,"completed");
  const fullTyped=await textAfter(second,"Full Unicode OS text",selected.publication);
  const duplicate=await call("full.desktop.step",input);
  assert.equal(duplicate.deliveryState,"settled");
  assert.equal(duplicate.replayed,false);
  const afterDuplicate=await textAfter(second,"fresh duplicate delivery observation",fullTyped.publication);
  assert.equal(canonical(afterDuplicate.text),canonical(second),"durable retry must not type again");
  assert.equal(scheduler.snapshot().fullResources.active,0);
  t.diagnostic(JSON.stringify({scope:"actual Windows Edit + production DesktopManager + real Full host",requestUtf8:true,responseUtf8:true,thai:true,emoji:true,quotes:true,newlines:true,publicCtrlASelectedAll:true,focusWasAlreadyReady,focusResponse:focus,guardedClickResponse:click,raiseBefore,raiseAfter,newlineCases:["CRLF","lone LF","lone CR","consecutive CRLF/LF/CR","mixed boundaries"],duplicateNotReplayed:true,fixturePid:child.pid}));
});
