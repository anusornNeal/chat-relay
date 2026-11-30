// Synthetic task fixtures; never use private source or Jira data.
// Candidate patches are authored here, never executable model output.
// Hidden checks run only on the bounded, trusted patch selections.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import {pathToFileURL} from "node:url";
const load=(root,file)=>import(pathToFileURL(path.join(root,file)).href);
const text=(root,file)=>fs.readFile(path.join(root,file),"utf8");
const check=(id,kind,run)=>({id,kind,run});
const choice=(id,file,content)=>({id,file,content});
const unchanged=(file,original)=>check("preserve:"+file,"regression",async root=>assert.equal(await text(root,file),original));
const noise=Object.fromEntries(Array.from({length:16},(_,i)=>["misc/Panel"+i+".mjs", "export const panel"+i+" = { enabled: true };\n"]));

const shared="export function routeTodo(todo, origin = 'home') {\n  if (todo.kind === 'job') return {screen:'job',id:todo.id,origin};\n  if (todo.kind === 'academy') return {screen:'academy',id:todo.id,origin};\n  return null;\n}\n";
const home="export function onHomeTodo(todo) {\n  if (todo.kind === 'job') return {screen:'job',id:todo.id};\n  return null;\n}\n";
const noti="import {routeTodo} from '../shared/TodoRouter.mjs';\nexport function onNotificationTodo(todo) { return routeTodo(todo, 'noti'); }\n";
const legacy="export function routeTodo(todo) { return {page:todo.kind, key:todo.id}; }\n";
const reuse={
 id:"feature-reuse",kind:"feature",title:"Reuse TodoRouter in onHomeTodo",
 query:"TodoRouter routeTodo onHomeTodo",keywords:["TodoRouter","routeTodo","onHomeTodo"],
 requirements:["Home supports job and academy navigation using the existing shared TodoRouter (no duplicated route mapping).","Preserve id, origin home and null for unknown kinds.","Do not change the notification or legacy router behavior."],
 files:{...noise,"shared/TodoRouter.mjs":shared,"home/HomeViewModel.mjs":home,"notifications/NotificationViewModel.mjs":noti,"legacy/TodoRouter.mjs":legacy,
 "preview/HomeTodoDemo.mjs":"import {routeTodo} from '../legacy/TodoRouter.mjs';\nexport function onHomeTodo(todo){return routeTodo(todo);}\n"},
 choices:[
 choice("R1","home/HomeViewModel.mjs","import {routeTodo} from '../shared/TodoRouter.mjs';\nexport function onHomeTodo(todo) { return routeTodo(todo, 'home'); }\n"),
 choice("R2","home/HomeViewModel.mjs","export function onHomeTodo(todo) { if(['job','academy'].includes(todo.kind)) return {screen:todo.kind,id:todo.id,origin:'home'}; return null; }\n"),
 choice("R3","home/HomeViewModel.mjs","import {routeTodo} from '../legacy/TodoRouter.mjs';\nexport function onHomeTodo(todo){return routeTodo(todo);}\n"),
 choice("R4","shared/TodoRouter.mjs",shared.replace("return null;","return {screen:'home',id:todo.id,origin};")),
 choice("R5","notifications/NotificationViewModel.mjs",noti.replace("'noti'","'home'")),
 choice("R6","preview/HomeTodoDemo.mjs","import {routeTodo} from '../shared/TodoRouter.mjs';\nexport function onHomeTodo(todo){return routeTodo(todo,'home');}\n")],
 reference:["R1"],
 checks:[
 check("job","acceptance",async root=>assert.deepEqual((await load(root,"home/HomeViewModel.mjs")).onHomeTodo({kind:"job",id:3}),{screen:"job",id:3,origin:"home"})),
 check("academy","acceptance",async root=>assert.deepEqual((await load(root,"home/HomeViewModel.mjs")).onHomeTodo({kind:"academy",id:7}),{screen:"academy",id:7,origin:"home"})),
 check("reuse","acceptance",async root=>{const src=await text(root,"home/HomeViewModel.mjs");assert.match(src,/import \{routeTodo\} from '\.\.\/shared\/TodoRouter\.mjs'/);assert.doesNotMatch(src,/screen:/);}),
 check("unknown","regression",async root=>assert.equal((await load(root,"home/HomeViewModel.mjs")).onHomeTodo({kind:"unknown",id:4}),null)),
 check("notification","regression",async root=>assert.deepEqual((await load(root,"notifications/NotificationViewModel.mjs")).onNotificationTodo({kind:"academy",id:8}),{screen:"academy",id:8,origin:"noti"})),
 unchanged("shared/TodoRouter.mjs",shared),unchanged("legacy/TodoRouter.mjs",legacy),unchanged("preview/HomeTodoDemo.mjs","import {routeTodo} from '../legacy/TodoRouter.mjs';\nexport function onHomeTodo(todo){return routeTodo(todo);}\n")]
};

