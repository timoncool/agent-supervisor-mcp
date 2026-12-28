import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { canonical, native } from "../../_as/queue-wake.mjs";
import { requireProof } from "../../_as/deferred-admission.mjs";

export const hex=value=>typeof value==="string" && /^[a-f0-9]{64}$/.test(value);
export const exact=(value,keys)=>value && equal(Object.keys(value).sort(),keys.split(" ").sort());
export const sorted=values=>[...new Set(values)].sort();
export const list=value=>Array.isArray(value) && value.every(item=>typeof item==="string" && item.trim()===item && item) &&
  new Set(value).size===value.length;
export const fold=path=>path.replaceAll("\\","/").toLowerCase();
export const overlaps=(a,b)=>a===b || a.startsWith(b+"/") || b.startsWith(a+"/");
export const inside=(root,path)=>path.startsWith(root+sep);
export const safeName=path=>typeof path==="string" && ![...path].some(c=>c.charCodeAt(0)<32) && !/[\\:\x7f*"<>?|\ufffd]/.test(path) &&
  path.split("/").every(part=>part && !/[. ]$/.test(part) &&
    !/^(?:\.git|con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part));
export const architecture=path=>/(?:^|\/)(?:[^/]*lock(?:\.[^/]*)?|[^/]*manifest[^/]*|cargo\.toml|build(?:\.[^/]*)?|package\.json|[^/]*(?:config|settings)[^/]*|\.git(?:modules|attributes))$/i.test(path);

export function localPath(root,path) {
  root=native(root);
  requireProof(typeof path==="string" && !path.split(/[\\/]/).includes(".."),"unsafe_path");
  path=path.replaceAll("\\","/");
  const absolute=resolve(root,path);
  requireProof(inside(root,absolute) && safeName(relative(root,absolute).split(sep).join("/")),"unsafe_path");
  return absolute;
}

// Stop at the first missing component. Never follow an unapproved junction
// in order to find out whether its destination is in scope.
export function physical(path) {
  requireProof(isAbsolute(path) && resolve(path)===path && !path.startsWith("\\\\") &&
    !path.slice(2).includes(":"),"unsafe_path");
  const parts=[];
  for (let p=path;dirname(p)!==p;p=dirname(p)) parts.push(p);
  for (const part of parts.reverse()) {
    const stat=lstatSync(part,{throwIfNoEntry:false});
    if (!stat) break;
    requireProof(!stat.isSymbolicLink() && realpathSync.native(part)===part &&
      (stat.isDirectory() || part===path && stat.isFile() && stat.nlink===1),"unsafe_path");
  }
  return fold(path);
}

export function bytesAt(path) {
  const bytes=readFileSync(canonical(path));
  requireProof(Buffer.from(bytes.toString("utf8")).equals(bytes) && bytes[0]!==0xef,"invalid_encoding");
  return bytes;
}
