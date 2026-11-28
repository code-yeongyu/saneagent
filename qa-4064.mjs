import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { existsSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeSandbox, guardRealAuth } from "./.agents/skills/senpi-qa/scripts/lib/common.mjs";
import { RpcQaClient } from "./.agents/skills/senpi-qa/scripts/lib/rpc-qa-client.mjs";
import { API_PRESETS, hermeticEnv, writeMockModelsJson } from "./.agents/skills/senpi-qa/scripts/lib/mock-loop-support.mjs";
import { withTimeout } from "./.agents/skills/senpi-qa/scripts/lib/with-timeout.mjs";

const box = makeSandbox("image-queue-4064");
const guard = guardRealAuth();
const started = Promise.withResolvers();
const release = Promise.withResolvers();
const preset = API_PRESETS["openai-completions"];
let requests = 0;
const server = createServer(async (req, res) => {
  for await (const _ of req) {}
  if (++requests === 1) { started.resolve(); await release.promise; }
  res.writeHead(200, {"Content-Type": "text/event-stream"});
  const chunk = (delta, finish_reason) => `data: ${JSON.stringify({id:"qa", object:"chat.completion.chunk", created:1, model:preset.modelId, choices:[{index:0,delta,finish_reason}]})}\n\n`;
  res.end(chunk({role:"assistant",content:"ok"},null)+chunk({},"stop")+"data: [DONE]\n\n");
});
let client;
const receipt = {};
try {
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  const port=server.address().port;
  writeMockModelsJson(box.agentDir,{port,url:`http://127.0.0.1:${port}/v1`},"openai-completions",{input:["text","image"]});
  client=new RpcQaClient({env:hermeticEnv(box.env),cwd:box.cwd,extraArgs:["--provider",preset.provider,"--model",preset.modelId,"--no-extensions"]});
  assert.equal((await client.send({type:"get_state"},60000)).success,true);
  assert.equal((await client.send({type:"prompt",message:"start"})).success,true);
  await withTimeout(started.promise,"first mock request",15000);
  for(const data of ["YQ==","Yg=="]) {
    const ack=await client.send({type:"steer",message:"",images:[{type:"image",mimeType:"image/png",data}]});
    assert.equal(ack.success,true,ack.error);
  }
  receipt.queued=(await client.send({type:"get_state"})).data.pendingMessageCount;
  assert.equal(receipt.queued,2);
  release.resolve();
  await client.waitForEvent(e=>e.type==="agent_settled",0,30000);
  receipt.delivered=client.events.filter(e=>e.type==="message_start" && e.message?.role==="user").flatMap(e=>(Array.isArray(e.message.content)?e.message.content:[]).filter(b=>b.type==="image").map(b=>b.data));
  assert.deepEqual(receipt.delivered,["YQ==","Yg=="]);
  receipt.remaining=(await client.send({type:"get_state"})).data.pendingMessageCount;
  assert.equal(receipt.remaining,0);
  const log=join(box.agentDir,"logs","session.log");
  receipt.outlivedWarnings=existsSync(log)?readFileSync(log,"utf8").split("\n").filter(l=>l.includes("queued_input_outlived_run")).length:0;
  assert.equal(receipt.outlivedWarnings,0);
} finally {
  release.resolve();
  if(client){client.close(); try{await client.waitForExit();}finally{client.kill();}}
  server.closeAllConnections(); await new Promise(done=>server.close(done));
  box.cleanup();
  receipt.sandboxRemoved=!existsSync(box.dir); receipt.authUnchanged=guard.assertUnchanged();
  console.log(JSON.stringify(receipt));
}
assert.ok(receipt.sandboxRemoved && receipt.authUnchanged);
const out="local-ignore/qa-evidence/20261122-4064-image-queue";
mkdirSync(out,{recursive:true}); writeFileSync(join(out,"rpc-summary.json"),JSON.stringify(receipt,null,2)+"\n");
