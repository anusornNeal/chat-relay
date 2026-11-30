// New synthetic model tasks, not used to tune Candidate 22 or the earlier
// four-task success proxy. No company source; only trusted patch alternatives.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import {pathToFileURL} from "node:url";
const load=(root,file)=>import(pathToFileURL(path.join(root,file)).href);
const read=(root,file)=>fs.readFile(path.join(root,file),"utf8");
const check=(id,kind,run)=>({id,kind,run});
const choice=(id,file,content)=>({id,file,content});
const unchanged=(file,original)=>check("preserve:"+file,"regression",async root=>assert.equal(await read(root,file),original));
const noise=Object.fromEntries(Array.from({length:18},(_,i)=>["misc/Widget"+i+".mjs","export const widget"+i+" = {ready:true};\n"]));

const refresh="export async function refreshUnread(previous, loadCount) {\n  try { const unread = await loadCount(); return {unread,error:false}; }\n  catch { return {unread:0,error:true}; }\n}\n";
const header="import {refreshUnread} from '../notifications/UnreadState.mjs';\nexport async function refreshHeader(previous, loadCount) { return refreshUnread(previous, loadCount); }\n";
const legacy="export async function refreshUnread(previous, loadCount) { return {unread:previous,error:false}; }\n";
const refreshTask={
 id:"heldout-unread-failure",kind:"bug",title:"refreshUnread loses notification badge on API failure",
 query:"refreshUnread UnreadState refreshHeader",keywords:["refreshUnread","UnreadState","refreshHeader"],
 requirements:["When loadCount fails, refreshUnread keeps the previous unread count and reports error true.","Successful refreshHeader uses the returned count, including zero.","Preserve the existing error contract and callers; do not change the legacy implementation."],
 publicChecks:["failure-keeps-count","success-zero"],
 files:{...noise,"notifications/UnreadState.mjs":refresh,"app/Header.mjs":header,"legacy/UnreadState.mjs":legacy,"preview/UnreadStatePreview.mjs":"import {refreshUnread} from '../legacy/UnreadState.mjs';\nexport const preview=refreshUnread;\n"},
 choices:[
  choice("U1","notifications/UnreadState.mjs",refresh.replace("unread:0,error:true","unread:previous,error:true")),
  choice("U2","notifications/UnreadState.mjs",refresh.replace("unread:0,error:true","unread:previous,error:false")),
  choice("U3","notifications/UnreadState.mjs",refresh.replace("unread:0,error:true","unread:previous,error:true").replace("{unread,error:false}","{unread:unread || previous,error:false}")),
  choice("U4","notifications/UnreadState.mjs","export async function refreshUnread(previous, loadCount) { return {unread:previous,error:false}; }\n"),
  choice("U5","app/Header.mjs","export async function refreshHeader(previous,loadCount){try{return {unread:await loadCount(),error:false};}catch{return {unread:previous,error:true};}}\n"),
  choice("U6","legacy/UnreadState.mjs",legacy.replace("error:false","error:true"))],
 reference:["U1"],
 checks:[
  check("failure-keeps-count","acceptance",async root=>assert.deepEqual(await (await load(root,"app/Header.mjs")).refreshHeader(9,async()=>{throw Error("network");}),{unread:9,error:true})),
  check("direct-failure-zero","acceptance",async root=>assert.deepEqual(await (await load(root,"notifications/UnreadState.mjs")).refreshUnread(0,async()=>{throw Error("offline");}),{unread:0,error:true})),
  check("success-zero","regression",async root=>assert.deepEqual(await (await load(root,"app/Header.mjs")).refreshHeader(9,async()=>0),{unread:0,error:false})),
  check("success-update","regression",async root=>assert.deepEqual(await (await load(root,"app/Header.mjs")).refreshHeader(2,async()=>5),{unread:5,error:false})),
  unchanged("app/Header.mjs",header),unchanged("legacy/UnreadState.mjs",legacy)]
};

