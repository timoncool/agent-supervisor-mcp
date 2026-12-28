import test from "node:test";
import assert from "node:assert/strict";
// Synthetic, byte-pinned fixtures. No desktop approvals or sessions.
const samples={
  "acpp-scope": {
    "version": 1,
    "queue": "D:/example/_as/queues/sample-queue.json",
    "versionHash": "fc1c0e0c7ae8690bf702ade724d2543f81603a03b3956338f76ddef54ad713b9",
    "epoch": "test-epoch",
    "binding": {
      "session_id": "sample-queue",
      "cwd": "D:/example/_rtest/sample-run-acpp-real",
      "policy_revision": 0
    },
    "head": "a4520739c299bbf6bee94e1807c24d40e9ab4101",
    "reviews": [
      {
        "id": "APP-AMPH-ASSETS",
        "stage": "QABC7A8E63",
        "decision": "325151e100925bb1403bee135ca5d83f05353aae803f26803926333d67fffe5f",
        "brief": "016ff5035488fe9dd2906d5829b478acac9a41e6681403b0e9fa56c4dd84eb78",
        "preflight_id": "probe-APP-AMPH-ASSETS",
        "graph": "0f54e00487e46c2a4e18c7e9763ac678e106bcb58f5995258aa6db2f694d88c8"
      },
      {
        "id": "APP-DUPLEX-TRANSPORT-PROTOCOL",
        "stage": "QA4335ACC0",
        "decision": "be8e9a5353ab83ec4a72ed30052f5544383e95a0cb84d07e205540d78b20de69",
        "brief": "2f0f702d91895f9c3d3e04b42e141ad0ab6a434a1894217c5f886009b62750ab",
        "preflight_id": "probe-APP-DUPLEX-TRANSPORT-PROTOCOL",
        "graph": "d44f6d29aedc14d706165e80c89db67312b34f5454afd7228a629768e8f1774b"
      }
    ]
  },
  "acpp-scope-2": {
    "version": 1,
    "queue": "D:/example/_as/queues/sample-queue.json",
    "versionHash": "fc1c0e0c7ae8690bf702ade724d2543f81603a03b3956338f76ddef54ad713b9",
    "epoch": "test-epoch",
    "binding": {
      "session_id": "sample-queue",
      "cwd": "D:/example/_rtest/sample-run-acpp-real",
      "policy_revision": 0
    },
    "head": "9f68a063b36a5def6b532a70310ad37974ef2dbd",
    "reviews": [
      {
        "id": "APP-AMPH-FP8",
        "stage": "QA0A62C0E6",
        "decision": "581f4f0eb540272cbe3feaa90922eb9bccb26b02519ebfda061dc8b1883748a3",
        "brief": "639b13aee679bf711833cfb5b1da67161132b3221858abc314bf2d47b00cd6f8",
        "preflight_id": "probe-APP-AMPH-FP8",
        "graph": "54213a1afc1f847647044b52dfa0c055ae4c95061ab1489a15738afabaaf1d4d"
      },
      {
        "id": "APP-AMPH-TURNS",
        "stage": "QA8B933B30",
        "decision": "093079b729c4d4a9d64e1062dfb7c0b5c70fdc9583f563d88b51ee41484c085e",
        "brief": "d755ffb7dc59e11e00779c1f36cac41b2766f6f52cf27858ce13a839d0831ac9",
        "preflight_id": "probe-APP-AMPH-TURNS",
        "graph": "a0b304950faea3451db043dddd73e89ace02049f15afd67c2ba427839c0ceee3"
      }
    ]
  },
  "dub-scope": {
    "version": 1,
    "queue": "D:/example/_as/queues/sample-queue.json",
    "versionHash": "fc1c0e0c7ae8690bf702ade724d2543f81603a03b3956338f76ddef54ad713b9",
    "epoch": "test-epoch",
    "binding": {
      "session_id": "sample-queue",
      "cwd": "D:/example/_rtest/sample-run-dub-7abecbd2",
      "policy_revision": 0
    },
    "head": "f0f9ed11614f67ab2f368db68dff79f1dda1a931",
    "reviews": [
      {
        "id": "APP-DUPLEX-TRANSPORT-CONTROL",
        "stage": "QAC2280054",
        "decision": "3020ea53f7051e408b81a094e0ac439d611aa9130a4836ab43901bdb853da929",
        "brief": "9311d806c34af4c47d424fee51cd43e4896c2313b3370d23df367b06bf9280f4",
        "preflight_id": "probe-APP-DUPLEX-TRANSPORT-CONTROL",
        "graph": "92dbde73190783b6ab3676c0bb618d2ec80622ba3c37362f2de35bc843c2112e"
      }
    ]
  },
  "acpp-scope-3": {
    "version": 1,
    "queue": "D:/example/_as/queues/sample-queue.json",
    "versionHash": "fc1c0e0c7ae8690bf702ade724d2543f81603a03b3956338f76ddef54ad713b9",
    "epoch": "test-epoch",
    "binding": {
      "session_id": "sample-queue",
      "cwd": "D:/example/_rtest/sample-run-acpp-real",
      "policy_revision": 0
    },
    "head": "9f68a063b36a5def6b532a70310ad37974ef2dbd",
    "reviews": [
      {
        "id": "APP-AMPH-PERCEPTION",
        "stage": "QA7EBD25B2",
        "decision": "455585ffb8ea91234295fc6488b9a150ab6aa67d49ef47bc7ff70b2fdadbc040",
        "brief": "37cc6da171ee989b8d4231b6337b7b1e39e5cbe7add9f15c12bba687fdb168ce",
        "preflight_id": "probe-APP-AMPH-PERCEPTION",
        "graph": "4735746f02cddc51f0b4cbdd7f2262b430fe4bcdb6285509a73efb163f850559"
      },
      {
        "id": "APP-AMPH-TALKER",
        "stage": "QA0ED15CEE",
        "decision": "24bb44d9f7801bcc3830ea1f2643047a04b98b22a18d55a23ff0f2062cf4fc9d",
        "brief": "539595230a67b856a7a9cab0b978e950d047ff74ffb04f6b74aeb53433a8cee6",
        "preflight_id": "probe-APP-AMPH-TALKER",
        "graph": "0c78dc11bcf1107264299c97e4453b5524b2848c4255001d2ba48d03dd5072b3"
      }
    ]
  },
  "acpp-scope-4": {
    "version": 1,
    "queue": "D:/example/_as/queues/sample-queue.json",
    "versionHash": "fc1c0e0c7ae8690bf702ade724d2543f81603a03b3956338f76ddef54ad713b9",
    "epoch": "test-epoch",
    "binding": {
      "session_id": "sample-queue",
      "cwd": "D:/example/_rtest/sample-run-acpp-real",
      "policy_revision": 0
    },
    "head": "6a4e73a15994990f49b433ecdf3f33c2e78d1f73",
    "reviews": [
      {
        "id": "APP-AMPH-VOCODER",
        "stage": "QA45BACA30",
        "decision": "d9df85091706062853acd32aa42e22149d74169f9908fa46af8f66b671285ade",
        "brief": "60f70e2cf2af162c253ab936cefbe660244994407b05bba2671acdb14cf61a8a",
        "preflight_id": "probe-APP-AMPH-VOCODER",
        "graph": "a5a67272eb1a7a6fcde3c6ebde7b92d3972d0eb2628811ef3b4c8b05fd44f8c0"
      }
    ]
  },
  "acpp-scope-5": {
    "version": 1,
    "queue": "D:/example/_as/queues/sample-queue.json",
    "versionHash": "fc1c0e0c7ae8690bf702ade724d2543f81603a03b3956338f76ddef54ad713b9",
    "epoch": "test-epoch",
    "binding": {
      "session_id": "sample-queue",
      "cwd": "D:/example/_rtest/sample-run-acpp-real",
      "policy_revision": 0
    },
    "head": "7071887f579a2f2df8807b2c0d42f9e3e39432ea",
    "reviews": [
      {
        "id": "APP-AMPH-FP8-CUDA",
        "stage": "QA917C342B",
        "decision": "6e4ed1c2fb7392d42624575640913681e2fadbc5e2e9993e17b79154d2a10dc3",
        "brief": "ae7d1390a72ab07ddfdcbcfca63db6d969ee27ea370766a1d66fd2ad52e90632",
        "preflight_id": "probe-APP-AMPH-FP8-CUDA",
        "graph": "68db13c15b905662018d1d10ff4a157d9629303797ae9d7798802a1308e364e4"
      }
    ]
  },
  "acpp-scope-6": {
    "version": 1,
    "queue": "D:/example/_as/queues/sample-queue.json",
    "versionHash": "fc1c0e0c7ae8690bf702ade724d2543f81603a03b3956338f76ddef54ad713b9",
    "epoch": "test-epoch",
    "binding": {
      "session_id": "sample-queue",
      "cwd": "D:/example/_rtest/sample-run-acpp-real",
      "policy_revision": 0
    },
    "head": "1f470e553d950c6f5dcf74abd4e83ee0ea330464",
    "reviews": [
      {
        "id": "APP-AMPH-BACKBONE",
        "stage": "QA601EB6E1",
        "decision": "2c14d6706fc034656589b5ed342bb0174d91243f6e946515f9cc49fe4694b7cc",
        "brief": "fd4efd8a5bb41f4f9d2ba2a8e9f20b2e461afea7af91ed68d76276207036607e",
        "preflight_id": "probe-APP-AMPH-BACKBONE",
        "graph": "b0864580c575710666b35b7db0fc34cf666c3c676b12aec3a8a34124b839d92a"
      }
    ]
  },
  "acpp-scope-7": {
    "version": 1,
    "queue": "D:/example/_as/queues/sample-queue.json",
    "versionHash": "fc1c0e0c7ae8690bf702ade724d2543f81603a03b3956338f76ddef54ad713b9",
    "epoch": "test-epoch",
    "binding": {
      "session_id": "sample-queue",
      "cwd": "D:/example/_rtest/sample-run-acpp-real",
      "policy_revision": 0
    },
    "head": "fe2b8e0d9f3d10cb108bce7bead9f8ca540f3316",
    "reviews": [
      {
        "id": "APP-AMPH-FUSION",
        "stage": "QAD8E14E98",
        "decision": "645672ca57c668806fc260800f3ecac2ef5286b10f904480190f8768db6ada0b",
        "brief": "ba7fbb202f5f523cc675506beae418896f81a4156b7b3f0a2de228f82869baf0",
        "preflight_id": "probe-APP-AMPH-FUSION",
        "graph": "1f6a7cbbc45dd7b5498d92a361b5419947e857e2e6b6321e436e73b1d4a07e9a"
      }
    ]
  },
  "acpp-scope-8": {
    "version": 1,
    "queue": "D:/example/_as/queues/sample-queue.json",
    "versionHash": "fc1c0e0c7ae8690bf702ade724d2543f81603a03b3956338f76ddef54ad713b9",
    "epoch": "test-epoch",
    "binding": {
      "session_id": "sample-queue",
      "cwd": "D:/example/_rtest/sample-run-acpp-real",
      "policy_revision": 0
    },
    "head": "fe2b8e0d9f3d10cb108bce7bead9f8ca540f3316",
    "reviews": [
      {
        "id": "APP-ACPP-NINJA",
        "stage": "QAC4317893",
        "decision": "f4b50ca690f50c96161325b973b446a96d7fe4a33f821a935c7fca21a9e051aa",
        "brief": "55438ac26df9b279c65dd28603c74b0c1c6cb518bc4f2e9a823740722a951d78",
        "preflight_id": "probe-APP-ACPP-NINJA",
        "graph": "060b0d140ea6cf93ddc95ce6b2b4c0ebe2263a11fa14aa85033c9cdd18368126"
      }
    ]
  },
  "acpp-scope-9": {
    "version": 1,
    "queue": "D:/example/_as/queues/sample-queue.json",
    "versionHash": "fc1c0e0c7ae8690bf702ade724d2543f81603a03b3956338f76ddef54ad713b9",
    "epoch": "test-epoch",
    "binding": {
      "session_id": "sample-queue",
      "cwd": "D:/example/_rtest/sample-run-acpp-real",
      "policy_revision": 0
    },
    "head": "f0242d01ce2be3b06c8b6591daa879775cced4b5",
    "reviews": [
      {
        "id": "APP-AMPH-SESSION",
        "stage": "QA46DC1E54",
        "decision": "6f9077ec3e73048bf8a1f16d8ed3951892478099237854cc334a8d6a1a71ab36",
        "brief": "93c5c99ec06f49780197642736dcdaf3b73f33e4cf0b5bfb8bf383b316f33fb2",
        "preflight_id": "probe-APP-AMPH-SESSION",
        "graph": "14f59230c7a8f565e78383b118df36562b53f2bf1444f0a02820f7c5f91fcd20"
      }
    ]
  }
};
function fixtureText(url){return JSON.stringify(samples[url.pathname.split("/").at(-1).replace(/\.json$/,"")]);}
import {addDubReview,extendExactScope,scopeAddendum,exactReview,binding,native} from "../queue-wake.mjs";
const raw=Buffer.from(fixtureText(new URL("../../acpp-scope.json",import.meta.url),"utf8").replaceAll("\r\n","\n"));
const ref=JSON.parse(raw);
function auth(){
  return {versionHash:ref.versionHash,file:native(ref.queue),epoch:ref.epoch,
    bindings:[{...ref.binding,cwd:"D:/example/music-studios/sample-studio"}],restricted:new Map()};
}
test("pinned ACPP scope grants exactly two names under the existing approved session",()=>{
  const a=auth(),old={cwd:a.bindings[0].cwd,id:"other"};
  const sessions=[{id:ref.binding.session_id,approval_state:"approved",policy_revision:0}];
  const previous=binding(a,old,sessions);
  scopeAddendum(a,raw);
  assert.equal(binding(a,old,sessions),previous);
  assert.equal(a.versionHash,ref.versionHash);
  for (const review of ref.reviews){
    const t={id:review.id,cwd:ref.binding.cwd};
    assert.deepEqual(exactReview(a,t),review);
    assert.equal(binding(a,t,sessions),a.bindings[1]);
    assert.equal(binding(a,t,[{...sessions[0],approval_state:"denied"}]),undefined);
    assert.equal(binding(a,{...t,cwd:old.cwd},sessions),undefined);
    assert.equal(binding(a,{...t,policy_revision:1},sessions),undefined);
  }
  assert.equal(binding(a,{id:"other",cwd:ref.binding.cwd},sessions),undefined);
});
test("substituted approval, revision or epoch never inherits a grant",()=>{
  assert.throws(()=>scopeAddendum(auth(),Buffer.concat([raw,Buffer.from(" ")])));
  assert.throws(()=>scopeAddendum({...auth(),epoch:"else"},raw));
  assert.throws(()=>scopeAddendum({...auth(),versionHash:"bad"},raw));
});

