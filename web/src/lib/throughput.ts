export const hour = 3600000;
export function hourly(rows: {id:string; status:string; transition_at?:string|null}[], now:number, count:number) {
  const start = new Date(now);
  start.setMinutes(0, 0, 0);
  const end = start.getTime();
  const bins = Array.from({length:count}, (_,i)=>({time:end-(count-i-1)*hour,value:0}));
  const seen = new Set<string>();
  let recent = 0, previous = 0, missing = 0;
  for(const row of rows){
    if(row.status !== "landed" || seen.has(row.id)) continue;
    const time = Date.parse(row.transition_at ?? "");
    if(!Number.isFinite(time) || time > now){missing++;continue;}
    seen.add(row.id);
    const bin = bins[Math.floor((time-bins[0]!.time)/hour)];
    if(bin) bin.value++;
    if(time>now-hour) recent++;
    else if(time>now-2*hour) previous++;
  }
  return {bins,recent,previous,missing};
}