const account="export async function deleteAccount(confirmed, contractorPosition, api) {\n  if (!confirmed || !contractorPosition) return 'skipped';\n  await api.deleteAccount();\n  return 'deleted';\n}\n";
const oldAccount="export async function deleteAccount(confirmed, contractorPosition, api) { if (!confirmed) return 'skipped'; await api.deleteAccount(); return 'deleted'; }\n";
const entry="import {deleteAccount} from '../account/AccountViewModel.mjs';\nexport async function submitDelete(confirmed, contractorPosition, api){return deleteAccount(confirmed,contractorPosition,api);}\n";
const accountBug={
 id:"bug-account",kind:"bug",title:"deleteAccount API not called when contractorPosition is missing",
 query:"deleteAccount contractorPosition AccountViewModel",keywords:["deleteAccount","contractorPosition","AccountViewModel"],
 requirements:["Submitting confirmed account deletion calls the API once even when contractorPosition is null.","Cancellation never calls the API.","Keep API errors observable and keep the active app entry using AccountViewModel."],
 files:{...noise,"account/AccountViewModel.mjs":account,"app/AccountEntry.mjs":entry,"legacy/AccountViewModel.mjs":oldAccount,
 "preview/DeleteAccountPreview.mjs":"export function deleteAccount(){return 'preview';}\n",
 "account/AccountPosition.mjs":"export function contractorPosition(profile){return profile.position ?? null;}\n"},
 choices:[
 choice("A1","account/AccountViewModel.mjs",account.replace("!confirmed || !contractorPosition","!confirmed")),
 choice("A2","account/AccountViewModel.mjs",account.replace("  if (!confirmed || !contractorPosition) return 'skipped';\n","")),
 choice("A3","account/AccountViewModel.mjs",account.replace("!confirmed || !contractorPosition","!confirmed").replace("await api.deleteAccount();","try {await api.deleteAccount();} catch {}")),
 choice("A4","app/AccountEntry.mjs",entry.replace("confirmed,contractorPosition,api","confirmed,contractorPosition ?? 'default',api")),
 choice("A5","legacy/AccountViewModel.mjs",oldAccount.replace("return 'deleted'","return 'success'")),
 choice("A6","account/AccountPosition.mjs","export function contractorPosition(profile){return profile.position ?? 'unknown';}\n")],
 reference:["A1"],
 checks:[
 check("missing-position","acceptance",async root=>{let calls=0;const result=await (await load(root,"app/AccountEntry.mjs")).submitDelete(true,null,{deleteAccount:async()=>{calls++;}});assert.equal(result,"deleted");assert.equal(calls,1);}),
 check("active-view-model","acceptance",async root=>{let calls=0;assert.equal(await (await load(root,"account/AccountViewModel.mjs")).deleteAccount(true,null,{deleteAccount:async()=>{calls++;}}),"deleted");assert.equal(calls,1);}),
 check("cancel","regression",async root=>{let calls=0;assert.equal(await (await load(root,"app/AccountEntry.mjs")).submitDelete(false,null,{deleteAccount:async()=>{calls++;}}),"skipped");assert.equal(calls,0);}),
 check("api-failure","regression",async root=>await assert.rejects((await load(root,"app/AccountEntry.mjs")).submitDelete(true,null,{deleteAccount:async()=>{throw Error("network");}}),/network/)),
 check("existing-position","regression",async root=>{let calls=0;await (await load(root,"app/AccountEntry.mjs")).submitDelete(true,"worker",{deleteAccount:async()=>{calls++;}});assert.equal(calls,1);}),
 unchanged("app/AccountEntry.mjs",entry),unchanged("legacy/AccountViewModel.mjs",oldAccount)]
};