test("extending reviewed ACPP preserves originals and restricts new admissions to exact decisions",()=>{
 const bytes=Buffer.from(fixtureText(new URL("../../acpp-scope-2.json",import.meta.url),"utf8").replaceAll("\r\n","\n"));
 const grant=JSON.parse(bytes);
 const a=auth();
 assert.throws(()=>extendExactScope(a,bytes));
 scopeAddendum(a,raw);
 assert.throws(()=>extendExactScope(a,Buffer.concat([bytes,Buffer.from(" ")])));
 extendExactScope(a,bytes);
 assert.throws(()=>extendExactScope(a,bytes));
 const session=[{id:ref.binding.session_id,approval_state:"approved",policy_revision:0}];
 for(const review of [...ref.reviews,...grant.reviews]){
   const t={id:review.id,cwd:ref.binding.cwd};
   assert.equal(binding(a,t,session),a.bindings[1]);
   assert.equal(exactReview(a,t).decision,review.decision);
   assert.equal(binding(a,{...t,cwd:a.bindings[0].cwd},session),undefined);
 }
 assert.equal(binding(a,{id:"APP-AMPH-OTHER",cwd:ref.binding.cwd},session),undefined);
 assert.equal(a.versionHash,grant.versionHash);
});

test("Dub control keeps four exact ACPP grants but authorizes no sibling or alias",()=>{
 const read=name=>Buffer.from(fixtureText(new URL("../../"+name+".json",import.meta.url),"utf8").replaceAll("\r\n","\n"));
 const bytes=read("dub-scope"),grant=JSON.parse(bytes);
 const a=auth();
 scopeAddendum(a,raw);
 assert.throws(()=>addDubReview(a,bytes));
 extendExactScope(a,read("acpp-scope-2"));
 assert.throws(()=>addDubReview(a,Buffer.concat([bytes,Buffer.from(" ")])));
 const old=structuredClone(a.exactReviews);
 addDubReview(a,bytes);
 assert.throws(()=>addDubReview(a,bytes));
 const sessions=[{id:ref.binding.session_id,approval_state:"approved",policy_revision:0}];
 for(const review of old)assert.deepEqual(exactReview(a,{id:review.id,cwd:ref.binding.cwd}),review);
 const task={id:grant.reviews[0].id,cwd:grant.binding.cwd};
 assert.equal(binding(a,task,sessions),a.bindings[2]);
 assert.equal(binding(a,{...task,id:"another"},sessions),undefined);
 assert.equal(binding(a,{...task,cwd:ref.binding.cwd},sessions),undefined);
 assert.equal(binding(a,{...task,cwd:a.bindings[0].cwd},sessions),undefined);
 assert.equal(binding(a,task,[{...sessions[0],policy_revision:1}]),undefined);
 assert.equal(a.versionHash,grant.versionHash);
});