const rules="export function canSubmit(payment){return payment.kind==='card' && payment.amount>0;}\nexport function paymentLabel(kind){return kind==='card'?'Card':'Unknown';}\n";
const newRules="export function canSubmit(payment){return payment.amount>0 && (payment.kind==='card' || (payment.kind==='transfer' && Boolean(payment.reference)));}\nexport function paymentLabel(kind){return kind==='transfer'?'Bank transfer':kind==='card'?'Card':'Unknown';}\n";
const checkout="export function checkoutState(payment){return {enabled:payment.kind==='card' && payment.amount>0,label:payment.kind==='card'?'Card':'Unknown'};}\n";
const newCheckout="import {canSubmit,paymentLabel} from '../payments/PaymentRules.mjs';\nexport function checkoutState(payment){return {enabled:canSubmit(payment),label:paymentLabel(payment.kind)};}\n";
const history="import {paymentLabel} from '../payments/PaymentRules.mjs';\nexport function historyLabel(kind){return paymentLabel(kind);}\n";
const paymentTask={
 id:"heldout-payment-rules",kind:"multi-card",title:"PaymentRules support transfer and checkoutState reuse",
 query:"PaymentRules canSubmit paymentLabel checkoutState",keywords:["PaymentRules","canSubmit","paymentLabel","checkoutState"],
 requirements:["Card A: shared canSubmit allows transfer only with positive amount and a reference; paymentLabel displays Bank transfer.","Card B: checkoutState delegates enabled and label to shared PaymentRules rather than duplicating rules.","Keep card payments, invalid amount handling, unknown kind behavior and historyLabel; do not change legacy rules."],
 publicChecks:["transfer-valid","checkout-transfer","transfer-no-reference"],
 files:{...noise,"payments/PaymentRules.mjs":rules,"checkout/CheckoutState.mjs":checkout,"history/HistoryLabel.mjs":history,"legacy/PaymentRules.mjs":rules,"preview/CheckoutStatePreview.mjs":"import {paymentLabel} from '../legacy/PaymentRules.mjs';\nexport const checkoutState={label:paymentLabel('card')};\n"},
 choices:[
  choice("P1","payments/PaymentRules.mjs",newRules),
  choice("P2","payments/PaymentRules.mjs",newRules.replace(" && Boolean(payment.reference)","")),
  choice("P3","payments/PaymentRules.mjs",newRules.split("\n")[0]+"\n"+rules.split("\n")[1]+"\n"),
  choice("P4","checkout/CheckoutState.mjs",newCheckout),
  choice("P5","checkout/CheckoutState.mjs",newCheckout.replace("../payments/","../legacy/")),
  choice("P6","checkout/CheckoutState.mjs",newRules+"export function checkoutState(payment){return {enabled:canSubmit(payment),label:paymentLabel(payment.kind)};}\n"),
  choice("P7","legacy/PaymentRules.mjs",newRules),
  choice("P8","history/HistoryLabel.mjs",history.replace("paymentLabel(kind)","'Bank transfer'"))],
 reference:["P1","P4"],
 checks:[
  check("transfer-valid","acceptance",async root=>assert.equal((await load(root,"payments/PaymentRules.mjs")).canSubmit({kind:"transfer",amount:30,reference:"x"}),true)),
  check("shared-label","acceptance",async root=>assert.equal((await load(root,"payments/PaymentRules.mjs")).paymentLabel("transfer"),"Bank transfer")),
  check("checkout-transfer","acceptance",async root=>assert.deepEqual((await load(root,"checkout/CheckoutState.mjs")).checkoutState({kind:"transfer",amount:30,reference:"x"}),{enabled:true,label:"Bank transfer"})),
  check("shared-reuse","acceptance",async root=>{const src=await read(root,"checkout/CheckoutState.mjs");assert.match(src,/from '\.\.\/payments\/PaymentRules\.mjs'/);assert.doesNotMatch(src,/payment\.amount|kind===/);}),
  check("history-transfer","acceptance",async root=>assert.equal((await load(root,"history/HistoryLabel.mjs")).historyLabel("transfer"),"Bank transfer")),
  check("transfer-no-reference","regression",async root=>assert.equal((await load(root,"payments/PaymentRules.mjs")).canSubmit({kind:"transfer",amount:30}),false)),
  check("card","regression",async root=>assert.deepEqual((await load(root,"checkout/CheckoutState.mjs")).checkoutState({kind:"card",amount:20}),{enabled:true,label:"Card"})),
  check("invalid-amount","regression",async root=>assert.equal((await load(root,"payments/PaymentRules.mjs")).canSubmit({kind:"transfer",amount:0,reference:"x"}),false)),
  check("unknown-kind","regression",async root=>assert.deepEqual((await load(root,"checkout/CheckoutState.mjs")).checkoutState({kind:"cash",amount:20}),{enabled:false,label:"Unknown"})),
  unchanged("history/HistoryLabel.mjs",history),unchanged("legacy/PaymentRules.mjs",rules)]
};
export const heldOutTasks=[refreshTask,paymentTask];