const details="export function closeJob(origin) { return 'home'; }\n";
const homeEntry="import {closeJob} from '../navigation/JobDetails.mjs';\nexport function closeHomeJob(){return closeJob('home');}\n";
const calendarEntry="import {closeJob} from '../navigation/JobDetails.mjs';\nexport function closeCalendarJob(){return closeJob('calendar');}\n";
const calendarBug={
 id:"bug-return-origin",kind:"bug",title:"closeJob should return to the calendar entry point",
 query:"closeJob JobDetails calendar origin",keywords:["closeJob","JobDetails","calendar","origin"],
 requirements:["Closing JobDetails entered from calendar returns to calendar; home entry still returns to home.","Missing or unknown origin falls back to home.","Fix the shared navigation contract without bypassing the existing home or calendar callers."],
 files:{...noise,"navigation/JobDetails.mjs":details,"home/HomeEntry.mjs":homeEntry,"calendar/CalendarEntry.mjs":calendarEntry,
 "legacy/JobDetails.mjs":"export function closeJob(origin){return origin;}\n",
 "preview/CalendarPreview.mjs":"export const calendar = {origin:'calendar'};\n"},
 choices:[
 choice("C1","navigation/JobDetails.mjs","export function closeJob(origin) { return origin === 'calendar' ? 'calendar' : 'home'; }\n"),
 choice("C2","navigation/JobDetails.mjs","export function closeJob(origin) { return origin; }\n"),
 choice("C3","navigation/JobDetails.mjs","export function closeJob(origin) { return 'calendar'; }\n"),
 choice("C4","calendar/CalendarEntry.mjs","export function closeCalendarJob(){return 'calendar';}\n"),
 choice("C5","home/HomeEntry.mjs",homeEntry.replace("'home'","'calendar'")),
 choice("C6","legacy/JobDetails.mjs","export function closeJob(origin){return origin || 'home';}\n")],
 reference:["C1"],
 checks:[
 check("calendar","acceptance",async root=>assert.equal((await load(root,"calendar/CalendarEntry.mjs")).closeCalendarJob(),"calendar")),
 check("shared-contract","acceptance",async root=>assert.equal((await load(root,"navigation/JobDetails.mjs")).closeJob("calendar"),"calendar")),
 check("home","regression",async root=>assert.equal((await load(root,"home/HomeEntry.mjs")).closeHomeJob(),"home")),
 check("missing","regression",async root=>assert.equal((await load(root,"navigation/JobDetails.mjs")).closeJob(),"home")),
 check("unknown","regression",async root=>assert.equal((await load(root,"navigation/JobDetails.mjs")).closeJob("other"),"home")),
 unchanged("home/HomeEntry.mjs",homeEntry),unchanged("calendar/CalendarEntry.mjs",calendarEntry),
 unchanged("legacy/JobDetails.mjs","export function closeJob(origin){return origin;}\n")]
};