test("third ACPP review preserves old grants and adds only the two signed tasks",()=>{
 const read=name=>Buffer.from(fixtureText(new URL("../../"+name+".json",import.meta.url),"utf8").replaceAll("\r\n","\n"));
 const a=auth(),bytes=read("acpp-scope-3");
 scopeAddendum(a,raw);extendExactScope(a,read("acpp-scope-2"));
 assert.throws(()=>extendExactScope(a,bytes));
 addDubReview(a,read("dub-scope"));extendExactScope(a,bytes);
 assert.throws(()=>extendExactScope(a,bytes));
 assert.equal(a.exactReviews.length,7);
 for(const row of a.exactReviews){
   const cwd=a.bindings[row.id==="APP-DUPLEX-TRANSPORT-CONTROL"?2:1].cwd;
   assert.equal(exactReview(a,{cwd,id:row.id}),row);
   assert.equal(exactReview(a,{cwd:a.bindings[0].cwd,id:row.id}),undefined);
 }
});

test("Vocoder only: fourth scope requires exact combined generation and never extends to Backbone",()=>{
 const read=name=>Buffer.from(fixtureText(new URL("../../"+name+".json",import.meta.url),"utf8").replaceAll("\r\n","\n"));
 const a=auth(),bytes=read("acpp-scope-4");
 scopeAddendum(a,raw);extendExactScope(a,read("acpp-scope-2"));addDubReview(a,read("dub-scope"));
 assert.throws(()=>extendExactScope(a,bytes));
 extendExactScope(a,read("acpp-scope-3"));
 const before=structuredClone(a.exactReviews);
 assert.throws(()=>extendExactScope(a,Buffer.concat([bytes,Buffer.from(" ")])));
 extendExactScope(a,bytes);
 assert.deepEqual(a.exactReviews.slice(0,-1),before);
 assert.throws(()=>extendExactScope(a,bytes));
 const cwd=a.bindings[1].cwd,id="APP-AMPH-VOCODER";
 assert.equal(exactReview(a,{cwd,id}).head,"6a4e73a15994990f49b433ecdf3f33c2e78d1f73");
 assert.equal(exactReview(a,{cwd:a.bindings[0].cwd,id}),undefined);
 assert.equal(exactReview(a,{cwd,id:"APP-AMPH-BACKBONE"}),undefined);
 assert.equal(a.restricted.has("app-amph-backbone"),false);
});

