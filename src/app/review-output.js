const text=value=>typeof value==="string" && value.trim().length>0;

// Convert only an isolated, validated final response to the existing Supervisor format.
export function decodeReport(raw) {
  let report;
  try { report=JSON.parse(raw); } catch { throw Error("invalid_json"); }
  if(!text(report?.summary) || !Array.isArray(report.findings)) throw Error("invalid_report");
  const {verdict,summary,findings}=report;
  if(verdict==="blocked") throw Error("blocked: "+summary);
  if(verdict!==(findings.length ? "issues" : "clean")) throw Error("inconsistent_verdict");
  return {findings:findings.map(f=>{
    if(![0,1,2,3].includes(f?.priority) || ![f.title,f.body,f.path].every(text) ||
       !Number.isSafeInteger(f.line) || f.line<1 || /^\[P\d+\]/i.test(f.title.trim()))
      throw Error("invalid_finding");
    return {title:f.title,priority:f.priority,body:f.body,
      code_location:{absolute_file_path:f.path,line_range:{start:f.line}}};
  }),verdict,summary};
}

// CLI review can print the final response twice (stdout and stderr).
// Only parse the last assistant message, never a tool's example report.
export function parseReviewFindings(output) {
  const tail = String(output ?? '').replace(/\r\n/g,'\n').split(/^codex\n/m).at(-1).trim();
  const findings = new Map();
  const add = (level,text) => findings.set(text,{level,text});
  const invalid = () => { throw new Error('review report missing, malformed or inconsistent'); };
  if (!tail) invalid();
  const starts = [...tail.matchAll(/^\s*\{\s*"findings"\s*:/gm)];
  if (starts.length) {
    for (const [index,start] of starts.entries()) {
      const block = tail.slice(start.index,starts[index+1]?.index);
      let report;
      try { report = JSON.parse(block.slice(0,block.lastIndexOf('}')+1)); }
      catch { invalid(); }
      if (!Array.isArray(report.findings) ||
          ('verdict' in report && report.verdict !== (report.findings.length ? 'issues' : 'clean')) ||
          (!report.findings.length && report.overall_correctness==='patch is incorrect')) invalid();
      for (const item of report.findings) {
        if (typeof item?.title !== 'string' || !item.title.trim()) invalid();
        const tag = item.title.match(/^\[P([0-3])\]\s*/);
        const level = item.priority ?? Number(tag?.[1]);
        if (![0,1,2,3].includes(level) || (tag && +tag[1] !== level)) invalid();
        const loc = item.code_location;
        const at = loc?.absolute_file_path ? ' — '+loc.absolute_file_path+':'+(loc.line_range?.start ?? '?') : '';
        add(level,('- [P'+level+'] '+item.title.slice(tag?.[0].length ?? 0)+at+'\n'+(item.body ?? '')).trim());
      }
    }
  } else {
    const bullets = [...tail.matchAll(/^[ \t]*(?:[-*]\s+)?\[P([0-3])\]/gm)];
    for (const [index,m] of bullets.entries()) {
      add(+m[1],tail.slice(m.index,bullets[index+1]?.index).trim());
    }
    if (!bullets.length && !/^(?:CLEAN\s*)+$/i.test(tail)) invalid();
  }
  const unique = [...findings.values()];
  return unique.filter(a => !unique.some(b =>
    a !== b && a.level === b.level && (
      (!a.text.includes('\n') && b.text.startsWith(a.text+'\n')) ||
      (b.text.includes('\n') && a.text.startsWith(b.text+'\n'))
    )));
}