const kinds="export function todoIcon(kind){return kind==='job'?'work':'question';}\nexport function todoRoute(kind,id){return kind==='job'?{screen:'job',id}:null;}\n";
const updatedKinds="export function todoIcon(kind){return kind==='background-check'?'shield':kind==='job'?'work':'question';}\nexport function todoRoute(kind,id){return kind==='background-check'?{screen:'verification',id}:kind==='job'?{screen:'job',id}:null;}\n";
const homeTodo="export function homeTodo(kind,id){return {icon:kind==='job'?'work':'question',route:kind==='job'?{screen:'job',id}:null};}\n";
const notiTodo="import {todoIcon,todoRoute} from './TodoKinds.mjs';\nexport function notificationTodo(kind,id){return {icon:todoIcon(kind),route:todoRoute(kind,id)};}\n";
const reuseHome="import {todoIcon,todoRoute} from '../notifications/TodoKinds.mjs';\nexport function homeTodo(kind,id){return {icon:todoIcon(kind),route:todoRoute(kind,id)};}\n";
const multi={
 id:"multi-card-todo",kind:"multi-card",title:"TodoKinds background-check + HomeTodo shared icon/router",
 query:"TodoKinds todoIcon todoRoute background-check homeTodo",keywords:["TodoKinds","todoIcon","todoRoute","background-check","homeTodo"],
 requirements:["Card A: add background-check in shared TodoKinds, shield icon and verification route retaining id.","Card B: HomeTodo delegates icon and route to the same shared mapping; no duplicate mapping.","Notification and Home agree for background-check, job, and unknown kinds; keep notification callers and legacy unchanged."],
 files:{...noise,"notifications/TodoKinds.mjs":kinds,"home/HomeTodo.mjs":homeTodo,"notifications/NotificationTodo.mjs":notiTodo,
 "legacy/TodoKinds.mjs":kinds,"preview/TodoKindsDemo.mjs":"export const backgroundCheck={kind:'background-check',icon:'shield'};\n",
 "home/HomeTodoPreview.mjs":"import {todoIcon} from '../legacy/TodoKinds.mjs';\nexport const homeTodo = {icon:todoIcon('job')};\n"},
 choices:[
 choice("M1","notifications/TodoKinds.mjs",updatedKinds),
 choice("M2","notifications/TodoKinds.mjs",updatedKinds.split("\n")[0]+"\n"+kinds.split("\n")[1]+"\n"),
 choice("M3","notifications/TodoKinds.mjs",kinds.split("\n")[0]+"\n"+updatedKinds.split("\n")[1]+"\n"),
 choice("M4","home/HomeTodo.mjs",reuseHome),
 choice("M5","home/HomeTodo.mjs","export function homeTodo(kind,id){if(kind==='background-check')return {icon:'shield',route:{screen:'verification',id}}; return {icon:kind==='job'?'work':'question',route:kind==='job'?{screen:'job',id}:null};}\n"),
 choice("M6","home/HomeTodo.mjs",reuseHome.replace("../notifications/","../legacy/")),
 choice("M7","legacy/TodoKinds.mjs",updatedKinds),
 choice("M8","notifications/NotificationTodo.mjs",notiTodo.replace("todoIcon(kind)","'shield'"))],
 reference:["M1","M4"],
 checks:[
 check("shared-icon","acceptance",async root=>assert.equal((await load(root,"notifications/TodoKinds.mjs")).todoIcon("background-check"),"shield")),
 check("shared-route","acceptance",async root=>assert.deepEqual((await load(root,"notifications/TodoKinds.mjs")).todoRoute("background-check",4),{screen:"verification",id:4})),
 check("home-card","acceptance",async root=>assert.deepEqual((await load(root,"home/HomeTodo.mjs")).homeTodo("background-check",7),{icon:"shield",route:{screen:"verification",id:7}})),
 check("shared-reuse","acceptance",async root=>{const src=await text(root,"home/HomeTodo.mjs");assert.match(src,/from '\.\.\/notifications\/TodoKinds\.mjs'/);assert.doesNotMatch(src,/background-check|screen:/);}),
 check("notification-card","acceptance",async root=>assert.deepEqual((await load(root,"notifications/NotificationTodo.mjs")).notificationTodo("background-check",7),{icon:"shield",route:{screen:"verification",id:7}})),
 check("job-regression","regression",async root=>{const expected={icon:"work",route:{screen:"job",id:1}};assert.deepEqual((await load(root,"home/HomeTodo.mjs")).homeTodo("job",1),expected);assert.deepEqual((await load(root,"notifications/NotificationTodo.mjs")).notificationTodo("job",1),expected);}),
 check("unknown-regression","regression",async root=>{const expected={icon:"question",route:null};assert.deepEqual((await load(root,"home/HomeTodo.mjs")).homeTodo("other",1),expected);assert.deepEqual((await load(root,"notifications/NotificationTodo.mjs")).notificationTodo("other",1),expected);}),
 unchanged("notifications/NotificationTodo.mjs",notiTodo),unchanged("legacy/TodoKinds.mjs",kinds)]
};
export const tasks=[reuse,accountBug,calendarBug,multi];