test("FP8 CUDA grants only the separately reviewed follow-up, never BACKBONE",()=>{
 const read=name=>Buffer.from(fixtureText(new URL("../../"+name+".json",import.meta.url),"utf8").replaceAll("\r\n","\n"));
 const a=auth(),bytes=read("acpp-scope-5");
 scopeAddendum(a,raw);extendExactScope(a,read("acpp-scope-2"));addDubReview(a,read("dub-scope"));
 assert.throws(()=>extendExactScope(a,bytes));
 extendExactScope(a,read("acpp-scope-3"));
 assert.throws(()=>extendExactScope(a,bytes));
 extendExactScope(a,read("acpp-scope-4"));
 const before=structuredClone(a.exactReviews);
 assert.throws(()=>extendExactScope(a,Buffer.concat([bytes,Buffer.from(" ")])));
 extendExactScope(a,bytes);
 assert.deepEqual(a.exactReviews.slice(0,-1),before);
 assert.throws(()=>extendExactScope(a,bytes));
 const cwd=a.bindings[1].cwd,id="APP-AMPH-FP8-CUDA";
 assert.equal(exactReview(a,{cwd,id}).head,"7071887f579a2f2df8807b2c0d42f9e3e39432ea");
 assert.equal(exactReview(a,{cwd:a.bindings[0].cwd,id}),undefined);
 assert.equal(exactReview(a,{cwd,id:"APP-AMPH-BACKBONE"}),undefined);
 assert.equal(a.restricted.has("app-amph-backbone"),false);
});

