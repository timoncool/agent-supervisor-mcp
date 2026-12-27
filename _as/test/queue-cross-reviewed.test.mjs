import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { createHash } from "node:crypto";

// Inject the synthetic review only in the isolated test module. No production
// option lets a caller approve a manifest or provide its own trust anchor.
const hooks=registerHooks({load(url,context,next) {
  const mod=next(url,context);
  return url.endsWith("/queue-cross.mjs?fixture")
    ? {...mod,source:mod.source+"\nexport { reviewedInsertions, insertionReviews };"}
    : mod;
}});
const {reviewedInsertions, insertionReviews}=await import("../queue-cross.mjs?fixture");
hooks.deregister();

const digest=data=>createHash("sha256").update(data).digest("hex");
const a="a".repeat(40), b="b".repeat(40), path="lib.rs";
const scope=[path,"other.rs"];
const before=Buffer.from("é\r\nend\n"), insert="#[test]\nfn extra() {}\n";
const after=Buffer.from("é\r\n"+insert+"end\n");
const delta=Buffer.from(":100644 100644 "+a+" "+b+" M\0"+path+"\0");
const old=Buffer.from("test prior ... ok\n");
const fresh=Buffer.from("test extra ... ok\ntest prior ... ok\n");
const review={version:1,path,control_sha256:digest("control"),original_log_sha256:digest(old),
  original_hash:digest(before),current_hash:digest(after),preserved:["prior"],additional:["extra"],
  insertions:[{line:2,count:2,sha256:digest(insert)}]};
function verify(options={}) {
  const raw=Buffer.from(JSON.stringify({...review,...options.review}));
  const key=digest(raw);
  const entry={mode:"recheck",sha256:review.control_sha256,reviewed_insertions_sha256:key,...options.entry};
  const doc={checks:[{artifact_sha256:digest(fresh),first_byte:0,end_byte:fresh.length}]};
  const store={evidence:k=>k===key ? raw : k===digest(old) ? old : options.log ?? fresh};
  const tip={call(args) {
    if (args[0]==="merge-base") return "";
    if (args[0]==="cat-file") return args[2]===a ? before : options.blob ?? after;
    assert.deepEqual(args.slice(-2),scope);
    return options.diff ?? delta;
  }};
  if (!options.unsigned) insertionReviews.add(key);
  try { reviewedInsertions(tip,a,b,scope,entry,doc,store); }
  finally { insertionReviews.delete(key); }
}

test("reviewed test insertions preserve every original byte and case",()=>verify());
for (const [name,options] of Object.entries({
  unsigned:{unsigned:true},wrongReceipt:{entry:{sha256:digest("another")}},transfer:{entry:{transfer:{}}},
  noRecheck:{entry:{mode:undefined}},otherPath:{diff:Buffer.concat([delta,delta])},
  executable:{diff:Buffer.from(delta.toString().replace("100644","100755"))},
  changedTest:{blob:Buffer.concat([after,Buffer.from("!")])},lostCase:{log:Buffer.from("test extra ... ok\n")},
  unrelated:{review:{path:"other.rs"}},wrongLine:{review:{insertions:[{...review.insertions[0],line:1}]}},
  editedOriginal:{blob:Buffer.from("x\n"+insert+"end\n"),review:{current_hash:digest("x\n"+insert+"end\n")}}
})) test("reject reviewed insertion drift: "+name,()=>assert.throws(()=>verify(options),/cross_(review|drift)/));
