import {parentPort} from "node:worker_threads";
import {parseFile} from "./parse.mjs";
parentPort.on("message",({requestId,files})=>{
  try{parentPort.postMessage({requestId,results:files.map(file=>({path:file.path,parsed:parseFile(file)}))});}
  catch{parentPort.postMessage({requestId,error:"full_graph_parser_failed"});}
});