test("FUSION has one reviewed root, head, prior scope and exact decision",()=>{
 const read=name=>Buffer.from(fixtureText(new URL("../../"+name+".json",import.meta.url),"utf8").replaceAll("\r\n","\n"));
 const a=auth(),bytes=read("acpp-scope-7");
 scopeAddendum(a,raw);extendExactScope(a,read("acpp-scope-2"));addDubReview(a,read("dub-scope"));
 for(const i of [3,4,5])extendExactScope(a,read("acpp-scope-"+i));
 assert.throws(()=>extendExactScope(a,bytes));
 extendExactScope(a,read("acpp-scope-6"));
 const before=structuredClone(a.exactReviews);
 assert.throws(()=>extendExactScope(a,Buffer.concat([bytes,Buffer.from(" ")])));
 extendExactScope(a,bytes);
 assert.deepEqual(a.exactReviews.slice(0,-1),before);
 assert.throws(()=>extendExactScope(a,bytes));
 const cwd=a.bindings[1].cwd,id="APP-AMPH-FUSION";
 assert.equal(exactReview(a,{cwd,id}).head,"fe2b8e0d9f3d10cb108bce7bead9f8ca540f3316");
 assert.equal(exactReview(a,{cwd:a.bindings[0].cwd,id}),undefined);
 assert.equal(exactReview(a,{cwd,id:id+"-UI"}),undefined);
});

