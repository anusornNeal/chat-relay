export function fixtureSnapshot(){
  return {apiVersion:1,ownerEpoch:"fixture",cursor:{consumerId:"fixture-ui",producerEpoch:"fixture",sequence:5},sessions:[
    {taskSessionId:"fixture-rel-52",title:"REL-52 · File Index",project:"chat-relay",status:"running",workspace:{mode:"isolated",state:"ready",label:"feat/REL-52-full-file-index"},job:{jobId:"fixture-job",state:"running"},activity:[{requestId:"fixture-1",at:"2026-11-30T06:30:00+07:00",type:"tool.completed",action:"index.refresh",ok:true},{requestId:"fixture-2",at:"2026-11-30T06:31:00+07:00",type:"job.changed",action:"test.run"}],changes:["packages/full-runtime/src/intelligence/files/index.mjs","test/full-file-index/index.test.mjs"],output:{text:"Fixture output only. No real task executed.",truncated:false}},
    {taskSessionId:"fixture-rel-53",title:"REL-53 · Symbol Graph",project:"chat-relay",status:"pending",workspace:{mode:"none",state:"pending"},activity:[],changes:[]}
  ],partial:false};
}