test("NINJA has one reviewed root, head, prior scope and exact decision",()=>{
 const read=name=>Buffer.from(fixtureText(new URL("../../"+name+".json",import.meta.url),"utf8").replaceAll("\r\n","\n"));
 const a=auth(),bytes=read("acpp-scope-8");
 scopeAddendum(a,raw);extendExactScope(a,read("acpp-scope-2"));addDubReview(a,read("dub-scope"));
 for(const i of [3,4,5,6])extendExactScope(a,read("acpp-scope-"+i));
 assert.throws(()=>extendExactScope(a,bytes));
 extendExactScope(a,read("acpp-scope-7"));
 const before=structuredClone(a.exactReviews);
 assert.throws(()=>extendExactScope(a,Buffer.concat([bytes,Buffer.from(" ")])));
 extendExactScope(a,bytes);
 assert.deepEqual(a.exactReviews.slice(0,-1),before);
 assert.throws(()=>extendExactScope(a,bytes));
 const cwd=a.bindings[1].cwd,id="APP-ACPP-NINJA";
 assert.equal(exactReview(a,{cwd,id}).head,"fe2b8e0d9f3d10cb108bce7bead9f8ca540f3316");
 assert.equal(exactReview(a,{cwd:a.bindings[0].cwd,id}),undefined);
 assert.equal(exactReview(a,{cwd,id:id+"-UI"}),undefined);
});

test("SESSION has one reviewed root, head, prior scope and exact decision",()=>{
 const read=name=>Buffer.from(fixtureText(new URL("../../"+name+".json",import.meta.url),"utf8").replaceAll("\r\n","\n"));
 const a=auth(),bytes=read("acpp-scope-9");
 scopeAddendum(a,raw);extendExactScope(a,read("acpp-scope-2"));addDubReview(a,read("dub-scope"));
 for(const i of [3,4,5,6,7])extendExactScope(a,read("acpp-scope-"+i));
 assert.throws(()=>extendExactScope(a,bytes));
 extendExactScope(a,read("acpp-scope-8"));
 const before=structuredClone(a.exactReviews);
 assert.throws(()=>extendExactScope(a,Buffer.concat([bytes,Buffer.from(" ")])));
 extendExactScope(a,bytes);
 assert.deepEqual(a.exactReviews.slice(0,-1),before);
 assert.throws(()=>extendExactScope(a,bytes));
 const cwd=a.bindings[1].cwd,id="APP-AMPH-SESSION";
 assert.equal(exactReview(a,{cwd,id}).head,"f0242d01ce2be3b06c8b6591daa879775cced4b5");
 assert.equal(exactReview(a,{cwd:a.bindings[0].cwd,id}),undefined);
 assert.equal(exactReview(a,{cwd,id:id+"-UI"}),undefined);
});
